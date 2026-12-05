import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { isAlive } from './daemons.js';
import { agentIdentity, agentSlug, type AgentIdentity } from './agent-identity.js';

/**
 * The parent of every bridge this machine runs.
 *
 * A daemon per agent solves "the bridge must outlive the TUI", but it leaves the bookkeeping that
 * made the old single-process model workable: who owns the web-UI helper, what to kill on a
 * `stop --all`, and what happens to an agent when its daemon dies. Without a parent, each of those
 * is a process-table scan with a different answer on each platform.
 *
 * So there is one service. It:
 *
 *   - **owns the children it started** (`daemon` per agent, and the web-UI helper), so a clean stop
 *     is one SIGTERM to it and a SIGKILL cannot orphan anything: the children die with it;
 *   - **is the only thing that writes `<root>/service.json`**, so "is there a service" is one
 *     file read rather than a `ps` parse;
 *   - **holds the credential the web UI shares** (see `web-password.ts`), which is what lets the
 *     browser page and this machine's other clients agree on one door.
 *
 * ★ It is not a router and it never proxies. Each daemon keeps its own port, so a desktop or a
 * browser points at a URL and gets exactly that agent — the same shape a user had with one bridge
 * per agent, which is the point.
 *
 * ★ A bridge started with `--no-service` works alone. The service is the happy path, not a
 * prerequisite: a crash in it must leave a usable product, and the bridges it hosts go with it
 * rather than being adopted by something else.
 */

export interface ServiceRecord {
  /**
   * A stable id for this service instance.
   *
   * ★ opencode writes one (`8d31dad1-…`) and it is the only field of theirs with no obvious job;
   * it exists so a client can tell "the same service, restarted" from "a different service" without
   * comparing pids, which the OS reuses.
   */
  id: string;
  /** This package's version. */
  version: string;
  /**
   * Where the service answers — `http://host:port`, the spelling opencode uses.
   *
   * ★ One `url` per service, not per agent: this names the service itself (the port `service
   * start` binds), exactly as opencode's does. The per-agent bridges are in `agents`.
   */
  url: string;
  pid: number;
  /** The command as the user typed it, when the writer recorded it (restores must use this). */
  typed?: string;
  /** `https://<route>.<provider>` when remote access is on for this agent. */
  remoteUrl?: string;
  /** The password the web UI and the credentialed clients use. Never logged. */
  password?: string;
  /**
   * One URL per agent, keyed by the agent's name.
   *
   * ★ The ONE field opencode does not have, and the only reason this shape is not identical: its
   * background server is one process with one port, while ours serves each ACP agent on its own
   * port — a difference that comes from ACP (one connection per agent program), not from taste.
   * Everything else above is opencode's own spelling, field for field.
   */
  agents?: Record<string, string>;
}

export interface ServiceEntry {
  record: ServiceRecord;
  alive: boolean;
  file: string;
}

/** The service's state directory; `OPENCODE_ACP_CLIENT_STATE` relocates it for tests. */
export function serviceDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['OPENCODE_ACP_CLIENT_STATE'];
  return override && override.trim() !== ''
    ? override
    : join(homedir(), '.opencode-acp-client');
}

export function servicePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(serviceDir(env), 'service.json');
}

/**
 * Synchronous PID-only lookup of `service.json`, or `undefined`.
 *
 * ★ A record whose pid is gone is removed rather than reported. Because PIDs can be reused by
 * another process after a reboot, callers that need to be sure a live service is actually
 * listening at `record.url` should use `findLiveService()`.
 */
export function findService(env: NodeJS.ProcessEnv = process.env): ServiceEntry | undefined {
  const file = servicePath(env);
  let record: ServiceRecord;
  try {
    record = JSON.parse(readFileSync(file, 'utf8')) as ServiceRecord;
  } catch {
    return undefined;
  }
  if (!record || !isAlive(record.pid)) {
    try {
      rmSync(file, { force: true });
    } catch {
      /* next reader tries again */
    }
    return undefined;
  }
  return { record, alive: true, file };
}

type ProbeOutcome = 'live' | 'stale' | 'timeout';

export type ServiceStatus =
  | { status: 'live' | 'timeout'; entry: ServiceEntry }
  | { status: 'missing' | 'stale' };

/** Compare the identity fields of two service registrations (matching upstream `same2`). */
export function isSameServiceRecord(a: Partial<ServiceRecord>, b: Partial<ServiceRecord>): boolean {
  return a.id === b.id && a.version === b.version && a.url === b.url && a.pid === b.pid;
}

async function probeService(record: ServiceRecord, timeoutMs: number): Promise<ProbeOutcome> {
  if (!record.url) return 'stale';
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const headers: Record<string, string> = {};
    if (record.password) {
      headers['authorization'] =
        'Basic ' + Buffer.from(`opencode:${record.password}`).toString('base64');
    }
    const response = await fetch(new URL('/api/info', record.url), {
      headers,
      signal,
      redirect: 'manual',
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return 'stale';
    }
    const body = (await response.json()) as { pid?: unknown; version?: unknown };
    const pidOk =
      typeof body?.pid === 'number' &&
      Number.isInteger(body.pid) &&
      body.pid >= 0 &&
      body.pid === record.pid;
    const versionOk =
      typeof body?.version === 'string' &&
      (record.version === undefined || body.version === record.version);
    return pidOk && versionOk ? 'live' : 'stale';
  } catch {
    return signal.aborted ? 'timeout' : 'stale';
  }
}

/**
 * Inspect `service.json` and confirm whether a registered service actually answers `GET /api/info`
 * with the same PID and version.
 *
 * ★ `kill(pid, 0)` alone cannot detect PID reuse after a reboot (or a dead/hung listener):
 * a recycled PID belonging to another process of the same user passes `isAlive()`, which caused
 * `serve --service` to exit 0 and livelock `@opencode/client/service`'s `Service.ensure()` for
 * the full 120s timeout.
 *
 * Distinguishes `'missing'`, `'stale'` (definitive failure — removes the registration guarded by
 * `id`, `version`, `url`, and `pid`), `{ status: 'timeout', entry }` (transient timeout — preserves
 * `service.json` so a busy live service is not orphaned, while still letting `stop`/`restart`
 * target a wedged service), and `{ status: 'live', entry }`.
 */
export async function findServiceStatus(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 2_000,
): Promise<ServiceStatus> {
  const entry = findService(env);
  if (!entry) return { status: 'missing' };
  const outcome = await probeService(entry.record, timeoutMs);
  if (outcome === 'live') return { status: 'live', entry };
  if (outcome === 'stale') {
    try {
      const current = JSON.parse(readFileSync(entry.file, 'utf8')) as Partial<ServiceRecord>;
      if (isSameServiceRecord(current, entry.record)) {
        rmSync(entry.file, { force: true });
      }
    } catch {
      /* already removed or replaced */
    }
    return { status: 'stale' };
  }
  return { status: 'timeout', entry };
}

/**
 * Find the running service and confirm it actually answers at its recorded URL with the same PID
 * and version. Returns `undefined` for missing, stale (removed), or transiently timed-out
 * registrations (preserved).
 */
export async function findLiveService(
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 2_000,
): Promise<ServiceEntry | undefined> {
  const result = await findServiceStatus(env, timeoutMs);
  return result.status === 'live' ? result.entry : undefined;
}

/** Write the record for THIS process. Called once by the service after it is listening. */
export function registerService(
  record: Omit<ServiceRecord, 'pid'>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const directory = serviceDir(env);
  mkdirSync(directory, { recursive: true });
  // ★ 0600: this file carries the web password in the clear. It is a token the service itself
  // minted (not the user's `--web-password`), but anyone who can read it can open the page — and
  // `~/.opencode-acp-client` may well be group- or world-readable. Windows ignores the mode, which
  // is why the docs say the protection is a Unix one.
  writeFileSync(servicePath(env), `${JSON.stringify({ ...record, pid: process.pid }, undefined, 2)}\n`, {
    mode: 0o600,
  });
}

/** Remove the record — only if it is ours, so a second service cannot delete the first. */
export function unregisterService(env: NodeJS.ProcessEnv = process.env): void {
  const file = servicePath(env);
  try {
    const record = JSON.parse(readFileSync(file, 'utf8')) as ServiceRecord;
    if (record.pid !== process.pid) return;
  } catch {
    return;
  }
  try {
    rmSync(file, { force: true });
  } catch {
    /* the process is going anyway */
  }
}

/** One agent a service is driving. */
export interface ManagedDaemon {
  identity: AgentIdentity;
  /** The HTTP port the daemon listens on. */
  port: number;
  /** The directory it was started for — a session's workspace. */
  directory: string;
  child?: ChildProcess;
  /** The service's own endpoint file for this agent, once it is listening. */
  endpoint?: string;
  startedAt: number;
}

/**
 * Where a daemon advertises itself so a client can attach without guessing a port.
 *
 * One file per agent, named by the agent's slug, inside the service's directory. A client that
 * wants "the daemon for this agent" reads this instead of parsing `ps` output, which is the one
 * lookup that works the same way on three platforms.
 */
export function agentEndpointFile(
  identity: AgentIdentity,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(serviceDir(env), 'agents', `${agentSlug(identity)}.json`);
}

export interface AgentEndpoint {
  agent: string;
  /** The command as the user typed it; a restore must use THIS, not the resolved path. */
  typed?: string;
  command: string;
  args: string[];
  host: string;
  port: number;
  directory: string;
  pid: number;
  version: string;
  startedAt: number;
  /** Fork-only: passive local transcript.jsonl subagent tap enabled for this daemon. */
  localSubagentTap?: boolean;
}

export function readAgentEndpoint(
  identity: AgentIdentity,
  env: NodeJS.ProcessEnv = process.env,
): AgentEndpoint | undefined {
  const file = agentEndpointFile(identity, env);
  try {
    const endpoint = JSON.parse(readFileSync(file, 'utf8')) as AgentEndpoint;
    if (!endpoint || !isAlive(endpoint.pid)) {
      rmSync(file, { force: true });
      return undefined;
    }
    return endpoint;
  } catch {
    return undefined;
  }
}

/**
 * Ask the service to make sure an agent is running, and answer where it is.
 *
 * The negotiation is a plain HTTP POST to the service's own port: the service owns ports and
 * child lifetimes, so it — not the client — decides whether this is a new daemon or an existing
 * one. Doing that in a shared file instead would mean two clients racing to start the same agent.
 */
export async function requestAgent(
  service: ServiceRecord,
  request: {
    command: string;
    args: string[];
    directory: string;
    name?: string;
    /** An exact port to bind (a restart restoring a bridge its clients are still retrying). */
    port?: number;
    /**
     * ★ The session to attach when this daemon starts.
     *
     * `-s` / `-c` used to reach nothing but `BridgeServer`, which only exists when THIS process is
     * the bridge. Once the bridge moved to a daemon those two flags silently started an empty one —
     * measured: `oc-acp-client -c` answered with the directory title instead of the conversation.
     * The intent therefore has to travel with the request.
     */
    resume?: { agentSessionId?: string; visibleSessionId?: string };
    /** Fork-only: enable passive local transcript.jsonl subagent tap on this agent bridge. */
    localSubagentTap?: boolean;
  },
  timeoutMs = 30_000,
): Promise<AgentEndpoint> {
  const url = `${service.url}/agents`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`the service answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  return (await response.json()) as AgentEndpoint;
}

/**
 * Ask the service to make sure the web-UI helper is running, and answer where it is.
 *
 * ★ Lazy on purpose. The helper is a second `opencode serve` (~150 MB measured) and most runs never
 * open a browser; starting it with every daemon would pay for a feature nobody used. The first
 * request for the page is the signal that somebody does want it.
 *
 * ★ It is shared by every daemon under this service, because what it serves — the page and its
 * assets — has nothing to do with which agent is driving the session, only with the opencode
 * version installed.
 */
export async function requestWebHelper(
  service: ServiceRecord,
  timeoutMs = 120_000,
): Promise<{ host: string; port: number }> {
  const response = await fetch(`${service.url}/web-helper`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(
      `the service could not start the web-UI helper (${response.status}): ${(await response.text()).slice(0, 200)}`,
    );
  }
  return (await response.json()) as { host: string; port: number };
}

/** Resolve the identity a launch should use, honouring an explicit `--name`. */
export function identityFor(command: string, args: string[], name?: string): AgentIdentity {
  return agentIdentity(command, args, { name });
}

/**
 * Whether a path exists and is a file — used by the service before spawning a program it was
 * handed over HTTP, so a bad request fails cleanly instead of producing a `spawn ENOENT` in a
 * child that has already been recorded.
 */
export function isExecutableFile(path: string): boolean {
  return existsSync(path);
}
