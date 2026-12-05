import * as http from 'node:http';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { BridgeServer } from './server.js';
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';

import { agentIdentity, agentSlug, type AgentIdentity } from './agent-identity.js';
import { isAlive } from './daemons.js';
import { resolveOpenCodeBinary } from './opencode-bin.js';
import {
  agentEndpointFile,
  registerService,
  requestAgent,
  serviceDir,
  servicePath,
  unregisterService,
  type AgentEndpoint,
  type ServiceRecord,
} from './service.js';

/**
 * The service's own loop: a small HTTP surface plus the bridges it holds.
 *
 * Everything the service does is a consequence of one decision: **it hosts every agent's bridge so nobody
 * else has to scan the process table.** Starting a daemon for an agent, starting the web-UI helper
 * once for all of them, and tearing all of it down on the way out are all "ask the parent".
 *
 * ★ The HTTP surface is loopback and credential-free, like the TUI and desktop connections it sits
 * beside. It never carries a session: `/agents` answers with an endpoint, and the client then talks
 * to that daemon directly. Keeping it that thin is what lets the daemons stay ordinary servers.
 */

export interface ServiceOptions {
  readonly host: string;
  readonly port: number;
  /**
   * Where the AGENT bridges listen (the opencode HTTP surface a client or browser talks to).
   *
   * ★ Separate from `host`, which is the service's own control port. The control port stays loopback
   * on purpose: it is the supervisor's (`/health`, `/agents`, `/web-helper`), not a client surface,
   * and exposing it would add a second thing to authenticate for no benefit. `service set hostname`
   * therefore moves the surface people actually use, which is what "reach it from another machine"
   * means here. Registered in `docs/UPSTREAM-DELTAS.md`.
   */
  readonly agentHost?: string;
  /**
   * A fixed port for the FIRST agent bridge (`service set port`). A second agent cannot share it,
   * so it is refused rather than silently moved: the point of pinning is a stable address.
   */
  readonly agentPort?: number;
  /** Extra environment for the bridges this service hosts (`service set env NAME value`). */
  readonly agentEnv?: Record<string, string>;
  /** CORS origins for the agent bridges (`service set cors a,b`). */
  readonly cors?: string[];
  /** Pinned ports by agent identity (`service set ports "dsh fish=12305,…"`). */
  readonly agentPorts?: Record<string, number>;
  /**
   * The salt remote routes are derived from (`service set remote true`). Present = remote access is
   * on; the routes themselves are `routeFor(salt, agent)` so they survive a restart.
   */
  readonly remoteSalt?: string;
  readonly version: string;
  /**
   * ★ The version to answer `/api/info` with — the OPENCODE binary's, not this package's.
   *
   * `serve` already resolves it (`clientVersionLabel`) because the TUI compares `/api/info`'s
   * version against ITS OWN and warns when they differ ("Server at … has version X; this client is
   * Y"). A bridge started by the service passed nothing, fell back to `CLIENT_VERSION_HINT`
   * (`'2.1.0'`, a constant from 2024), and every service user got that warning on every launch —
   * measured: `{"version": "2.1.0"}` from a bridge whose machine runs opencode 2.4.1.
   *
   * Left optional so a caller that cannot resolve opencode (no binary) still starts; the hint is
   * then the honest answer, and it is the same answer `serve` gives in that case.
   */
  readonly clientVersion?: string;
  /** Where every hosted bridge's log lines go; absent means the host has a terminal of its own. */
  readonly logFile?: string;
  /** The password the web UI requires; generated once and shared by every daemon here. */
  readonly webPassword?: string;
  /** The opencode binary to borrow the web UI's static files from, when one is asked for. */
  readonly opencodeBinary?: string;
  /** Start the helper as soon as the service listens (TUI/desktop fs is proxied to it). */
  readonly warmHelper?: boolean;
  readonly onLog?: (line: string) => void;
}

/**
 * One agent's bridge, running INSIDE this service process.
 *
 * ★ It used to be a `spawn`ed `daemon` child with a stdin pipe as its death certificate. Now the
 * service process is the whole tree — the same shape opencode's background server has — so the
 * endpoint is ours to own directly: no pipe, no pid to reap, nothing to scan the process table for.
 */
interface ManagedAgent {
  identity: AgentIdentity;
  bridge: BridgeServer;
  endpoint: AgentEndpoint;
}

/**
 * The port a previous run of this agent used, if it is still free.
 *
 * ★ Free-or-nothing on purpose. Rebinding a port somebody else took now would fail inside the
 * bridge, where the error reads as "the service could not start it" rather than "the port is
 * gone" — and a port that changed is a client that cannot find us anyway, so a clean fallback is
 * the honest answer.
 */
async function reusablePort(endpointFile: string): Promise<number | undefined> {
  let previous: number;
  try {
    const record = JSON.parse(readFileSync(endpointFile, 'utf8')) as { port?: unknown };
    if (typeof record.port !== 'number' || !Number.isInteger(record.port) || record.port <= 0) {
      return undefined;
    }
    previous = record.port;
  } catch {
    return undefined;
  }
  const free = await new Promise<boolean>((done) => {
    const probe = createServer();
    probe.once('error', () => done(false));
    probe.listen(previous, '127.0.0.1', () => probe.close(() => done(true)));
  });
  return free ? previous : undefined;
}

/** A free loopback port. The daemons need one each, and so does the helper. */
async function freePort(): Promise<number> {
  return await new Promise((done, fail) => {
    const server = http.createServer();
    server.on('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

export function watchStdinLease(onClosed: () => void): () => void {
  const stdin = process.stdin;
  const close = (): void => onClosed();
  stdin.once('end', close);
  stdin.once('close', close);
  stdin.resume();
  // A parent that died before this line ran leaves the stream already ended.
  if (stdin.readableEnded || stdin.destroyed) {
    close();
    return () => {};
  }
  return () => {
    stdin.off('end', close);
    stdin.off('close', close);
    stdin.pause();
  };
}

/**
 * Spawn `opencode serve` for the page's bytes.
 *
 * ★ On Windows the binary is usually a `.cmd` shim (`npm`/`pnpm` install one), and Node cannot
 * execute a batch file directly — `spawn()` answers `EINVAL` and the page never appears. Measured
 * on the Windows VM: `OPENCODE_BIN=C:/ocv2/node_modules/.bin/opencode.cmd` gave
 * `[web] could not start the web-UI helper: Error: spawn EINVAL` and `GET /` stayed 404, while
 * `/api/info` correctly reported 2.4.x — the bridge was fine, only the page was missing.
 *
 * The version probe already learned this (`readHelperVersion` runs `cmd.exe /d /s /c` for a
 * `.cmd`); this is the same fix for the long-running child. A real `.exe` is still spawned
 * directly, so nothing changes on a platform where the shim is not a batch file.
 */
function spawnHelper(
  binary: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  capture = false,
): ChildProcess {
  const isBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(binary);
  const stdio: 'ignore' | ['ignore', 'pipe', 'pipe'] = capture
    ? ['ignore', 'pipe', 'pipe']
    : 'ignore';
  if (!isBatch) return spawn(binary, args, { detached: false, stdio, env });
  // `cmd.exe /d /s /c "<command line>"` with the whole line quoted is the documented form for
  // running a batch file from a non-shell spawn; `/s` makes the outer quotes be stripped once.
  const line = `""${binary}" ${args.map((a) => (/[\s"]/.test(a) ? `"${a}"` : a)).join(' ')}"`;
  return spawn('cmd.exe', ['/d', '/s', '/c', line], {
    detached: false,
    stdio,
    windowsVerbatimArguments: true,
    env,
  });
}

/** Stop a helper started by `spawnHelper`, taking its whole tree on Windows. */
function killHelper(child: ChildProcess): void {
  const pid = child.pid;
  if (process.platform === 'win32' && typeof pid === 'number') {
    // The direct child of a batch spawn is `cmd.exe`; killing only it would leave `opencode serve`
    // running and holding its port.
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      return;
    } catch {
      /* already gone, or no permission — fall through to the plain signal */
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    /* gone */
  }
}

/**
 * Start an `opencode serve` and answer where it is.
 *
 * The page bytes live in that binary — opencode compiles its web UI — so every route that wants to
 * show it needs a running one. The service keeps a single shared instance for every bridge it
 * owns; a standalone `serve` has no service to ask, so it starts one of its own and lets its
 * shutdown take it away.
 *
 * ★ The version gate is not paranoia: opencode v1 serves a DIFFERENT page (it asks `/project`,
 * `/session/status`, `/provider` — no `/api/` prefix) and this bridge implements v2, so a v1 page
 * paints its chrome and leaves `<main>` empty while every request it makes succeeds. Measured on a
 * Windows VM whose `opencode` was 1.19.6.
 */
/**
 * The helper prints `server listening on <url>` on stdout. With `--port 0` the OS assigns the port
 * atomically, which removes the free-port/spawn race entirely — no Unix socket is involved (opencode
 * `serve` has no socket option).
 */
function waitForHelperUrl(child: ChildProcess, timeoutMs = 60_000): Promise<URL> {
  return new Promise<URL>((resolve, reject) => {
    let buffer = '';
    let settled = false;
    const finish = (error?: Error, url?: URL): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onData);
      child.off('error', onError);
      child.off('exit', onExit);
      if (error) reject(error);
      else resolve(url!);
    };
    const onData = (chunk: Buffer): void => {
      buffer += String(chunk);
      const match = /server listening on (http:\/\/[^\s]+)/.exec(buffer);
      if (!match) return;
      try {
        finish(undefined, new URL(match[1]!));
      } catch (error) {
        finish(new Error(`the helper printed an unparseable URL (${String(error)}): ${buffer.slice(-200)}`));
      }
    };
    const onError = (error: Error): void => finish(new Error(`the helper could not start: ${error.message}`));
    const onExit = (code: number | null): void =>
      finish(new Error(`the helper exited before listening (code ${String(code)}): ${buffer.slice(-300)}`));
    const timer = setTimeout(
      () => finish(new Error(`the helper never printed its listening URL: ${buffer.slice(-300)}`)),
      timeoutMs,
    );
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('error', onError);
    child.on('exit', onExit);
  });
}

type HelperKind = 'service' | 'standalone';

/**
 * The helper's own opencode XDG root, keyed by its owner.
 *
 * A service helper persists across `service restart` and is shared by every agent bridge; a
 * standalone `serve`/`--standalone` helper belongs to one launcher and must not share the service's
 * `opencode.db`, locks, auth, model cache or plugin caches. The TUI's per-agent roots are siblings
 * under `<state>/opencode/<agent>`, so `service` / `standalone-<pid>` cannot collide with them.
 */
function helperStateRoot(kind: HelperKind): string {
  return join(serviceDir(), 'opencode', kind === 'service' ? 'service' : `standalone-${process.pid}`);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Default `experimental.location_idle_timeout` injected into the helper's `OPENCODE_CONFIG_CONTENT`.
 *
 * `opencode serve` evicts idle Locations after 60 minutes without a `SessionEvent.Durable`.
 * Because ACP conversations never run on the helper, `/api/fs/find` and `/api/fs/list` never
 * refresh that timer, so the helper destroys its `fff` index and watcher every hour.
 *
 * Note: opencode loads `OPENCODE_CONFIG_CONTENT` after file-based configs (`opencode.json`), so
 * this default overrides a file-based `experimental.location_idle_timeout`; an explicit value in
 * `OPENCODE_CONFIG_CONTENT` is preserved verbatim. Added in opencode v2.1.2.
 */
const HELPER_IDLE_TIMEOUT: Record<HelperKind, string | false> = {
  // Standalone helpers die with one TUI/launcher, so keeping its Location loaded cannot leak.
  standalone: false,
  // The service helper is shared across workspaces and days; keep active repos warm without pinning forgotten ones forever.
  service: '24 hours',
};

export function mergeHelperConfigContent(
  existing: string | undefined,
  kind: HelperKind,
  onLog?: (line: string) => void,
): string {
  const defaultTimeout = HELPER_IDLE_TIMEOUT[kind];
  if (existing === undefined || existing.trim() === '') {
    return JSON.stringify({ experimental: { location_idle_timeout: defaultTimeout } });
  }
  const warnSkipped = (reason: string): void => {
    onLog?.(
      `[helper] ${reason}; leaving it untouched without injecting experimental.location_idle_timeout`,
    );
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(existing);
  } catch {
    warnSkipped('OPENCODE_CONFIG_CONTENT is not strict JSON (e.g. malformed or JSONC)');
    return existing;
  }
  if (!isPlainObject(parsed)) {
    warnSkipped('OPENCODE_CONFIG_CONTENT is not a JSON object');
    return existing;
  }
  const rawExperimental = parsed['experimental'];
  if (rawExperimental !== undefined && !isPlainObject(rawExperimental)) {
    warnSkipped('OPENCODE_CONFIG_CONTENT.experimental is not a JSON object');
    return existing;
  }
  const experimental = rawExperimental ?? {};
  if (Object.hasOwn(experimental, 'location_idle_timeout')) return existing;
  return JSON.stringify({
    ...parsed,
    experimental: {
      ...experimental,
      location_idle_timeout: defaultTimeout,
    },
  });
}

export function buildHelperEnv(
  kind: HelperKind,
  binary: string,
  password: string,
  onLog?: (line: string) => void,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const helperRoot = helperStateRoot(kind);
  return {
    ...baseEnv,
    // The helper must be the real opencode server, never a test stand-in inherited from the
    // launcher's environment (e2e sets OPENCODE_BIN=…/fake-opencode-tui.mjs for the TUI; the
    // helper is a separate process and must not answer the TUI's argv assertions with serve flags).
    OPENCODE_BIN: binary,
    OPENCODE_ACP_CLIENT_HELPER_ACTIVE: '1',
    XDG_STATE_HOME: join(helperRoot, 'state'),
    XDG_DATA_HOME: join(helperRoot, 'data'),
    XDG_CACHE_HOME: join(helperRoot, 'cache'),
    // ★ `oc-acp-client desktop` starts the service with this pointing at the sandbox profile's
    // config directory, which is the SAME directory the isolated desktop reads. Config and
    // plugins then mean one thing in both processes, while state/data/cache stay separate (two
    // opencode servers sharing one SQLite database would fight over it).
    ...(kind === 'service' && baseEnv['OPENCODE_ACP_CLIENT_HELPER_CONFIG']
      ? { XDG_CONFIG_HOME: baseEnv['OPENCODE_ACP_CLIENT_HELPER_CONFIG'] }
      : {}),
    OPENCODE_CONFIG_CONTENT: mergeHelperConfigContent(baseEnv['OPENCODE_CONFIG_CONTENT'], kind, onLog),
    // The helper requires Basic auth on its `/api/*` even on loopback. Bridges proxy file/MCP
    // routes to it, so give it a known password and keep it in a 0600 file beside the state.
    OPENCODE_PASSWORD: password,
  };
}

/**
 * Single-flight for the standalone helper. The TUI fires several `/api/fs/list` requests at once
 * (absolute and `/private` spellings), and without this each request started its OWN
 * `opencode serve` — a burst of helpers, some not ready, and the completion showed
 * "Could not search directories". One promise, one helper.
 */
let localHelperStart: Promise<string> | undefined;

export function startLocalWebHelper(
  explicitBinary?: string,
  onLog?: (line: string) => void,
): Promise<string> {
  if (!localHelperStart) {
    localHelperStart = startLocalWebHelperOnce(explicitBinary, onLog).catch((error: unknown) => {
      localHelperStart = undefined;
      throw error;
    });
  }
  return localHelperStart;
}

async function startLocalWebHelperOnce(
  explicitBinary?: string,
  onLog?: (line: string) => void,
): Promise<string> {
  const binary = explicitBinary ?? resolveOpenCodeBinary().path;
  if (!binary) throw new Error('no opencode binary is known; the web UI needs one for its files');
  const helperVersion = await readHelperVersion(binary);
  if (helperVersion !== undefined && helperVersion.major < 2) {
    throw new Error(
      `the web UI needs opencode v2, but ${binary} is v${helperVersion.major}.${helperVersion.minor}.${helperVersion.patch}. ` +
        `Its page speaks the v1 API (no /api prefix) and this bridge serves v2, so the page would paint its chrome and show nothing. ` +
        `Install opencode v2 and point OPENCODE_BIN at it.`,
    );
  }
  const password = randomBytes(32).toString('base64url');
  // ★ A standalone `serve` borrows the page/fs from its own helper. Isolate the helper's
  // state/data/cache under our state root too: otherwise it would open the user's real
  // `~/.local/share/opencode/opencode.db` while a global opencode server may have it — two servers,
  // one SQLite database. Config stays shared (the page and the TUI read the same config).
  const helperEnv = buildHelperEnv('standalone', binary, password, onLog);
  for (const dir of [helperEnv['XDG_STATE_HOME'], helperEnv['XDG_DATA_HOME'], helperEnv['XDG_CACHE_HOME']]) {
    mkdirSync(dir!, { recursive: true });
  }
  const child = spawnHelper(binary, [
    'serve',
    '--hostname', '127.0.0.1',
    '--port', '0',
    '--cors', 'oc-acp-client-helper://standalone',
  ], helperEnv, true);
  const helperUrl = await waitForHelperUrl(child);
  const port = Number(helperUrl.port);
  // ★ A missing or unrunnable binary emits `error` on the child, and an unhandled `error` event on a
  // ChildProcess is a throw — measured with `OPENCODE_BIN=/nonexistent/opencode`: the whole `serve`
  // died on `spawn … ENOENT`, taking `/api/*` with it, because the failure surfaced as an exception
  // rather than as the promise this function returns. The bridge's own work does not depend on the
  // page, so this must reject the page request and leave everything else answering.
  const spawnFailure = new Promise<never>((_, reject) => {
    child.once('error', (error: Error) => {
      reject(new Error(`could not start the web-UI helper (${binary}): ${error.message}`));
    });
  });
  spawnFailure.catch(() => undefined);
  // One-shot: the caller is a `serve` that owns its own lifetime, so the page lives exactly as long
  // as the bridge that borrowed it.
  process.once('exit', () => killHelper(child));
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    // The spawn error (if any) wins immediately: waiting the full minute for a binary that was
    // never there is a minute of a blank page.
    await Promise.race([
      new Promise((done) => setTimeout(done, 250)),
      spawnFailure,
    ]).catch((error: unknown) => {
      throw error;
    });
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return `http://opencode:${encodeURIComponent(password)}@127.0.0.1:${port}`;
    } catch {
      /* not up yet */
    }
  }
  killHelper(child);
  throw new Error(`the web-UI helper (${binary}) never started answering on port ${port}`);
}

/**
 * Append one line to a log file, creating the directory on first use.
 *
 * Deliberately not a stream: the service may host several bridges for hours and write rarely, and a
 * per-bridge stream to the same file interleaves badly. An append per line keeps the order the lines
 * were produced in, which is the only property that matters when reading a failure back.
 */
const Logger = {
  write(file: string, line: string): void {
    try {
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, `${line}\n`);
    } catch {
      /* a log that cannot be written must never take the service with it */
    }
  },
};

export class Service {
  readonly #agents = new Map<string, ManagedAgent>();
  #server: http.Server | undefined;
  #helper: { child: ChildProcess; port: number } | undefined;
  /** An in-flight helper start, so an eager start and the first request cannot spawn two. */
  #helperStart: Promise<{ host: string; port: number }> | undefined;
  /** One password for the helper's own HTTP API; bridges read it from `<state>/helper-secret`. */
  #helperPassword = randomBytes(32).toString('base64url');
  #shuttingDown = false;
  #guardsInstalled = false;
  #agentForUncaught: string | undefined;
  /** Everything `service.json` needs except `pid` and `agents`, which this fills in. */
  #record: Omit<ServiceRecord, 'pid' | 'agents'> | undefined;

  constructor(private readonly options: ServiceOptions) {}

  private log(line: string): void {
    this.options.onLog?.(line);
    // ★ A service host has no terminal: it is spawned detached with its own stdio (`ensureService`
    //   passes `stdio: 'ignore'`), so everything a bridge says — including why an agent failed to
    //   start — went nowhere. Every hosted bridge's line lands in the service log, which is the one
    //   file a person can open afterwards.
    if (this.options.logFile) Logger.write(this.options.logFile, line);
  }

  async listen(): Promise<{ host: string; port: number }> {
    // ★ Every service start passes through here — the client's `ensureService` and a hand-run
    // `oc-acp-client serve --service` alike — so the cleanup belongs here, not in the spawn path.
    //
    // Bridges left by an OLDER build hold their agent's backend, and a backend has one writer: a new
    // bridge asking for the same session gets `Internal error`, which reads as a bug in the new
    // version. Measured after an upgrade: `-s <session>` failed exactly that way while a 19-hour-old
    // bridge from 0.3.0 was still serving the same agent.
    //
    // Stopped rather than reported, because a version difference cannot be reconciled: the old
    // bridge does not know this codebase's fixes and will not learn them by waiting.
    await stopBridgesFromOtherVersions(this.options.version, this.options.onLog);
    mkdirSync(serviceDir(), { recursive: true });
    this.#server = http.createServer((request, response) => {
      void this.#handle(request, response).catch((error: unknown) => {
        this.log(`[service] request failed: ${String(error)}`);
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: String(error) }));
      });
    });
    await new Promise<void>((done) => this.#server!.listen(this.options.port, this.options.host, done));
    const address = this.#server.address();
    const port = typeof address === 'object' && address ? address.port : this.options.port;

    this.#record = {
      id: randomUUID(),
      version: this.options.version,
      url: `http://${this.options.host}:${port}`,
      ...(this.options.webPassword ? { password: this.options.webPassword } : {}),
    };
    registerService(this.#record);
    this.log(`[service] listening on http://${this.options.host}:${port}`);
    // ★ Start the helper NOW, in parallel with the TUI/agent, because file read/list/find are
    // proxied to it: waiting for the first file picker would show a cold-start pause, and the
    // user explicitly chose one extra local process for a single, reference fs implementation.
    // Failure is logged, not fatal: the bridges fall back to their native fs routes.
    if (this.options.warmHelper) {
      void this.#ensureHelper().catch((error) => {
        this.log(`[service] web-UI helper unavailable: ${String(error)}`);
      });
    }
    // ★ Restore the agents this machine had. The endpoint files survive a shutdown (they are a
    // desired-state record, not a liveness claim), so a `service restart` — ours or the automatic one
    // a version change triggers through upstream's `Service.ensure` — brings every bridge back on the
    // port its clients are still retrying. Without this the restart dropped the agents and a TUI on
    // screen could not reconnect until the next client attach.
    void this.#restoreAgents();
    return { host: this.options.host, port };
  }

  /** The tunnel this service owns, or undefined when remote access is off. */
  #tunnel: { setRoutes(routes: Record<string, string>): Promise<void>; close(): Promise<void>; hostname: string } | undefined;

  /**
   * Give one agent a public route.
   *
   * ★ Routes are derived from a stored salt (`routeFor`), so the address survives a restart — a
   * link handed out yesterday still works today. A failure here is logged and swallowed: remote
   * access being down must never stop the local bridge from serving.
   */
  async #publishRemote(agent: string, port: number, endpointFile: string): Promise<void> {
    const salt = this.options.remoteSalt;
    if (!salt) return;
    const { openTunnel, remoteUrl, routeFor } = await import('./remote.js');
    const routes = this.#remoteRoutes ?? new Map<string, { route: string; port: number }>();
    routes.set(agent, { route: routeFor(salt, agent), port });
    this.#remoteRoutes = routes;
    const table: Record<string, string> = {};
    for (const [, entry] of routes) table[entry.route] = `127.0.0.1:${entry.port}`;
    try {
      if (!this.#tunnel) {
        this.#tunnel = await openTunnel(table, {
          onLog: (line) => this.log(line),
        });
      } else {
        await this.#tunnel.setRoutes(table);
      }
      const url = remoteUrl(routeFor(salt, agent), this.#tunnel.hostname);
      this.#remoteUrls.set(agent, url);
      this.log(`[remote] ${agent} is reachable at ${url}`);
      this.#writeEndpoint(endpointFile, { remoteUrl: url });
    } catch (error) {
      this.log(`[remote] could not attach the tunnel for ${agent}: ${String(error)} (local access is unaffected)`);
    }
  }

  #remoteRoutes?: Map<string, { route: string; port: number }>;
  #remoteUrls = new Map<string, string>();

  /** Where each agent's remote URL lives, for `service status` and `pair --remote`. */
  remoteUrls(): Record<string, string> {
    return Object.fromEntries(this.#remoteUrls);
  }

  async #writeEndpoint(endpointFile: string, patch: { remoteUrl: string }): Promise<void> {
    const { readFileSync, writeFileSync } = await import('node:fs');
    try {
      const record = JSON.parse(readFileSync(endpointFile, 'utf8')) as Record<string, unknown>;
      writeFileSync(endpointFile, `${JSON.stringify({ ...record, ...patch }, null, 2)}\n`);
    } catch {
      /* the record is a convenience; a miss must not fail the bridge */
    }
  }

  /** Close the tunnel on shutdown; a tunnel outliving the service would forward to a dead port. */
  async closeRemoteTunnel(): Promise<void> {
    await this.#tunnel?.close().catch(() => {});
    this.#tunnel = undefined;
    this.#remoteUrls.clear();
  }

  async #handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://placeholder');
    const answer = (data: unknown, status = 200): void => {
      if (response.headersSent) return;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    const body = async (): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      } catch {
        return {};
      }
    };

    // ★ Upstream's `Service.ensure` probes `GET /api/info` on the service URL and classifies a 404
    // as "incompatible health protocol" — it would refuse to reuse (or start) our service. The
    // control port is not the per-agent API, so answer the probe here with the same shape the
    // bridges use: the registered pid/version, which the probe compares against the registration.
    if (url.pathname === '/api/info') {
      answer({
        version: this.options.version,
        pid: process.pid,
        urls: this.#record ? [this.#record.url] : [],
        paths: { tmp: tmpdir() },
      });
      return;
    }
    if (url.pathname === '/health') {
      answer({ ok: true, pid: process.pid, agents: [...this.#agents.keys()] });
      return;
    }
    if (url.pathname === '/agents' && request.method === 'GET') {
      answer([...this.#agents.values()].map((managed) => managed.endpoint));
      return;
    }
    if (url.pathname === '/agents' && request.method === 'POST') {
      const input = await body();
      const command = typeof input['command'] === 'string' ? input['command'] : '';
      if (!command) {
        answer({ error: 'command is required' }, 400);
        return;
      }
      const args = Array.isArray(input['args']) ? (input['args'] as string[]) : [];
      const directory = typeof input['directory'] === 'string' ? input['directory'] : process.cwd();
      const name = typeof input['name'] === 'string' ? input['name'] : undefined;
      const requestedPort =
        typeof input['port'] === 'number' && Number.isInteger(input['port']) && input['port'] > 0
          ? (input['port'] as number)
          : undefined;
      const resume =
        typeof input['resume'] === 'object' && input['resume'] !== null
          ? (input['resume'] as { agentSessionId?: string; visibleSessionId?: string })
          : undefined;
      const localSubagentTap = input['localSubagentTap'] === true ? true : undefined;
      try {
        answer(
          await this.#ensureAgent({
            command,
            args,
            directory,
            ...(name ? { name } : {}),
            ...(requestedPort !== undefined ? { port: requestedPort } : {}),
            ...(resume ? { resume } : {}),
            ...(localSubagentTap ? { localSubagentTap: true } : {}),
          }),
        );
      } catch (error) {
        answer({ error: String(error) }, 500);
      }
      return;
    }
    if (url.pathname === '/web-helper' && request.method === 'POST') {
      try {
        answer(await this.#ensureHelper());
      } catch (error) {
        answer({ error: String(error) }, 500);
      }
      return;
    }
    answer({ error: `not found: ${request.method} ${url.pathname}` }, 404);
  }

  /**
   * Make sure the daemon for one agent is running, then answer where it is.
   *
   * ★ One daemon per agent name, not per directory. Two workspaces for one agent share a daemon
   * because the daemon is keyed on the agent — the directories are what the sessions are for, and
   * the bridge already keeps them apart per session.
   */
  /**
   * Re-attach the agents recorded under `<state>/agents/`, on their recorded ports.
   *
   * Runs after the service registers (clients can already discover it) and is deliberately not
   * awaited by `listen()`: one slow agent must not delay the service's ready line. Failures are
   * logged; the next client attach retries the same agent.
   */
  async #restoreAgents(): Promise<void> {
    let files: string[];
    try {
      files = readdirSync(join(serviceDir(), 'agents')).filter((name) => name.endsWith('.json'));
    } catch {
      return;
    }
    for (const file of files) {
      const path = join(serviceDir(), 'agents', file);
      try {
        const record = JSON.parse(readFileSync(path, 'utf8')) as {
          agent?: unknown;
          typed?: unknown;
          args?: unknown;
          directory?: unknown;
          port?: unknown;
          localSubagentTap?: unknown;
        };
        const command = typeof record.typed === 'string' ? record.typed : record.agent;
        if (typeof command !== 'string' || command.length === 0) continue;
        const args = Array.isArray(record.args) ? record.args.filter((a): a is string => typeof a === 'string') : [];
        const directory = typeof record.directory === 'string' ? record.directory : process.cwd();
        const port = typeof record.port === 'number' && Number.isInteger(record.port) ? record.port : undefined;
        const localSubagentTap = record.localSubagentTap === true ? true : undefined;
        this.log(`[service] restoring ${command}${port ? ` on :${port}` : ''}`);
        await this.#ensureAgent({
          command,
          args,
          directory,
          ...(port !== undefined ? { port } : {}),
          ...(localSubagentTap ? { localSubagentTap: true } : {}),
        });
      } catch (error) {
        this.log(`[service] could not restore ${file}: ${String(error)}`);
      }
    }
  }

  async #ensureAgent(request: {
    command: string;
    args: string[];
    directory: string;
    name?: string;
    /** A port the caller insists on (a restart restoring a bridge its clients still retry). */
    port?: number;
    resume?: { agentSessionId?: string; visibleSessionId?: string };
    localSubagentTap?: boolean;
  }): Promise<AgentEndpoint> {
    const identity = agentIdentity(request.command, request.args, {
      ...(request.name ? { name: request.name } : {}),
    });
    const existing = this.#agents.get(identity.name);
    if (existing && isAlive(existing.endpoint.pid)) {
      if (request.localSubagentTap && !existing.endpoint.localSubagentTap) {
        existing.bridge.enableLocalSubagentTap();
        existing.endpoint.localSubagentTap = true;
        try {
          writeFileSync(agentEndpointFile(identity), `${JSON.stringify(existing.endpoint, undefined, 2)}\n`);
        } catch {
          /* non-fatal */
        }
      }
      return existing.endpoint;
    }

    const endpointFile = agentEndpointFile(identity);
    // ★ **Reuse the port this agent had before.** A client that is already connected does not know
    // how to find a new one: the TUI's event stream retries its OLD url (`reconnectDelay` in
    // `client/src/solid/connection.ts`) and only the optional `service.reconnect` callback — which
    // the CLI injects for ITS managed service, not for us — could change it. A desktop or a browser
    // is worse off still.
    //
    // So a service restart must bring the bridge back on the same port. `previousPort` is read
    // from the record the last run left behind; `freePort()` is the fallback when it is taken.
    // ★ `service set port` pins the FIRST bridge. A second agent is refused, not moved: a pinned
    // address that silently changes agent is worse than an error the user can read.
    const pinned = this.options.agentPort;
    if (pinned !== undefined) {
      const other = [...this.#agents.values()].find((managed) => managed.endpoint.port === pinned);
      if (other) {
        throw new Error(
          `port ${pinned} is pinned by \`service set port\` and already serves '${other.endpoint.agent}'; ` +
            `unset it (\`oc-acp-client service unset port\`) to run several agents.`,
        );
      }
    }
    // ★ A pinned port the caller/reverse proxy relies on: explicit request, then the config map by
    // IDENTITY, then the single `service set port`, then the record's port, then anything free.
    const configuredPort = this.options.agentPorts?.[identity.name];
    const port =
      request.port ??
      configuredPort ??
      pinned ??
      (await reusablePort(endpointFile)) ??
      (await freePort());
    mkdirSync(dirname(endpointFile), { recursive: true });
    const endpoint: AgentEndpoint = {
      agent: identity.name,
      command: identity.command,
      args: identity.args,
      host: this.options.agentHost ?? this.options.host,
      port,
      directory: request.directory,
      pid: 0,
      version: this.options.version,
      startedAt: Date.now(),
      // ★ The command as the user TYPED it. `command` is the resolved path, and restoring from that
      // path re-registers the agent under a different identity (measured: a restart turned
      // `dsh fish` into `…/@deepseek-ai/dsh/lib/bin.js fish`, which is a second agent for the same
      // program — the two-writers failure this project keeps fixing).
      typed: request.command,
      ...(request.localSubagentTap ? { localSubagentTap: true } : {}),
    };

    // ★ In-process, not a child. The service IS the tree now (opencode's shape): one process
    // holds one BridgeServer per agent, each on its own port, each with its own directory, state
    // and session map.
    //
    // Measured before this change — two BridgeServers in one process, two ports, two directories:
    // separate `location`, separate sessions, no reply cross-talk, and B's session list did not
    // contain A's id until a request explicitly asked for it (the designed adoption path). So the
    // isolation the old daemon-per-process model got from the OS is preserved by the objects
    // themselves: `BridgeServer.state` is per instance and nothing reads `process.cwd()`.
    const resolveHelper = async (): Promise<string | undefined> => {

    const helper = await this.#ensureHelper();
    // The helper requires Basic auth for `/api/*`; the password lives in a 0600 file so it is
    // not exposed on the unauthenticated service-control endpoint.
    let secret = '';
    try {
      secret = readFileSync(join(serviceDir(), 'helper-secret'), 'utf8').trim();
    } catch {
      /* helper not ready; proxy will fall back/retry */
    }
    return secret
      ? `http://opencode:${encodeURIComponent(secret)}@${helper.host}:${helper.port}`
      : `http://${helper.host}:${helper.port}`;
    };

    const bridge = new BridgeServer({
      command: identity.command,
      // `identity.command` is the path to execute; `request.command` is what the launcher asked
      // for, which is what the user typed. Identity is named from the latter.
      typedCommand: request.command,
      args: identity.args,
      directory: request.directory,
      port,
      host: this.options.agentHost ?? this.options.host,
      env: { ...process.env, ...(this.options.agentEnv ?? {}) },
      ...(this.options.clientVersion ? { clientVersion: this.options.clientVersion } : {}),
      ...(this.options.webPassword ? { webPassword: this.options.webPassword } : {}),
      // ★ The page's bytes live in the helper THIS service starts, so every bridge it hosts has to
      //   be able to ask for them. Without this the bridge answered every page route `404 not
      //   implemented` — measured: `/api/info` fine, `GET /` 404 — while `serve` (which resolves the
      //   helper itself) was fine, so only service users lost the web UI entirely.
      // The helper serves both the page and the local fs/PTY routes; one resolver for both.
      webProxyResolver: resolveHelper,
      fsProxyResolver: resolveHelper,
      ...(this.options.opencodeBinary ? { opencodeBin: this.options.opencodeBinary } : {}),
      ...(this.options.cors && this.options.cors.length > 0 ? { corsOrigins: this.options.cors } : {}),
      ...(request.resume?.agentSessionId
        ? { resumeSession: request.resume.agentSessionId }
        : {}),
      ...(request.resume?.visibleSessionId
        ? { resumeVisibleSessionId: request.resume.visibleSessionId }
        : {}),
      ...(request.localSubagentTap ? { localSubagentTap: true } : {}),
      onLog: (line: string) => this.log(`[${identity.name}] ${line}`),
    });
    endpoint.pid = process.pid;
    try {
      await bridge.listen();
      // ★ Remote access, per agent: one tunnel, one route per agent, forwarding to the bridge's
      // loopback port. Adding a route later re-attaches through `setRoutes`.
      await this.#publishRemote(identity.name, port, endpointFile);
    } catch (error) {
      throw new Error(
        `the bridge for ${identity.name} could not listen on port ${port}: ${String(error)}`,
      );
    }

    // ★ Advertise the endpoint so a client that knows only the agent's NAME can find it without
    //   asking the service again — `oc-acp-client service status` shows the name, and "attach to the daemon
    //   for `qwen`" is the natural next thing a person or a script wants to do.
    try {
      writeFileSync(endpointFile, `${JSON.stringify(endpoint, undefined, 2)}\n`);
    } catch (error) {
      this.log(`[service] could not write ${endpointFile}: ${String(error)}`);
    }
    this.#agents.set(identity.name, { identity, bridge, endpoint });
    this.#writeRecord();

    // ★ A bridge that throws asynchronously must not take the whole service with it.
    //
    // This is the price of merging the daemons into one process, and it is paid here. Before, the
    // OS isolated them: a crash in qwen's daemon was a dead child and dsh never noticed. Now one
    // `unhandledRejection` from any bridge would end the process and every other agent's session
    // with it. The handler is scoped by name so the log says WHICH agent misbehaved, and it is
    // installed once for the whole process (the guard below) because Node has no per-module hook.
    this.#isolate(identity.name);


    // No readiness poll: `await bridge.listen()` above only resolves once the socket is bound, so by
    // the time we are here the port really answers. The old poll existed because the child's
    // `listen()` happened in another process.
    return endpoint;
  }

  /**
   * Start the web-UI helper, once, for every daemon here.
   *
   * ★ The helper is a real `opencode serve`: it is where the page's static bytes come from. It is
   * shared because it costs ~150 MB (measured) and what it serves has nothing to do with which
   * agent is driving the session — only with which opencode version is installed.
   */
  /** Write the helper's endpoint so `service status` (another process) can print it. */
  #writeHelperRecord(record: { host: string; port: number; pid: number; binary: string }): void {
    try {
      mkdirSync(serviceDir(), { recursive: true });
      writeFileSync(
        join(serviceDir(), 'helper.json'),
        `${JSON.stringify({ ...record, writtenAt: Date.now() }, undefined, 2)}\n`,
      );
    } catch (error) {
      this.log(`[service] could not write the helper record: ${String(error)}`);
    }
  }

  #forgetHelperRecord(): void {
    try {
      rmSync(join(serviceDir(), 'helper.json'), { force: true });
      rmSync(join(serviceDir(), 'helper-secret'), { force: true });
    } catch {
      /* nothing to forget */
    }
  }

  async #ensureHelper(): Promise<{ host: string; port: number }> {
    // ★ Wait for an in-flight start BEFORE the `#helper` fast path: `#startHelper` publishes the
    // child/port as soon as it spawns, before the helper answers. A concurrent call (the first file
    // request racing the eager start) then saw a "live" pid and returned an address that refused
    // connections — measured as `[local-proxy] fetch failed` right after the service started.
    if (this.#helperStart) return await this.#helperStart;
    if (this.#helper && isAlive(this.#helper.child.pid ?? 0)) {
      return { host: this.options.host, port: this.#helper.port };
    }
    this.#helperStart = this.#startHelper();
    try {
      return await this.#helperStart;
    } finally {
      this.#helperStart = undefined;
    }
  }

  async #startHelper(): Promise<{ host: string; port: number }> {
    // ★ Resolve it here rather than requiring a flag: the service already lives in the same
    //   install, and `resolveOpenCodeBinary` is the single place that answers "which opencode is
    //   this". A user who starts the service by hand must not get a web UI that cannot find the
    //   binary that is plainly on their PATH (measured: exactly that 500).
    const binary = this.options.opencodeBinary ?? resolveOpenCodeBinary().path;
    if (!binary) throw new Error('no opencode binary is known; the web UI needs one for its files');

    // ★ The page is borrowed, so the version matters twice over: opencode v1 serves a DIFFERENT web
    // UI (it asks `/project`, `/session/status`, `/provider` — no `/api/` prefix) and this bridge
    // implements the v2 surface. Handing a v1 page to a v2 bridge produces a page that loads, paints
    // its chrome, and leaves `<main>` empty while every request it does make succeeds — measured on
    // a Windows VM whose `opencode` was 1.19.6, after hours spent doubting everything else.
    //
    // Failing here is the honest answer: the bridge cannot make a v1 page speak v2.
    const helperVersion = await readHelperVersion(binary);
    if (helperVersion !== undefined && helperVersion.major < 2) {
      throw new Error(
        `the web UI needs opencode v2, but ${binary} is v${helperVersion.major}.${helperVersion.minor}.${helperVersion.patch}. ` +
          `Its page speaks the v1 API (no /api prefix) and this bridge serves v2, so the page would paint its chrome and show nothing. ` +
          `Install opencode v2 and point OPENCODE_BIN at it.`,
      );
    }

    // ★ `--port 0`: the OS assigns the port atomically, so there is no free-port/spawn race.
    // The helper prints `server listening on <url>`; parse it instead of guessing a port.
    this.log(`[service] starting the web-UI helper (${binary} serve --port 0)`);
    // ★ The helper is an `opencode serve` of OUR OWN. Without this env it writes its projects and
    // sessions into the user's real opencode state (`~/.local/state/opencode`, whose `opencode.db`
    // is the owner's native data) and its cache into `~/.cache`. State/data/cache are ours; CONFIG
    // stays shared on purpose — the TUI reads the same `~/.config/opencode`, and settings/plugins
    // are meant to be the user's, not a private copy (see docs/WEB-UI.md).
    const helperEnv = buildHelperEnv('service', binary, this.#helperPassword, (line) => this.log(line));
    for (const dir of [helperEnv['XDG_STATE_HOME'], helperEnv['XDG_DATA_HOME'], helperEnv['XDG_CACHE_HOME']]) {
      mkdirSync(dir!, { recursive: true });
    }
    const child = spawnHelper(binary, [
      'serve',
      '--hostname', '127.0.0.1',
      '--port', '0',
      // ★ The marker `ps` and the cleaner look for. `serve` has no flag of its own for this and
      // rejects unknown ones (measured), so it rides on `--cors`, which takes a free-form origin
      // and shows up in the command line on all three platforms.
      '--cors', `oc-acp-client-helper://${process.pid}`,
    ], helperEnv, true);
    let helperUrl: URL;
    try {
      helperUrl = await waitForHelperUrl(child);
    } catch (error) {
      killHelper(child);
      throw error;
    }
    const port = Number(helperUrl.port);
    this.log(`[service] web-UI helper listening on ${helperUrl.origin}`);
    this.#helper = { child, port };
    // ★ Publish it where a DIFFERENT process can see it.
    //
    // `service status` runs in its own process and reads files; the helper exists only in this one's
    // memory. Before this, nothing could answer "is the web-UI helper up, and where" — the helper is
    // the one child a person has no other handle on (it has no agent name, and `ps` shows it as a
    // plain `opencode serve` indistinguishable from their own). Same directory and lifetime as the
    // agent endpoint records.
    this.#writeHelperRecord({ host: this.options.host, port, pid: child.pid ?? 0, binary });
    try {
      mkdirSync(serviceDir(), { recursive: true });
      writeFileSync(join(serviceDir(), 'helper-secret'), `${this.#helperPassword}\n`, { mode: 0o600 });
    } catch (error) {
      this.log(`[service] could not write the helper secret: ${String(error)}`);
    }
    child.on('exit', () => {
      this.#helper = undefined;
      this.#forgetHelperRecord();
    });

    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
        if (response.ok) return { host: this.options.host, port };
      } catch {
        /* not up yet */
      }
      await new Promise((done) => setTimeout(done, 300));
    }
    child.kill('SIGTERM');
    throw new Error('the web-UI helper never answered; is the opencode binary usable?');
  }

  /** The helper's port, if one is running — the daemons ask for it when a page is first requested. */
  helperPort(): number | undefined {
    return this.#helper?.port;
  }

  /**
   * Stop every bridge this service started.
   *
   * ★ SIGTERM, then a bounded wait, then SIGKILL — the same shape as the bridge's own agent
   * handling. A daemon gets the chance to close its agent; if it does not, the agent would linger
   * holding a workspace lock, which is the failure the daemons registry exists to report.
   */
  /** Rewrite `service.json` with the current set of agent ports. */
  #writeRecord(): void {
    const base = this.#record;
    if (base === undefined) return;
    registerService({
      ...base,
      agents: Object.fromEntries(
        [...this.#agents.entries()].map(([name, managed]) => [
          name,
          `http://${managed.endpoint.host}:${managed.endpoint.port}`,
        ]),
      ),
    });
  }

  /** Install the process-wide guards once; remember which agent each one belongs to. */
  #isolate(name: string): void {
    this.#agentForUncaught ??= name;
    if (this.#guardsInstalled) return;
    this.#guardsInstalled = true;
    const report = (kind: string, error: unknown): void => {
      // Never rethrow: the point is that the remaining agents keep serving. A fatal `process.abort`
      // (a segfault, an OOM kill) is still the OS's to decide, and that limit is written down in
      // docs/DAEMON.md rather than papered over.
      this.log(`[service] ${kind} from '${this.#agentForUncaught ?? name}': ${String(error)}`);
    };
    process.on('unhandledRejection', (error) => report('unhandled rejection', error));
    process.on('uncaughtException', (error) => report('uncaught exception', error));
  }

  async shutdown(reason: string): Promise<void> {
    if (this.#shuttingDown) return;
    this.#shuttingDown = true;
    this.log(`[service] ${reason}, stopping ${this.#agents.size} bridge(s)`);
    // ★ The bridges are in-process now, so shutdown is `close()`, not a signal: each one closes its
    //   HTTP server and disposes its ACP agent the way it always has (SIGTERM → 3s → SIGKILL for
    //   the agent itself). Nothing here can leave an orphan, because there is no child process of
    //   ours to orphan — the agents are the only children, and the bridge owns them.
    await Promise.all(
      [...this.#agents.values()].map(async (managed) => {
        try {
          await managed.bridge.close();
        } catch (error) {
          this.log(`[service] ${managed.identity.name} did not close cleanly: ${String(error)}`);
        }
      }),
    );
    this.#agents.clear();
    if (this.#helper) {
      try {
        killHelper(this.#helper.child);
      } catch {
        /* gone */
      }
      // The child's own `exit` handler also clears it, but that is a race with this process
      // exiting; a record left behind would point at a pid nobody owns. (Agent endpoint files are
      // deliberately kept — they are the port memory the next start reuses. This one is not: a
      // helper is spawned fresh every time, so there is nothing to remember.)
      this.#forgetHelperRecord();
    }
    // ★ The endpoint files are NOT removed here, and that is the whole point of keeping them.
    //
    // They are two things at once: "this agent is at <port>" for a client that wants to attach, and
    // "this agent was at <port>" for the next service. `readAgentEndpoint` already treats a dead
    // pid as absent, so a stale file cannot mislead a client — but deleting it here threw away the
    // one record that lets the next run bring the daemon back on the SAME port, which is what keeps
    // an already-connected TUI, desktop or browser working (they retry their old url; nothing tells
    // them a new one).
    //
    // Measured before this: restart the service, and the agent came back on a different port.
    await new Promise<void>((done) => {
      if (!this.#server) return done();
      this.#server.close(() => done());
    });
    unregisterService();
  }
}

/**
 * Find the running service or start one, then return its record.
 *
 * ★ The service is spawned detached with its own stdio, so the terminal that triggered it can
 * close without taking it down — that is the whole reason it exists. Its readiness is confirmed by
 * the record file appearing, not by the spawn call returning.
 */
export async function ensureService(options: {
  version: string;
  webPassword?: string;
  opencodeBinary?: string;
  onLog?: (line: string) => void;
  timeoutMs?: number;
}): Promise<ServiceRecord> {
  const { findService, findServiceStatus, isSameServiceRecord, servicePath } = await import('./service.js');
  // ★ Upstream's own supervisor (`@opencode/client/service`, the promise entry): it spawns the
  // command, handles the contender/registration race, restarts on a version mismatch, and stops
  // with SIGTERM→SIGKILL. We only supply OUR command (`serve --service`), OUR registration path,
  // OUR version, and the environment. The multi-agent layer inside that service is still ours.
  const { Service } = await import('@opencode/client/service');
  const { readServiceConfig, ensureServicePassword } = await import('./service-config.js');
  const config = readServiceConfig();
  // One password, in the configuration: `service get password`, `pair` and the bridges must agree.
  const password = options.webPassword ?? config.password ?? ensureServicePassword();
  // Windows: upstream Service.ensure can leave a second contender running when the first service
  // takes >5s to become ready. The second contender later overwrites service.json with a new pid
  // and port (measured on the VM: the record changed from one pid to another while both services
  // were alive). That breaks idempotent service start and makes `pair` race against a missing
  // record. On Windows the record file is our single supervisor: reuse a live same-version record,
  // stop a different-version one, and spawn exactly one detached service ourselves.
  if (process.platform === 'win32') {
    let status = await findServiceStatus();
    // Retry transient timeouts up to 3 times per registration identity (matching upstream POSIX
    // `Service.ensure`) instead of immediately spawning a duplicate that orphans a busy service.
    let lastTimedOut = status.status === 'timeout' ? status.entry.record : undefined;
    let attempts = status.status === 'timeout' ? 1 : 0;
    while (status.status === 'timeout' && attempts < 3) {
      await new Promise((done) => setTimeout(done, 250));
      status = await findServiceStatus();
      if (status.status === 'timeout') {
        if (lastTimedOut && isSameServiceRecord(lastTimedOut, status.entry.record)) {
          attempts += 1;
        } else {
          lastTimedOut = status.entry.record;
          attempts = 1;
        }
      }
    }
    if (status.status === 'timeout') {
      throw new Error(
        'the existing background service timed out answering /api/info; refusing to spawn a duplicate. ' +
          'Run `oc-acp-client service restart` if it is wedged.',
      );
    }
    if (status.status === 'live') {
      if (status.entry.record.version === options.version) return status.entry.record;
      await stopService(status.entry.record, 'version mismatch');
    }
    const env = {
      ...process.env,
      ...(config.env ?? {}),
      ...(options.opencodeBinary ? { OPENCODE_BIN: options.opencodeBinary } : {}),
    };
    const child = spawn(
      process.execPath,
      [
        process.argv[1] ?? '',
        'serve',
        '--service',
        '--web-password',
        password,
        ...(options.opencodeBinary ? ['--opencode-bin', options.opencodeBinary] : []),
      ],
      { detached: true, windowsHide: true, stdio: 'ignore', env },
    );
    child.unref();
    options.onLog?.('[service] starting');
    const deadline = Date.now() + (options.timeoutMs ?? 30_000);
    while (Date.now() < deadline) {
      const maybe = findService();
      if (maybe && maybe.record.pid === child.pid) return maybe.record;
      await new Promise((done) => setTimeout(done, 100));
    }
    throw new Error('the service did not come up; run `oc-acp-client service start` to see why');
  }
  const command = [
    process.execPath,
    process.argv[1] ?? '',
    'serve',
    '--service',
    '--web-password', password,
    ...(options.opencodeBinary ? ['--opencode-bin', options.opencodeBinary] : []),
  ];
  await Service.ensure({
    file: servicePath(),
    version: options.version,
    command,
    env: {
      ...(config.env ?? {}),
      ...(options.opencodeBinary ? { OPENCODE_BIN: options.opencodeBinary } : {}),
    },
    onStart: (reason, previousVersion) => {
      options.onLog?.(
        reason === 'version-mismatch'
          ? `[service] ${previousVersion ?? '?'} -> ${options.version}; restarting`
          : '[service] starting',
      );
    },
  });
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    const maybe = findService();
    if (maybe) return maybe.record;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error('the service did not come up; run `oc-acp-client service start` to see why');
}

/**
 * Stop a running service and wait for it to be gone.
 *
 * ★ SIGTERM and wait, because the service's own shutdown is what disposes each agent's connection
 * and removes their endpoint files. Killing it outright would leave both behind, which is the
 * orphan-holds-the-workspace-lock failure this project has already paid for three times.
 *
 * ★ On Windows a detached child does not receive SIGTERM; `taskkill /T` is the way to take a tree
 * down there, and it is the only branch of this function that needs a platform check.
 */
export async function stopService(
  record: ServiceRecord,
  reason: string,
  timeoutMs = 10_000,
): Promise<void> {
  const { isAlive } = await import('./daemons.js');
  if (!isAlive(record.pid)) return;
  if (process.platform === 'win32') {
    // Upstream's stop is SIGTERM→SIGKILL; on Windows the service is a detached process, so that
    // would TerminateProcess WITHOUT running our shutdown (agents orphaned, service.json left).
    // The tree-kill branch stays ours.
    try {
      execFileSync('taskkill', ['/PID', String(record.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* already gone, or no permission — the wait below reports it */
    }
  } else {
    // Upstream's supervisor stops it: SIGTERM, wait, escalate to SIGKILL, remove the registration.
    const { servicePath } = await import('./service.js');
    const { Service } = await import('@opencode/client/service');
    await Service.stop({ file: servicePath() }).catch(() => undefined);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(record.pid)) {
      forgetRegistration(record.pid);
      return;
    }
    await new Promise((done) => setTimeout(done, 150));
  }
  throw new Error(`the service (pid ${record.pid}) did not stop for "${reason}"`);
}

/**
 * Remove the registration of a service we just stopped, if it still points at that pid.
 *
 * ★ Windows only, but real: `taskkill /T /F` is a force-KILL, so the service's own exit handler
 * (`unregisterService`, guarded by `record.pid === process.pid`) never runs and `service.json`
 * survives the stop. Measured on the Windows VM: `service stop` exited 0, the file was still there,
 * and the NEXT read cleaned it — so `stop` and `status` disagreed about what had just happened. POSIX
 * gets SIGTERM and unregisters itself, but doing it here for every platform makes the file's life
 * the stop's business rather than the exit handler's, which is where it belongs.
 */
function forgetRegistration(pid: number): void {
  const file = servicePath();
  try {
    const current = JSON.parse(readFileSync(file, 'utf8')) as { pid?: number };
    if (current.pid !== pid) return;
  } catch {
    return;
  }
  try {
    rmSync(file, { force: true });
  } catch {
    /* the next read removes it */
  }
}

/**
 * Stop bridges recorded by a DIFFERENT version of this package.
 *
 * ★ Their records are the only evidence: a bridge from 0.3.0 registered itself, and a plain
 * `--bridge-port` run is indistinguishable from a service-hosted bridge in the process table. The
 * registry already carries the version for exactly this question — it was written down as "for
 * spotting entries from an older install" and nothing had used it yet.
 *
 * The stop is the ordinary one (SIGTERM, then wait, then SIGKILL), so the bridge disposes its agent
 * on the way out. A bridge that will not stop is reported and left alone: killing it would orphan
 * an agent, which is the failure the whole registry exists to detect.
 */
export async function stopBridgesFromOtherVersions(
  version: string,
  onLog?: (line: string) => void,
): Promise<void> {
  const { listDaemons, isAlive } = await import('./daemons.js');
  // ★ Only bridges a SUPERVISOR started. `serve` and `--standalone` register in the same table —
  // `ps` should show them — but their lifetime belongs to whoever started them. opencode draws the
  // same line: its `ensure` looks at one record in `service.json`, so a standalone server (a private
  // child of one TUI) is invisible to it and is never replaced by an upgrade.
  //
  // A record written before `supervised` existed reads as `undefined`, which is not `true`, so it is
  // left alone — stopping somebody else's bridge is the mistake that cannot be undone.
  const stale = listDaemons().filter(
    (entry) =>
      entry.alive &&
      entry.record.supervised === true &&
      typeof entry.record.version === 'string' &&
      entry.record.version !== version,
  );
  if (stale.length === 0) return;
  onLog?.(
    `[upgrade] ${stale.length} bridge(s) from another version are still running; stopping them so this one can serve the same agents`,
  );
  for (const entry of stale) {
    const { pid, version: recorded, agent } = entry.record;
    onLog?.(`[upgrade]   ${pid}  ${agent}  (${recorded})`);
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      continue;
    }
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && isAlive(pid)) {
      await new Promise((done) => setTimeout(done, 150));
    }
    if (isAlive(pid)) {
      onLog?.(`[upgrade]   ${pid} did not stop; leaving it alone rather than orphaning its agent`);
    }
  }
}

/**
 * Read `opencode --version`, or `undefined` when it cannot be read.
 *
 * ★ Undefined rather than a failure: a binary that will not answer `--version` is a problem the
 * helper will report for itself in a moment, and refusing here would turn an unrelated quirk into a
 * "web UI unavailable". The guard exists for the case that is silent — a v1 page that loads fine.
 */
async function readHelperVersion(
  binary: string,
): Promise<{ major: number; minor: number; patch: number } | undefined> {
  const { execFileSync } = await import('node:child_process');
  try {
    const run =
      process.platform === 'win32'
        ? execFileSync('cmd.exe', ['/d', '/s', '/c', `""${binary}" --version"`], { encoding: 'utf8' })
        : execFileSync(binary, ['--version'], { encoding: 'utf8' });
    const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(run);
    if (!match) return undefined;
    return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
  } catch {
    return undefined;
  }
}

/** A bound on how long a client waits for the service to hand back an agent endpoint. */
export const AGENT_REQUEST_TIMEOUT_MS = 120_000;

export { requestAgent };
