#!/usr/bin/env node
/**
 * CLI entry: `oc-acp-client -- <agent command> [args...]`
 *
 * This is the CLI of an ACP **client**: the process speaks ACP to the agent on
 * stdio and serves the opencode v2 HTTP/SSE surface, so the opencode v2 TUI can
 * be its interface. Any ACP agent works - the agent is whatever follows `--`.
 *
 * The agent command is everything after `--`, so we never have to understand
 * another tool's flag syntax:
 *
 *   oc-acp-client -- <agent command> [args...]
 *   oc-acp-client -- <agent command> [args...]
 *   oc-acp-client --port 4096 -- npx -y @agentclientprotocol/claude-agent-acp
 *
 * Prints the listening URL on stdout as a single JSON line so scripts (and the
 * e2e harness) can read it without guessing a port.
 *
 * Starting the opencode v2 TUI against this server is the default, and the only
 * path where a v2 client is *required*. `--no-tui` (or `--bridge-port`, which
 * implies it) serves the same surface to any other v2 client, the test
 * harness, or looking at the raw `/api/*` by hand. The TUI is the client verified
 * end to end here; any client attaches to the same OpenAPI surface (with the caveat noted
 * at `--bridge-port`: its state roots are its own, not ours).
 *
 * The client binary is selected by `OPENCODE_BIN` (or `opencode` on `PATH`);
 * there is no flag for it.
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { accessSync, constants, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { daemonsDir, isAlive, listDaemons, pruneDaemons, registerDaemon, unregisterDaemon } from './daemons.js';
import { serviceDir } from './service.js';
import { agentBindingKey, agentBindingLabel, SessionMap, sessionMapPath } from './session-map.js';
import { PACKAGE_NAME, PACKAGE_VERSION, planUpgrade, runUpgrade } from './upgrade.js';
import { readServiceConfig } from './service-config.js';
import {
  countSessions,
  DEFAULT_PAGE,
  listSessions,
  renderSessions,
  renderSyncResult,
  syncSessions,
  type SessionListOptions,
} from './sessions-command.js';
import { AcpClient, launchSpec } from './acp/client.js';
import { isLoopbackHost } from './web-proxy.js';
import { BridgeServer } from './server.js';
import {
  ENV_BIN,
  MIN_MAJOR_VERSION,
  describeVersion,
  installHint,
  readOpenCodeVersion,
  resolveOpenCodeBinary,
  upgradeHint,
  type OpenCodeBinary,
  type OpenCodeVersion,
} from './opencode-bin.js';
import { COMPLETION_SHELLS, completionScript, isCompletionShell, type CompletionShell } from './completions.js';

/**
 * opencode's own subcommands — `opencode --help` lists exactly these. When the
 * user's first bare word is one of them, the command means NATIVE opencode
 * behaviour (`oc-acp-client models -- …` ≡ `opencode models …`): no
 * bridge, no TUI, the argv is handed to the opencode binary as-is and the exit
 * code is its exit code. The directory claim must not touch them — the earlier
 * parser treated `models` as the workspace positional and started a bridge+TUI
 * with `models` in the TUI's argv, which is neither spelling's semantics.
 */
/**
 * Words opencode uses as subcommands, kept ONLY to explain the change.
 *
 * This tool used to forward these straight to the opencode binary: `oc-acp-client upgrade`
 * upgraded *opencode*, `auth`/`mcp`/`plugin` managed opencode's local state. That was
 * wrong — the two products share a name prefix and nothing else. `upgrade`/`update` are
 * now this package's own (see `src/upgrade.ts`), and the rest are refused with a hint
 * rather than silently running opencode. `models`, `api` and `session` used to be WRAPPED
 * (answered by the agent through the bridge); that plumbing counted on the bare word
 * reaching opencode's handler, so it is gone with it — the TUI already shows the agent's
 * models, and `/model` is the gesture that picks one.
 */
const OPENCODE_OWNED_WORDS = new Set([
  'uninstall',
  'acp',
  'api',
  'debug',
  'auth',
  'mcp',
  'plugin',
  'models',
  'stats',
  'mini',
  'run',
  'session',
  'reload',
]);

/**
 * opencode subcommands whose ANSWER depends on which server answers them —
 * so a raw passthrough would be wrong: `models` against opencode's own daemon
 * lists the DAEMON's models, not the ACP agent's, and a user comparing that
 * list with what their TUI can actually pick would see two different worlds
 * (the agent's models arrive via the bridge's config-option plumbing). These
 * are WRAPPED: the bridge starts server-only, and the opencode binary runs
 * with `--server <bridge>` so its own official handler renders the answer —
 * same binary, same output format, but the data is the agent's. Everything
 * else (auth, mcp, plugin, upgrade, …) is the user's local opencode business
 * and stays a raw passthrough.
 */

interface ParsedArgs {
  port: number;
  host: string;
  directory: string;
  /** Undefined when the command is a native opencode subcommand. */
  agentCommand: string | undefined;
  agentArgs: string[];
  /**
   * Start the opencode v2 TUI against this server.
   *
   * **Default true** — that is what makes this one command from nothing to a
   * working TUI, which is the product. `--no-tui` turns it off: the server-only
   * mode any other v2 client attaches to (see `--bridge-port`), by the test
   * harness, and for inspecting the raw surface.
   */
  launch: boolean;
  localSubagentTap: boolean;
  logPath: string | undefined;
  /** opencode flags and any unknown args, passed to the TUI verbatim. */
  passThrough: string[];
  session: string | undefined;
  /** `--continue`: opencode's own semantic, forwarded as-is. */
  continueSession: boolean;
  /**
   * True when the command is a NATIVE opencode subcommand invocation: run the
   * binary with the argv as-is and do not start the bridge or the TUI.
   */
  nativeCommand: boolean;
  /** The leading subcommand itself, when nativeCommand was set. */
  nativeSubcommand: string | undefined;
  /**
   * A bridge-owned subcommand (`ps`): no agent, no TUI, no opencode binary.
   * Handled in `main` before the agent preflight, like the native ones.
   */
  bridgeCommand?: 'sessions' | 'upgrade' | 'service' | 'pair';
  /** `service start|stop|status`. */
  serviceAction?: 'start' | 'stop' | 'status' | 'restart';
  /** `--agent-name <name>`: the identity this daemon answers to. */
  agentName?: string;
  /** `--no-service`: run alone, without the shared service. */
  noService: boolean;
  /** `--stdin-lease`: this bridge dies when its stdin pipe closes. Unused since the service merged
   *  the daemons into one process; kept because third-party launchers may still pass it. */
  stdinLease: boolean;
  /** `--server <url>`: attach to a bridge that is already running. */
  serverUrl?: string;
  /** `serve`: the foreground bridge (opencode's name for `--bridge-port`). */
  serveCommand: boolean;
  /** `pair --remote`: print the tunnel address instead of the local one. */
  pairRemote?: boolean;
  /** `pair --url <base>`: build the links against this origin instead of the server's own. */
  pairUrl?: string;
  /** `serve --service`: be the BACKGROUND service instead of a foreground bridge (opencode's flag). */
  serviceMode: boolean;
  /** `serve --cors`: allowed origins; empty means `*` (the bridge's long-standing answer). */
  corsOrigins: string[];
  /** `--standalone`: a private bridge owned by this process. */
  standalone: boolean;
  /**
   * `--service-port <n>`: the port the SERVICE listens on. Internal — set by `ensureService` when it
   * starts the background service, never typed by a user. opencode spells the same idea
   * `serve --service`; the port is still `serve --port`.
   */
  servicePort?: number;
  /** `--opencode-bin <path>`: what the web-UI helper is started from. */
  opencodeBin?: string;
  /**
   * `--resume-agent-session <id>`: the AGENT's own session id, set by the service when a client
   * asked for `-s`/`-c`. Not a user flag: `--session` means the visible `ses_…` id and is refused
   * alongside `-- <agent>`, which a daemon always has.
   */
  resumeAgentSession?: string;
  /** `--web-password <pass>`: what the web UI must present. */
  webPassword?: string;
  sessionsJson: boolean;
  /** 0 means every row (`--all`). */
  sessionsLimit: number;
  sessionsOffset: number;
  sessionsDirectory?: string;
  sessionsUnknown: string[];
  sessionSync: boolean;
  sessionSyncDryRun: boolean;
  sessionSyncMatch?: string;
  sessionSyncExclude?: string;
  sessionSyncLimit?: number;
  refusedWord?: string;
  replacedFlags: string[];
  cliOnlyFlags: string[];
  /** `--completions <shell>`: print the static completion script and exit. */
  completionShell?: CompletionShell;
  upgradeCheck: boolean;
  upgradeTarget?: string;
  unknownUpgrade: string[];
  sessionsWidth?: number;
}


/**
 * Which agents a `service restart` should bring back.
 *
 * ★ Pure on purpose: the interesting decision is "what is worth restoring", and it is testable
 * without a service. Only agents whose bridge is actually alive are restored (a record with a dead
 * pid is debris), de-duplicated by agent name, and ordered so the output is stable.
 */
export function agentsToRestore(
  endpoints: ReadonlyArray<{
    agent: string;
    command?: string;
    args?: readonly string[];
    typed?: string;
    directory: string;
    port?: number;
    pid?: number;
    alive?: boolean;
  }>,
  isAliveFn: (pid: number) => boolean = isAlive,
): Array<{ agent: string; command: string; args: string[]; directory: string; port?: number }> {
  const seen = new Set<string>();
  const out: Array<{ agent: string; command: string; args: string[]; directory: string; port?: number }> = [];
  for (const endpoint of endpoints) {
    if (seen.has(endpoint.agent)) continue;
    if (!endpoint.command) continue;
    if (typeof endpoint.pid === 'number' && !isAliveFn(endpoint.pid)) continue;
    if (endpoint.alive === false) continue;
    seen.add(endpoint.agent);
    // ★ Restore with the command the user typed: registering the resolved path invents a second
    // identity for the same program (see the `typed` comment in `service-server.ts`).
    const typed = endpoint.typed ?? endpoint.command;
    const spoken = typed.split(' ');
    out.push({
      agent: endpoint.agent,
      command: spoken[0] ?? endpoint.command,
      args: spoken.length > 1 ? spoken.slice(1) : [...(endpoint.args ?? [])],
      directory: endpoint.directory,
      ...(typeof (endpoint as { port?: number }).port === 'number'
        ? { port: (endpoint as { port?: number }).port! }
        : {}),
    });
  }
  return out;
}

/**
 * The note a cross-directory `-s` prints.
 *
 * ★ Native opencode allows it and does NOT switch the tab group: `findSession` looks the id up
 * globally, the API `location` becomes the session's own directory, but the TUI's tabs are grouped by
 * `paths.cwd` (`packages/tui/src/app.tsx` sets it from `process.cwd()`; `session-tabs.tsx` keys
 * `store.cwd[paths.cwd]`). So a session from another project is filed as a tab of the directory you
 * typed the command in — correct, and confusing the first time. Saying it at launch costs one line
 * and answers "why is there a tab from another project".
 */
export function crossDirectoryNote(input: {
  sessionDirectory?: string;
  cwd: string;
  agent?: string;
}): string | undefined {
  if (!input.sessionDirectory) return undefined;
  if (sameDirectory(input.sessionDirectory, input.cwd)) return undefined;
  const who = input.agent ? ` (agent: ${input.agent})` : '';
  return (
    `note: this session belongs to ${input.sessionDirectory}${who}; you are in ${input.cwd}.\n` +
    `      Its tab will be filed under the CURRENT directory, as native opencode does.`
  );
}

function sameDirectory(a: string, b: string): boolean {
  const normalise = (path: string): string => {
    try {
      return realpathSync(path);
    } catch {
      return resolve(path);
    }
  };
  return normalise(a) === normalise(b);
}

/**
 * `-c`/`--continue`: the newest remembered session for this directory, and the agent that
 * owns it. The map is now the only source: without a session there is no way to know which
 * agent to ask, so the CLI errors instead of falling back to a blank conversation.
 */
export function newestContinueEntry(
  entries: Array<
    [
      string,
      {
        directory?: string;
        title?: string;
        agent?: { command: string; args: string[] };
        updatedAt: number;
      },
    ]
  >,
  directory: string,
): { visibleId: string; agent: { command: string; args: string[] } } | undefined {
  const matches = entries
    .filter(
      ([, entry]) =>
        entry.agent !== undefined &&
        entry.directory !== undefined &&
        sameDirectory(entry.directory, directory),
    )
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  // ★ Prefer a conversation the user actually PROMPTED, not merely a fresher row.
  //
  // The bridge pre-creates a shell session for the agent catalog, and that shell is written to the
  // map with `updatedAt = now` (a NEW row has to carry a date for the cap). So after any launch it
  // outranks a conversation used yesterday, and `-c` opened a blank tab: measured end to end on the
  // upgrade path (session created by 0.3.1 → upgrade to 0.4.0 → one launch → `-c` picked the blank
  // shell). A prompted session always carries a title — our fallback title IS the first prompt, and
  // an agent-provided one is a real title — while a shell never does. Fall back to every row when
  // none is titled, so a fresh install still has something to continue.
  const prompted = matches.filter(([, entry]) => (entry.title ?? '').trim().length > 0);
  const pool = prompted.length > 0 ? prompted : matches;
  const top = pool[0];
  return top ? { visibleId: top[0], agent: top[1].agent! } : undefined;
}

/**
 * Translate a `--session <id>` value into the id the agent will answer to.
 *
 * Exported and pure so the startup contract is assertable at its own layer: the id
 * the TUI shows (`ses_…`) is never the agent's own id (a UUID), and sending it raw
 * to `session/load` is what made a resumed session silently restart empty — the
 * agent answered "Internal error" and the bridge opened a brand-new session under
 * the requested id. The session map holds the pairing; an unknown id passes through
 * as given (the agent's load then answers for whether it exists), so agent-native
 * ids learned elsewhere keep working.
 */
export function resolveSessionId(
  requested: string | undefined,
  log: (line: string) => void = () => {},
  launch?: { command: string; args?: readonly string[] },
): string | undefined {
  if (!requested) return undefined;
  const map = new SessionMap(() => {});
  if (launch) {
    const owner = map.agentFor(requested);
    const ownLabel = agentBindingLabel({ command: launch.command, args: [...(launch.args ?? [])] });
    if (owner && agentBindingKey(owner) !== agentBindingKey({ command: launch.command, args: [...(launch.args ?? [])] })) {
      throw new Error(
        `session ${requested} belongs to '${agentBindingLabel(owner)}', not '${ownLabel}'\n` +
          `  One client drives one agent: launch with '${agentBindingLabel(owner)}' ` +
          `(or use -c for this agent's newest conversation).`,
      );
    }
  }
  const acpId = map.acpIdFor(requested);
  if (acpId) {
    log(`[bridge] session map: ${requested} is the agent's ${acpId}`);
    return acpId;
  }
  // ★ A `ses_…` id with no map entry is provably unknown, not "maybe an
  // agent-native id": `ses_` is THIS bridge's namespace (the agent mints UUIDs,
  // and an agent-native id pasted from the agent's own UI passes through above).
  // Continuing anyway made the whole resume run against an id the agent has
  // never heard of: session/load answered "Internal error", the failure
  // fallback started a brand-new agent session under that id, and the tab came
  // up titled `[not resumed] <dir>` — measured end to end, twice. Failing here
  // is cheaper and honest: nothing is spawned, nothing is written to the
  // agent's store.
  if (requested.startsWith('ses_')) {
    throw new Error(
      `unknown session id: ${requested}\n` +
        `  This id is in the bridge's namespace but absent from the session map ` +
        `(~/.opencode-acp-client/sessions.json), so no agent session is known for it.\n` +
        `  List the ids this machine knows:  python3 scripts/list-sessions.py\n` +
        `  Or resume the newest conversation in this directory:  -c`,
    );
  }
  return requested;
}

/**
 * The resume fields a BridgeServer may be given.
 *
 * ★ In ATTACHED mode the session belongs to the REMOTE bridge — it is the one the service asked to
 * load it (`attachThroughService` → `requestAgent({ resume })`). Passing the resume here as well
 * made this process build a BridgeServer that spawned its OWN agent for the same session: two
 * writers, so the remote load was refused and the tab the TUI actually talks to showed "could not
 * load this session" while an invisible second agent had succeeded.
 *
 * Measured (one `-s`, clean machine): two `dsh` processes — one child of this launcher, one of the
 * service — and the TUI was pointed at the service's URL, which was the one that failed.
 */
export function bridgeResumeFields(input: {
  attached: boolean;
  resolvedSession?: string;
  resumeAgentSession?: string;
  visibleSessionId?: string;
}): { resumeSession?: string; resumeVisibleSessionId?: string } {
  if (input.attached) return {};
  const session = input.resolvedSession ?? input.resumeAgentSession;
  return {
    ...(session ? { resumeSession: session } : {}),
    ...(input.visibleSessionId ? { resumeVisibleSessionId: input.visibleSessionId } : {}),
  };
}

/**
 * ` (abc1234)` for a build that recorded its commit, or `''`.
 *
 * Read at runtime from `dist/build-info.json` (written by `scripts/build-info.mjs`) rather than
 * compiled in, so the value travels with the shipped artefact and never goes stale against it.
 */
function buildStamp(): string {
  try {
    const raw = readFileSync(new URL('./build-info.json', import.meta.url), 'utf8');
    const info = JSON.parse(raw) as { commit?: unknown; dirty?: unknown };
    if (typeof info.commit !== 'string' || info.commit.length === 0) return '';
    return ` (${info.commit}${info.dirty === true ? '+dirty' : ''})`;
  } catch {
    return '';
  }
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  let port = 0;
  let host = '127.0.0.1';
  /** `--bridge-port` was given: the user wants a server, not the TUI. */
  let portSpecified = false;
  /** `--bridge-host` was given (it is only meaningful with a server). */
  let hostSpecified = false;
  /** `--web-password <pass>` (or OPENCODE_WEB_PASSWORD): what that page must present. */
  let webPassword: string | undefined;
  /** `--agent-name`: the identity a daemon answers to, and what a client attaches by. */
  let agentName: string | undefined;
  /** `--no-service`: this process is deliberately alone, not owned by the background service. */
  let noService = false;
  /** `--stdin-lease`: the service holds our stdin open; EOF on it means it is gone. */
  let stdinLease = false;
  /** `serve --service`: the background service, not a foreground bridge. */
  let serviceMode = false;
  /** `pair --url <base>`. */
  let pairUrl: string | undefined;
  /** `pair --remote`: print the tunnel address instead of the local one (`service set remote true`). */
  let pairRemote = false;
  /** `--server <url>`: attach the TUI to a bridge that is already running. */
  let serverUrl: string | undefined;
  /** `serve`: the foreground bridge, spelled the way opencode spells it. */
  let serveCommand = false;
  /** `serve --cors <origin>`: repeatable, and an empty list means the permissive default. */
  const corsOrigins: string[] = [];
  /** `--standalone`: a private bridge that dies with this process, not the service's. */
  let standalone = false;
  /** `--service-port`: where the service itself listens. */
  let servicePort: number | undefined;
  /** `--opencode-bin`: the binary the web-UI helper is started from. */
  let opencodeBin: string | undefined;
  /** `--resume-agent-session`: the agent's own id, from the service. */
  let resumeAgentSession: string | undefined;
  // The bridge's workspace: the FIRST bare positional (opencode's own
  // `opencode [flags] [<directory>]` spelling), defaulting to the cwd.
  let directory: string | undefined;
  // Whether the previous argv word was a forwarded flag that may take its value
  // as the next word — a bare word after it belongs to the flag, not to us.
  let lastWasForwardedFlag = false;
  // The first bare word decides the mode: an opencode subcommand means NATIVE
  // opencode behaviour (no bridge, no TUI, argv as-is); anything else may
  // become the workspace directory. Judged once, on the first bare word.
  let nativeCommand = false;
  /** An opencode-owned word we refuse, with a hint (see OPENCODE_OWNED_WORDS). */
  let refusedWord: string | undefined;
  /**
   * opencode flags this bridge replaces. Recorded, not forwarded: `--server` would point the
   * TUI somewhere other than the bridge (which IS the server), and `--standalone` would have
   * it start a server of its own. Silently dropping them made `--server <url>` fall through
   * to the DIRECTORY rule — measured: `chdir '…' -> 'http://example.com'`.
   */
  const replacedFlags: string[] = [];
  /** opencode CLI tools that are not TUI flags at all (see the parse branch). */
  const cliOnlyFlags: string[] = [];
  /** `--completions <shell>`: a CLI tool owned by this package. */
  let completionShell: CompletionShell | undefined;
  /** `upgrade --check`: look up the version and stop. */
  let upgradeCheck = false;
  /** A version to install, from `upgrade <version>`. */
  let upgradeTarget: string | undefined;
  let nativeSubcommand: string | undefined;
  let sawFirstBare = false;
  let launch = true;
  let localSubagentTap = false;
  let logPath: string | undefined;
  let session: string | undefined;
  let continueSession = false;
  let bridgeCommand: 'sessions' | 'upgrade' | 'service' | 'pair' | undefined;
  /** The next bare word after `service` is its subcommand. */
  /** `session` was typed, so its next word (`list`) belongs to it. */
  let sawSessionWord = false;
  /** `service start|stop|status`. */
  let serviceAction: 'start' | 'stop' | 'status' | 'restart' | undefined;
  let sessionsJson = false;
  /** 0 means "every row"; `--all`. */
  let sessionsLimit = DEFAULT_PAGE;
  let sessionsOffset = 0;
  let sessionsDirectory: string | undefined;
  let sessionSync = false;
  let sessionSyncDryRun = false;
  let sessionSyncMatch: string | undefined;
  let sessionSyncExclude: string | undefined;
  let sessionSyncLimit: number | undefined;
  /** Explicit table width; `stdout.columns` is undefined when piped. */
  let sessionsWidth: number | undefined;
  /**
   * Words and flags `sessions` did not recognise. Collected, not ignored: `--director`
   * (a typo) used to be swallowed whole and the command printed every session, which
   * looked exactly like "the filter does not work".
   */
  const sessionsUnknown: string[] = [];
  const unknownUpgrade: string[] = [];
  const passThrough: string[] = [];
  let index = 0;

  // The contract with the user (the owner's rule): a flag shared with opencode
  // keeps opencode's name AND meaning wherever the two agree (`--directory`,
  // `--session`, `--continue`); where they disagree, the bridge's flag gets a
  // bridge-qualified name (`--bridge-port` etc. — opencode's `--port` is its
  // own server, ours is the ACP bridge); everything unrecognized is opencode's
  // business and passed to the TUI verbatim, in order.
  for (; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--') {
      index += 1;
      break;
    }
    // Shared name, shared meaning — but the DIRECTORY is now a positional
    // argument, exactly as opencode spells it (`opencode [flags] [<directory>]`).
    // `--directory`/`-C` therefore are NOT ours either: they forward like every
    // other unrecognized word, and the TUI (opencode) consumes them itself. The
    // bridge's own directory comes from the first bare positional before `--` —
    // but only one that is NOT the value of a forwarded flag: a word right after
    // a `--something` belongs to that flag (opencode flags take their value as
    // the next argument), so claiming it as the directory would corrupt the
    // forwarded argv. The one exception is a value the TUI itself would reject:
    // we do not know which flags take values, so the pair rule is the only
    // honest guess — and a directory that follows a flag the user meant to give
    // a value to is the user's call, exactly as opencode would parse it.
    // ★ Refused, not dropped. Both are opencode's way of choosing a server, and this tool
    // IS the server — silently ignoring them is how a flag the user typed stops mattering.
    // The value is consumed first: without that, `--server <url>` left the URL to be
    // claimed as the workspace directory (measured: `chdir '/repo' -> 'http://example.com'`).
    // ★ Accepted now, and it means what it means in opencode: the bridge is somewhere else, start
    // the TUI against it. It was refused while this tool WAS the server for every client; with
    // daemons that is no longer true, and refusing the flag would be refusing its own design.
    if (arg === '--server' || arg.startsWith('--server=')) {
      const serverValue = arg === '--server' ? String(argv[++index] ?? '') : arg.slice('--server='.length);
      // ★ Same rule as opencode v2.4.6: a bare host is accepted, and loopback gets http:// while
      // anything else gets https:// — the guess goes towards TLS because the service password
      // travels in this URL.
      try {
        serverUrl = inferServerUrl(serverValue);
      } catch (error) {
        throw new Error(`--server ${serverValue}: ${(error as Error).message}`);
      }
      lastWasForwardedFlag = false;
      continue;
    }
    // ★ `--standalone`: the bridge is this process's child and dies with it.
    //
    // opencode's shape (`standalone.ts`): spawn the server with `stdin: "pipe"`, treat EOF on that
    // pipe as the end of the ownership lease, and never touch `service.json`. So a machine can run
    // any number of standalone bridges without disturbing the shared one — and `opencode` /
    // `oc-acp-client` with no arguments still find the same server they did before.
    if (arg === '--standalone') {
      standalone = true;
      lastWasForwardedFlag = false;
      continue;
    }
    // ★ `--completions <shell>` is OUR CLI tool, not the TUI's: it prints a static script for
    // the command surface below and exits without touching an agent. The shell names and the
    // flag spelling mirror opencode's; the command inventory is ours (see completions.ts).
    if (arg === '--completions' || arg.startsWith('--completions=')) {
      const shell = arg === '--completions' ? String(argv[++index] ?? '') : arg.slice('--completions='.length);
      if (!isCompletionShell(shell)) {
        throw new Error(
          `--completions needs a shell: ${COMPLETION_SHELLS.join(', ')}` +
            (shell ? ` (got \`${shell}\`)` : ''),
        );
      }
      completionShell = shell;
      lastWasForwardedFlag = false;
      continue;
    }
    // ★ `--wizard` is opencode's own command builder; forwarding it to the TUI means nothing,
    // and with no `-- <agent>` it fell through to "print help and exit 0" — success that did
    // nothing. Refuse it with a hint instead (as before).
    if (arg === '--wizard') {
      cliOnlyFlags.push(arg);
      lastWasForwardedFlag = false;
      continue;
    }
    // ★ The action word after `service`. It has to be claimed HERE, beside `upgrade`'s version and
    // `stop`'s pid, because `!sawFirstBare` already consumed the command name — a second bare word
    // never reaches that branch and fell through to the directory rule instead. Measured: every
    // `service <action>` answered "service needs an action".
    // ★ `session list`. Claimed here, beside `service`'s action, because `!sawFirstBare` has
    // already consumed the command name — a second bare word never reaches that branch.
    if (bridgeCommand === 'sessions') {
      if (sawSessionWord && arg === 'list') {
        sawSessionWord = false;
        continue;
      }
      if (sawSessionWord && arg === 'sync') {
        sessionSync = true;
        sawSessionWord = false;
        continue;
      }
      if (arg.startsWith('--')) {
        // flags fall through to the sessions handlers below
      } else if (sawSessionWord) {
        throw new Error(
          `session ${arg}: only \`session list\` and \`session sync\` are implemented here ` +
            `(opencode's session delete/export/import manage ITS store, not this bridge's)`,
        );
      } else {
        sessionsUnknown.push(arg);
        continue;
      }
    }
    if (bridgeCommand === 'service' && (arg === 'start' || arg === 'stop' || arg === 'status' || arg === 'restart')) {
      if (serviceAction !== undefined) {
        throw new Error(
          `\`service\` takes one action, not \`${serviceAction} ${arg}\``,
        );
      }
      serviceAction = arg;
      continue;
    }
    // Bare words only for this branch: `--opencode-bin` is the ONE global flag meaningful to
    // `service start`/`restart` (it selects the binary the web-UI helper runs). Anything else —
    // a word or an unrelated flag such as `-s` — would be parsed and then ignored by the service
    // command, which is the same silent no-op as `service status -- <agent>`.
    if (bridgeCommand === 'service' && serviceAction !== undefined) {
      if (arg.startsWith('-') && !arg.startsWith('--opencode-bin') && arg !== '--help' && arg !== '-h') {
        throw new Error(
          `\`service ${serviceAction}\` takes no flag "${arg}" (only \`--opencode-bin\` for the web-UI helper)`,
        );
      }
      if (!arg.startsWith('-')) {
        throw new Error(
          `\`service ${serviceAction}\` takes no further arguments (got "${arg}"): agents start on ` +
            `first attach, with \`oc-acp-client -- <agent>\``,
        );
      }
    }
    if (!arg.startsWith('-') && arg !== '' && !lastWasForwardedFlag) {
      // ★ A bare word after `upgrade` is the VERSION, never a directory. Checked before
      // the directory rule below, which claimed `0.4.0` while the flag-style branch near
      // the end of this loop never saw it — the argument is not a flag.
      if (bridgeCommand === 'upgrade') {
        upgradeTarget = arg;
        continue;
      }
      // The FIRST bare word chooses the mode. A subcommand is native opencode:
      // NO bridge, NO TUI, and every later word is the subcommand's own
      // argument (`opencode session ls`, `opencode api POST …`) — never a
      // directory claim, which an earlier version let a second bare word
      // corrupt. Everything before `--` forwards untouched.
      if (!sawFirstBare) {
        sawFirstBare = true;
        // ★ `ps` and `stop` are GONE. With the service hosting every bridge, it IS the
        // agent list, so `service status` answers what `ps` did and `service stop` does what `stop
        // --all` did. Neither word exists in opencode, and keeping a second name for a job that
        // already has one is how a command surface doubles in size for nothing.
        //
        // Refused by name rather than forwarded: opencode has no `ps`, and a passthrough would
        // answer about its own server — a different product, silently.
        if (arg === 'sessions' || arg === 'ls') {
        throw new Error(
          `\`${arg}\` is gone: it is \`oc-acp-client session list\`, the spelling opencode uses`,
        );
      }
      // ★ `ps` / `daemons` were RELEASED (v0.1.0 through v0.3.0), so they are refused by name with
      //   the replacement: someone has them in their fingers or in a script.
      //
      //   `stop` is NOT in this list, and the reason is worth writing down: it existed only between
      //   the commit that added it and the commit that removed it, both inside v0.3.1's history, so
      //   NO RELEASE EVER HAD IT. A message telling a user "`stop` is gone, try `service stop`"
      //   invents a migration that nobody has to make, and teaches a command that never shipped.
      if (arg === 'ps' || arg === 'daemons') {
          throw new Error(
            `\`${arg}\` is gone: \`oc-acp-client service status\` lists the agents the background ` +
              `service is running, and \`oc-acp-client service stop\` stops it (with every daemon it owns)`,
          );
        }
        // ★ `serve` is the name this behaviour has in opencode ("Start the v2 API and web server"),
        // and the flag it used to be spelled with — `--bridge-port` — keeps working as an alias with
        // a warning. Renaming outright would break every script and systemd unit that pins a port;
        // keeping both silently would leave two names for one thing in the docs forever.
        // ★ `serve` is the only spelling. opencode has no `daemon` and no `supervisor`, and neither
        // do we: the service builds each `BridgeServer` in its own process, so there is nothing for
        // a per-agent child command to do.
        if (arg === 'serve') {
          serveCommand = true;
          // ★ This IS the first bare word, and saying so is what lets the directory argument
          // through: without it the next bare word re-entered this branch and was forwarded as an
          // opencode argument, so `serve /work -- agent` built a bridge for the PROCESS'S cwd.
          // Measured on all three platforms — every web/e2e run was serving the wrong directory.
          sawFirstBare = true;
          lastWasForwardedFlag = false;
          continue;
        }
        // ★ `service` and `pair` are opencode's words for "manage the background server" and
        // "print a link to it". Both now mean the same here, over the service.
        if (arg === 'service') {
          bridgeCommand = 'service';
          lastWasForwardedFlag = false;
          continue;
        }
        if (arg === 'pair') {
          bridgeCommand = 'pair';
          lastWasForwardedFlag = false;
          continue;
        }
        // ★ `session list` — opencode's spelling, and the rule for everything here: what we
        // implement must look like what opencode implements. `sessions` and `ls` remain as
        // aliases so existing muscle memory and scripts keep working; the documented form is
        // opencode's.
        // ★ Only opencode's spelling. `sessions` and `ls` were our aliases; with compatibility off
        // the table there is one name for this, and it is the one opencode uses.
        if (arg === 'session') {
          bridgeCommand = 'sessions';
          lastWasForwardedFlag = false;
          // `session` takes `list` as its subcommand; its absence is handled where the command
          // runs (a bare `session` means `session list`, which is the only verb we have).
          sawSessionWord = true;
          continue;
        }
        // Our own updater. It was a passthrough once, which meant `oc-acp-client upgrade`
        // upgraded opencode — a different product on a different version line.
        if (arg === 'upgrade' || arg === 'update') {
          bridgeCommand = 'upgrade';
          lastWasForwardedFlag = false;
          continue;
        }
        if (OPENCODE_OWNED_WORDS.has(arg)) {
          // A deliberate refusal. Forwarding these ran opencode's own command — same word,
          // different product — so the failure a user saw was opencode's answer to a
          // question they had not asked. Passing the binary on still works, explicitly.
          refusedWord = arg;
          continue;
        }
      }
      if (nativeCommand) {
        lastWasForwardedFlag = false;
        passThrough.push(arg);
        continue;
      }
      if (directory === undefined) {
        // opencode's own rule: a bare positional before `--` is the directory.
        directory = arg;
        lastWasForwardedFlag = false;
        continue;
      }
      // A second bare word in bridge mode: opencode's own subcommand-style
      // usage after a directory (`opencode /work models`), so it forwards.
      lastWasForwardedFlag = false;
      passThrough.push(arg);
      continue;
    }
    // Track whether THIS word completes the value of a forwarded flag, so the
    // NEXT bare word can be judged as a directory on its own merits.
    lastWasForwardedFlag = arg.startsWith('-') && !arg.startsWith('--bridge');
    if (arg === '--session' || arg === '-s' || arg.startsWith('--session=')) {
      session =
        arg === '--session' || arg === '-s' ? String(argv[++index]) : arg.slice('--session='.length);
      continue;
    }
    if (arg === '--continue' || arg === '-c') {
      continueSession = true;
      // opencode's own flag must still reach the TUI: IT is the one that loads
      // the remembered session list into its store.
      passThrough.push(arg);
      continue;
    }
    // Bridge-only concerns, named so they cannot be confused with opencode's.
    // ★ `serve` takes opencode's three flags, spelled the same way. `--port` is NOT a passthrough
    // on `serve` — opencode's own top level has no `--port`, so the brief is unambiguous once the
    // word `serve` has been seen; the top-level passthrough rule still applies everywhere else.
    if (serveCommand && (arg === '--port' || arg.startsWith('--port='))) {
      port = arg === '--port' ? Number(argv[++index]) : Number(arg.slice('--port='.length));
      portSpecified = true;
      // ★ Cleared, because this flag is OURS now. The marker means "the previous word was a flag
      // opencode owns, so the next bare word is its VALUE — never a directory"; leaving it set made
      // `serve --port 8080 /work -- agent` drop `/work` and serve the process's own cwd. Measured:
      // every e2e run was pointing at the wrong directory while all the HTTP checks still passed.
      lastWasForwardedFlag = false;
      continue;
    }
    // ★ `--cors`, spelled and repeated as opencode spells it: "Additional allowed CORS origin
    // (repeat for multiple origins)". The default stays `*` because the desktop's renderer is
    // `oc://renderer` — a real cross-origin page — and the bridge is loopback-only unless somebody
    // widens it. Passing the flag narrows the answer instead of widening it, which is what makes it
    // worth having: an operator who exposed the bridge can say who may talk to it.
    if (serveCommand && (arg === '--cors' || arg.startsWith('--cors='))) {
      corsOrigins.push(arg === '--cors' ? String(argv[++index]) : arg.slice('--cors='.length));
      lastWasForwardedFlag = false;
      continue;
    }
    // ★ `serve --directory D` is the workspace, the same value opencode's own `--directory` names.
    // Without this the argument reached only the TUI (which `serve` does not start) and the bridge
    // quietly served its own cwd — the same shape of failure as the lost positional directory.
    if (serveCommand && (arg === '--directory' || arg.startsWith('--directory='))) {
      directory = arg === '--directory' ? String(argv[++index]) : arg.slice('--directory='.length);
      lastWasForwardedFlag = false;
      continue;
    }
    if (serveCommand && (arg === '--hostname' || arg.startsWith('--hostname='))) {
      host = arg === '--hostname' ? String(argv[++index]) : arg.slice('--hostname='.length);
      hostSpecified = true;
      lastWasForwardedFlag = false;
      continue;
    }
    if (arg === '--agent-name' || arg.startsWith('--agent-name=')) {
      agentName = arg === '--agent-name' ? String(argv[++index]) : arg.slice('--agent-name='.length);
      continue;
    }
    if (arg === '--no-service') {
      noService = true;
      continue;
    }
    if (arg === '--stdin-lease') {
      stdinLease = true;
      continue;
    }
    // ★ `serve --service` — opencode's own spelling: its service command is built as
    //   `[...selfCommand(), "serve", "--service"]` (`packages/cli/src/services/service-config.ts`).
    // ★ opencode's `pair` flags. `--url` and `--remote` are both honoured: `--url` builds the links
    //   against an address you reach, and `--remote` prints the tunnel address the service derived
    //   (`service set remote true`, `src/remote.ts` via `@opentunnel/client`). `--yes`/`-y` are
    //   refused BY NAME — they answer a confirmation prompt this CLI does not have, and a flag that
    //   silently does nothing is worse than one that says it cannot.
    //
    //   ★ This used to consume `--remote` into a dead flag and then reach a refusal that repeated
    //   `--remote` too: the branch below returned early, so the sentence was unreachable, and a
    //   later "cleanup" that deleted the setter turned a documented feature into a refusal. The
    //   register in docs/UPSTREAM-DELTAS.md is the authority: `--remote` is added, `--yes` is not.
    if (bridgeCommand === 'pair' && arg === '--remote') {
      pairRemote = true;
      continue;
    }
    if (bridgeCommand === 'pair' && (arg === '--url' || arg.startsWith('--url='))) {
      const urlValue = arg === '--url' ? String(argv[++index] ?? '') : arg.slice('--url='.length);
      // Mirrors opencode's `--url` rule: a printed link must not carry credentials, a query or a
      // fragment (the browser would drop the last two), and trailing slashes are noise.
      try {
        pairUrl = parseServerUrl(urlValue);
      } catch (error) {
        throw new Error(`--url ${urlValue}: ${(error as Error).message}`);
      }
      continue;
    }
    if (bridgeCommand === 'pair' && (arg === '--yes' || arg === '-y')) {
      throw new Error(
        `\`${arg}\` is not supported: it exposes the service through a tunnel provider, and this ` +
          `tool has none. Pass \`--url <base>\` to build the links against an address you already ` +
          `reach (a proxy, a tunnel you run yourself).`,
      );
    }
    // ★ opencode's `serve --stdio` speaks the API over the process's own stdio instead of a port.
    //   This bridge IS the HTTP surface the TUI talks to; a stdio transport would be a second one,
    //   and nothing here implements it. Refused by name so a script gets a sentence, not silence.
    if (arg === '--stdio') {
      throw new Error(
        '`--stdio` is not supported: this bridge serves the opencode v2 API over HTTP only. ' +
          'Drop it and use `--port` / `--hostname`.',
      );
    }
    if (arg === '--service') {
      serviceMode = true;
      continue;
    }
    if (arg === '--service-port' || arg.startsWith('--service-port=')) {
      servicePort = Number(
        arg === '--service-port' ? argv[++index] : arg.slice('--service-port='.length),
      );
      continue;
    }
    if (arg === '--resume-agent-session' || arg.startsWith('--resume-agent-session=')) {
      resumeAgentSession =
        arg === '--resume-agent-session' ? String(argv[++index]) : arg.slice('--resume-agent-session='.length);
      continue;
    }
    if (arg === '--opencode-bin' || arg.startsWith('--opencode-bin=')) {
      opencodeBin = arg === '--opencode-bin' ? String(argv[++index]) : arg.slice('--opencode-bin='.length);
      continue;
    }
    // ★ `--web-proxy` is not a user flag any more. `serve` and `--standalone` start their own
    // helper automatically; a service bridge asks the service. The BridgeServer option remains
    // for unit fixtures that inject a fake helper, but argv does not expose it.
    if (arg === '--web-proxy' || arg.startsWith('--web-proxy=')) {
      throw new Error(
        '`--web-proxy` is no longer a CLI flag: `serve`/`--standalone` start their own local helper ' +
          'automatically, and an attached TUI uses the service helper. Remove the flag.',
      );
    }
    if (arg === '--web-password' || arg.startsWith('--web-password=')) {
      webPassword = arg === '--web-password' ? String(argv[++index]) : arg.slice('--web-password='.length);
      continue;
    }
    if (arg === '--bridge-local-tap') {
      localSubagentTap = true;
      continue;
    }
    if (bridgeCommand === 'upgrade') {
      if (arg === '--check') upgradeCheck = true;
      else unknownUpgrade.push(arg);
      continue;
    }
    if (bridgeCommand === 'sessions') {
      const takeValue = (flag: string): string => {
        const next = argv[index + 1];
        if (next === undefined || next === '--') {
          throw new Error(`\`${flag}\` requires a value`);
        }
        index += 1;
        return next;
      };
      // ★ Removed on purpose, and refused LOUDLY rather than ignored. Checked before
      // `if (sessionSync)` so both `session list` and `session sync` give the same error.
      if (arg === '--agent' || arg === '-A' || arg.startsWith('--agent=')) {
        const sub = sessionSync ? 'session sync' : 'session list';
        throw new Error(
          '--agent is gone: name the agent after `--`, exactly as you launch it ' +
            `(e.g. \`oc-acp-client ${sub} -- kimi acp\`). For a partial match, pipe through grep: ` +
            '`oc-acp-client session list | grep kimi`',
        );
      }
      if (arg === '--json') sessionsJson = true;
      else if (arg === '--directory' || arg === '-C') sessionsDirectory = takeValue(arg);
      else if (arg.startsWith('--directory=')) sessionsDirectory = arg.slice('--directory='.length);
      else if (sessionSync) {
        if (arg === '--dry-run') sessionSyncDryRun = true;
        else if (arg === '--match') sessionSyncMatch = takeValue(arg);
        else if (arg.startsWith('--match=')) sessionSyncMatch = arg.slice('--match='.length);
        else if (arg === '--exclude') sessionSyncExclude = takeValue(arg);
        else if (arg.startsWith('--exclude=')) sessionSyncExclude = arg.slice('--exclude='.length);
        else if (arg === '--limit') sessionSyncLimit = Number(takeValue(arg));
        else if (arg.startsWith('--limit=')) sessionSyncLimit = Number(arg.slice('--limit='.length));
        else sessionsUnknown.push(arg);
      }
      else if (arg === '--all') sessionsLimit = 0;
      else if (arg === '--limit') sessionsLimit = Number(argv[++index]) || DEFAULT_PAGE;
      else if (arg.startsWith('--limit=')) sessionsLimit = Number(arg.slice('--limit='.length)) || DEFAULT_PAGE;
      else if (arg === '--offset') sessionsOffset = Math.max(0, Number(argv[++index]) || 0);
      else if (arg.startsWith('--offset=')) sessionsOffset = Math.max(0, Number(arg.slice('--offset='.length)) || 0);
      else if (arg === '--width') sessionsWidth = Number(argv[++index]) || undefined;
      else if (arg.startsWith('--width=')) sessionsWidth = Number(arg.slice('--width='.length)) || undefined;
      else if (arg === '--next') sessionsOffset = -1;
      else {
        sessionsUnknown.push(arg);
      }
      continue;
    }
    // ★ Removed, and refused by name. Falling through would hand them to opencode, which would
    // answer about ITS port — a different product answering a question nobody asked.
    if (
      arg === '--bridge-port' || arg.startsWith('--bridge-port=') ||
      arg === '--bridge-host' || arg.startsWith('--bridge-host=') ||
      arg === '--bridge-log' || arg.startsWith('--bridge-log=') ||
      arg === '--no-tui'
    ) {
      throw new Error(
        `\`${arg.split('=')[0]}\` is gone: \`serve\` replaced it ` +
          `(\`serve --port N --hostname H <dir> -- <agent>\` and it prints the ready line itself)`,
      );
    }
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    }
    // ★ `--version`/`-v` are OURS. They used to fall through to the TUI, which printed
    // nothing useful and then failed with "missing agent command" — a tool that cannot
    // state its own version. The number is this package's; the opencode binary it pairs
    // with is a separate question and deliberately not mixed in here.
    if (arg === '--version' || arg === '-v') {
      // ★ The commit too, when `dist/build-info.json` is beside us. Two builds of the same
      // version are otherwise indistinguishable, and that ambiguity once sent a session-recovery
      // investigation after a version skew nobody could see.
      process.stdout.write(`${PACKAGE_NAME} ${PACKAGE_VERSION}${buildStamp()}\n`);
      process.exit(0);
    }
    // Anything else is opencode's: TUI flags (`--auto`, `--prompt …`,
    // `--log-level …`), `-c`-style shorts, `--flag=value`, subcommands
    // (`models`, `run`, …), or plain arguments. Forwarded verbatim; a value
    // flag followed by a bare word stays a pair because we never look ahead.
    passThrough.push(arg);
  }

  // ★ Specifying a port means "serve, do not start the TUI" (the other-v2
  // client use case). A host alone is not a server request: it only has meaning
  // with a port (or an explicit --no-tui for the random-port server).
  if (standalone && serverUrl) {
    // opencode refuses this pair in as many words: one says "use mine", the other "use that one".
    throw new Error('--server and --standalone cannot be combined');
  }
  // ★ `serve --service` is NOT a foreground bridge: it is the background service, which has no
  //   agent of its own (it hosts one bridge per agent). Everything below about "be the server, serve
  //   the page, name a port" belongs to the foreground case, and applying it here made the command
  //   fall through to "serve needs an agent" and print the help page.
  if (serveCommand && !serviceMode) {
    // `serve` means "be the server"; it does not require a pinned port (a free one is fine, and the
    // ready line names it).
    portSpecified = true;
    // ★ And it serves the page, exactly as `opencode serve` does. The page's bytes come from an
    //   `opencode serve` the SERVICE owns — started on first use, one per machine, shared by every
    //   bridge — so neither the address nor the password is the user's to supply. A generated
    //   password lands in `service.json` beside opencode's own `password` field; loopback callers
    //   never present it, which is the same rule a real `opencode serve` follows.
    webPassword ??= process.env['OPENCODE_WEB_PASSWORD'] ?? randomBytes(16).toString('hex');
  }
  if (portSpecified) launch = false;
  if (hostSpecified && !portSpecified && launch) {
    throw new Error(
      '--bridge-host needs --bridge-port (or --no-tui); pass --bridge-port <n> to serve, ' +
        'or drop --bridge-host to start the TUI',
    );
  }

  const [agentCommand, ...agentArgs] = argv.slice(index);
  if (session && continueSession) {
    throw new Error('use either --session/-s or --continue/-c, not both');
  }
  // One client = one agent: a resumed session (or -c) carries its agent in the map,
  // so an agent command alongside it is either redundant or the old ambiguity —
  // refuse it. `--` is for STARTING a new session only.
  // ★ `--standalone` needs an agent, but a RESUMED session already names one: the map stores the
  // command that created it (`agent: {command, args}`), and that is exactly what the private bridge
  // reattaches. Refusing here made `--standalone -s <id>` impossible — which is the form every
  // epilogue case uses, so `scripts/e2e-epilogue.sh` launched a client that exited on its first
  // line (0-byte log, `Pane is dead (status 1)`).
  //
  // So the requirement is "an agent is known", not "an agent was typed": the resume path resolves
  // it from the map, and only a bare `--standalone` with neither shapes an error — refused below,
  // where the agent command is finally resolved, because only there can the map be consulted.
  if (standalone && !agentCommand && session === undefined && !continueSession) {
    throw new Error('--standalone needs an agent: the private bridge must know whom to drive');
  }
  if ((session || continueSession) && agentCommand) {
    throw new Error(
      'do not pass an agent command with -s/-c: the session (or -c\'s newest session) ' +
        'fixes the agent; use -- <agent> only to start a new session',
    );
  }
  // ★ A refused opencode word fails HERE, loudly. It used to be forwarded to the opencode
  // binary instead, which answered a question about a different product — and silently, so
  // `oc-acp-client upgrade` moving opencode looked like it had upgraded this package.
  if (cliOnlyFlags.length > 0) {
    const flag = cliOnlyFlags[0]!;
    throw new Error(
      `\`${flag}\` is opencode's own CLI tool, not a flag of the TUI this tool drives. ` +
        `Run \`opencode ${flag}\` directly.`,
    );
  }
  if (replacedFlags.length > 0) {
    // ★ A refusal, not a warning. These two choose a SERVER, and this tool is one — a run
    // that ignored them would look like it honoured them, which is the same mistake
    // `--server`'s value-as-directory made in a louder way.
    const flag = replacedFlags[0]!;
    throw new Error(
      `\`${flag}\` is not accepted: this tool IS the server the TUI talks to. ` +
        `Run \`opencode ${flag} …\` directly if you want the TUI pointed somewhere else.`,
    );
  }
  if (refusedWord) {
    throw new Error(
      `\`${refusedWord}\` is opencode's command, not this tool's. ` +
        `Run \`opencode ${refusedWord}\` for it, or see \`oc-acp-client --help\` for ours ` +
        `(sessions, ps, upgrade, update).`,
    );
  }
  // A native subcommand IS opencode: no agent, no bridge, no `--`. The only
  // syntactic difference from the bridge usage, so the check must not demand
  // what that mode never has.
  // `--server <url>` names the bridge, so there is no agent to name — the same reason `-s` / `-c`
  // are exempt.
  if (
    !agentCommand &&
    !nativeCommand &&
    !bridgeCommand &&
    !session &&
    !continueSession &&
    !serverUrl &&
    // `serve --service` hosts every agent's bridge itself; it is not one agent's launch.
    !serviceMode &&
    completionShell === undefined
  ) {
    printHelp();
    throw new Error('missing agent command (put it after --)');
  }
  // ★ `service` is the one subcommand whose meaning is entirely its action, so an absent or
  // mistyped one is refused HERE — before any process, port or state file is touched. It used to be
  // accepted (and `service bogus` was even claimed as a directory), with the failure surfacing later
  // inside `runServiceCommand`; a parser that accepts a word it cannot honour is the same defect
  // class as `pair --remote`: the user reads success until something else breaks.
  if (bridgeCommand === 'service' && !serviceAction) {
    throw new Error('`service` needs an action: start, stop, restart, status');
  }
  // ★ `oc-acp-client service status -- dsh` used to run and silently ignore `dsh` — a parser
  // accepting a word it cannot honour, the very defect class this surface is meant to avoid. The
  // service is per-machine; an agent is started by attaching to it, not by naming it here.
  if (bridgeCommand === 'service' && (agentCommand !== undefined || agentArgs.length > 0)) {
    throw new Error(
      '`service` takes no `-- <agent>`: it manages the background service.\n' +
        '  Agents start on first attach: `oc-acp-client -- <agent>`.',
    );
  }
  if (serviceMode && (agentCommand !== undefined || agentArgs.length > 0)) {
    throw new Error('`serve --service` takes no agent: the service hosts one bridge per agent');
  }
  return {
    port,
    host,
    directory: directory ?? process.cwd(),
    nativeCommand,
    nativeSubcommand,
    bridgeCommand,
    sessionsJson,
    sessionsLimit,
    sessionsOffset,
    ...(sessionsDirectory !== undefined ? { sessionsDirectory } : {}),
    sessionsUnknown,
    sessionSync,
    sessionSyncDryRun,
    ...(sessionSyncMatch !== undefined ? { sessionSyncMatch } : {}),
    ...(sessionSyncExclude !== undefined ? { sessionSyncExclude } : {}),
    ...(sessionSyncLimit !== undefined ? { sessionSyncLimit } : {}),
    ...(refusedWord ? { refusedWord } : {}),
    replacedFlags,
    cliOnlyFlags,
    ...(completionShell ? { completionShell } : {}),
    upgradeCheck,
    ...(upgradeTarget ? { upgradeTarget } : {}),
    unknownUpgrade,
    ...(sessionsWidth ? { sessionsWidth } : {}),
    webPassword,
    agentName,
    noService,
    stdinLease,
    serviceMode,
    pairUrl,
    pairRemote,
    serverUrl,
    serveCommand,
    standalone,
    corsOrigins,
    serviceAction,
    servicePort,
    opencodeBin,
    resumeAgentSession,
    agentCommand,
    agentArgs,
    launch,
    localSubagentTap,
    logPath,
    passThrough,
    session,
    continueSession,
  };
}

/**
 * The `--server` rule, mirrored from opencode v2.4.6 (`inferServerURL`, `packages/cli/src/services/
 * service-urls.ts`): a bare host is accepted and its scheme is inferred — `http://` for loopback
 * (a local server rarely has TLS), `https://` for anything else. Guessing `http://` for a remote
 * host would send the service password in cleartext, which is why the guess goes the other way.
 * An explicit scheme is kept as typed, but only http(s) is accepted.
 *
 * The message is upstream's own sentence, so a user who typed it into `opencode` reads the same
 * answer here.
 */
export function inferServerUrl(value: string): string {
  const invalid = new Error('Expected an http(s) server URL or a host such as example.com');
  if (value.includes('://')) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(value);
    } catch {
      parsed = undefined;
    }
    if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) throw invalid;
    // ★ Kept as typed: upstream returns the value unchanged on this branch (the trailing-slash
    // normalisation belongs to `parseServerURL`, used by `--url`), and the TUI tolerates either.
    return value;
  }
  let parsed: URL;
  try {
    parsed = new URL(`http://${value}`);
  } catch {
    throw invalid;
  }
  return `${isLoopbackHost(parsed.hostname) ? 'http' : 'https'}://${value}`;
}

/**
 * The `--url` rule, mirrored from the same file (`parseServerURL`): a full http(s) URL only, with
 * no credentials, query or fragment, and trailing slashes removed. Used by `pair --url`, which puts
 * this address in front of a link a user will click — a fragment or query there would be silently
 * dropped by the browser, and credentials do not belong in a printed link.
 */
export function parseServerUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('Expected an HTTP(S) server URL without credentials, query parameters, or a fragment');
  }
  if (
    !['http:', 'https:'].includes(parsed.protocol) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error('Expected an HTTP(S) server URL without credentials, query parameters, or a fragment');
  }
  return parsed.href.replace(/\/+$/, '');
}

/**
 * Our help, in opencode's own shape — DESCRIPTION, USAGE, FLAGS, SUBCOMMANDS,
 * ENVIRONMENT, two-space indent, uppercase headings, no colour (measured: opencode's
 * `--help` emits no ANSI at all).
 *
 * What differs is the CONTENT, and only where the truth differs:
 *
 *   • one FLAGS section, not FLAGS + GLOBAL FLAGS. The split upstream separates "what this
 *     command takes" from "what every opencode command takes"; here every flag has the
 *     same reader, so ours come first and opencode's follow in the same list.
 *   • opencode's own preamble and SUBCOMMANDS are not quoted: the word `upgrade` there
 *     means "Upgrade OpenCode", and the rest are commands this tool refuses.
 *   • no paragraph explaining the forwarding rules — the sections say it.
 */
/**
 * Colour for the help, when — and only when — a person is looking at it.
 *
 * `opencode --help` prints coloured headings on a real terminal (its author measures it
 * so); our capture harness could not reproduce the hues, so these are our own choice
 * rather than a copy. What matters is that they colour the same PARTS and never a pipe:
 * `--help | grep` has to stay greppable, which is why the switch is TTY-only. `NO_COLOR`
 * and `TERM=dumb` are honoured, per their conventions.
 */
interface Paint {
  heading: (text: string) => string;
  flag: (text: string) => string;
}

const PAINT_PLAIN: Paint = { heading: (t) => t, flag: (t) => t };
const PAINT_TTY: Paint = {
  // Bold cyan headings, yellow names; legible on light and dark terminals alike.
  heading: (text) => `\u001b[1;36m${text}\u001b[0m`,
  flag: (text) => `\u001b[33m${text}\u001b[0m`,
};

function helpPaint(): Paint {
  if (process.env['NO_COLOR'] !== undefined) return PAINT_PLAIN;
  if (process.env['TERM'] === 'dumb') return PAINT_PLAIN;
  return process.stdout.isTTY ? PAINT_TTY : PAINT_PLAIN;
}

/**
 * One row: a name column and a description, indented two spaces like opencode's. Padding
 * is computed on the PLAIN name, so the columns line up whatever the escapes do.
 */
function helpRow(paint: Paint, name: string, description: string, width: number): string {
  return `  ${paint.flag(name.padEnd(width))}  ${description}`;
}

/** A whole section's rows, aligned on the longest name; a null name is a continuation. */
function helpRows(paint: Paint, rows: Array<[string | null, string]>): string[] {
  const width = Math.max(...rows.map(([name]) => (name ?? '').length));
  return rows.map(([name, description]) =>
    name === null ? `  ${' '.repeat(width)}  ${description}` : helpRow(paint, name, description, width),
  );
}

/** The ENVIRONMENT rows: a name and what it does. */
function environmentRows(): Array<[string, string]> {
  return [
    [ENV_BIN, 'The opencode v2 client binary (default: opencode on PATH)'],
    ['OPENCODE_ACP_CLIENT_TRACE', 'Log every HTTP request and ACP frame'],
    ['OPENCODE_ACP_CLIENT_EVENT_LOG=1', 'Log the session each emitted event names'],
    ['OPENCODE_ACP_CLIENT_PROMPT_TIMEOUT_MS', 'Give session/prompt a clock (default: none)'],
    ['OPENCODE_ACP_CLIENT_SESSION_MAP', 'Session-id map path'],
    ['OPENCODE_ACP_CLIENT_DUMP', "Write session/new's raw response here"],
  ];
}

export function printHelp(): void {
  // The forwarded half, quoted from the binary so a new opencode flag appears here without
  // a second copy to maintain. Every flag the bridge intercepts is removed first: whatever
  // survives is genuinely passed through.
  let forwarded: Array<[string, string]> = [];
  try {
    const binary = resolveOpenCodeBinary();
    // ★ Windows cannot exec a `.cmd`/`.bat` without a shell, and that is how npm installs
    // `opencode` there — `execFileSync` answered ENOENT, which the `catch` below turned into
    // an empty forwarded flag list, so `--help` silently lost its whole forwarded section
    // (measured on windows-latest and again on a real Windows 11 VM). `cmd /d /s /c` with
    // `windowsVerbatimArguments` keeps the quoting intact; `shell: true` would re-parse the
    // line and break a path containing spaces. `spawnSync` because `execFileSync`'s typings
    // do not carry that option.
    const run = process.platform === 'win32'
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', `""${binary.path}" --help"`], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsVerbatimArguments: true,
        })
      : spawnSync(binary.path, ['--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    if (run.error) throw run.error;
    // CRLF first: `.split('\n')` on a Windows answer leaves a `\r` on every line, and
    // `/^(FLAGS|GLOBAL FLAGS)$/m` then never matches.
    const raw = String(run.stdout ?? '').replace(/\r\n/g, '\n');
    const cut = raw.search(/^SUBCOMMANDS\s*$/m);
    const body = cut >= 0 ? raw.slice(0, cut) : raw;
    const firstHeading = body.search(/^(FLAGS|GLOBAL FLAGS)\s*$/m);
    // ★ Parsed into (flag, description) PAIRS, not kept as pre-indented text. opencode pads
    // its own two sections to different widths, so pasting them verbatim left the columns
    // ragged next to ours. As pairs they go through the same `helpRows` alignment we use,
    // and the result reads as one table.
    const lines = (firstHeading >= 0 ? body.slice(firstHeading) : body).split('\n');
    const rows: Array<[string, string]> = [];
    for (const line of lines) {
      if (/^(FLAGS|GLOBAL FLAGS)\s*$/.test(line)) continue;
      if (!/^\s+--/.test(line)) continue;
      // `  --flag <arg>      Description` — the flag column ends where three or more spaces
      // begin (opencode pads with at least two, the description never starts with space).
      // opencode spells the argument as a bare word (`--server string`, `--prompt string`)
      // or in angle brackets (`--completions <bash|…>`); either way the name is everything
      // up to the two-space gap that starts the description.
      const match = /^\s+(--\S+(?:\s+(?:string|<[^>]*>))?)\s{2,}(.+)$/.exec(line);
      const name = match?.[1];
      const description = match?.[2];
      if (!name || !description) continue;
      // A flag this tool takes over never reaches the TUI, so it does not belong in the list.
      // ★ `--auto` and `--prompt` are listed in OUR section now: they are ours as much as
      // opencode's — they change how this tool behaves — so repeating them below would say the
      // opposite of what the two sections mean.
      if (
        /^--(server|standalone|session|continue|help|version|wizard|completions|auto|prompt)\b/.test(name)
      ) {
        continue;
      }
      rows.push([name, description]);
    }
    forwarded = rows;
  } catch {
    forwarded = [['', `(opencode's flags are unavailable: no ${ENV_BIN ? `$${ENV_BIN}` : 'opencode'} on PATH)`]];
  }

  const paint = helpPaint();
  const H = (text: string): string => paint.heading(text);
  process.stdout.write(
    [
      H('DESCRIPTION'),
      '  The opencode v2 TUI, driving any ACP agent. The bridge replaces the opencode',
      '  server: the TUI talks to it, and it talks ACP to the agent given after `--`.',
      '',
      H('USAGE'),
      '  oc-acp-client [flags] [<directory>] -- <agent command> [args…]',
      '  oc-acp-client -s <session> | -c [flags]',
      // ★ No `ps`: it existed in v0.1–v0.3 and is refused by name now. Help must not advertise a
      //   command that answers with an error — the subcommand list below is the authority.
      '  oc-acp-client --completions <bash|zsh|fish|powershell|sh|pwsh>',
      '  oc-acp-client session | upgrade | --help | --version',
      '',
      H('FLAGS'),
      ...helpRows(paint, [
        ['--help, -h', 'Show this help'],
        ['-- <cmd> [args…]', 'The ACP agent to spawn. One client drives one agent; -s/-c read the agent from the session map instead'],
        ['--continue, -c', 'Continue the most recent session this tool advanced'],
        ['--session, -s <id>', "Continue this session; the `ses_…` id is translated to the agent's own"],
        // ★ Each line says what the flag is FOR, not just what it switches off:
        // `--no-tui` is how a script gets a ready line, and `--bridge-port` is how something
        // else gets a stable address. "implies --no-tui" alone made the first look like a way
        // to pin a port.
        //
        // ★ No client is named here on purpose. Attaching a client to this bridge DOES work at
        // the protocol level, but the TUI state roots (`XDG_STATE_HOME`, `OPENCODE_DB`, …) are
        // injected into the child we spawn, and no other client can be given them — so its
        // tabs are not isolated per agent while ours are. Until that is solved, pointing
        // users at it would be advertising a trap.
        ['--server <url>', 'Attach the TUI to a bridge that is already running (probes it first)'],
        ['--standalone', 'Run with a private bridge in this process, instead of the background service'],
        ['--bridge-local-tap', 'Passively tail local transcript.jsonl subagent logs (read-only)'],
        ['--auto', 'Auto-approve permissions that are not explicitly denied (handed to the TUI)'],
        ['--prompt <text>', 'Prefill the composer (handed to the TUI)'],
        ['--version, -v', "Show this package's version"],
        ['--completions <shell>', 'Print a static shell completion script (bash, zsh, fish, powershell, sh, pwsh)'],
      ]),
      '',
      "  The flags below are opencode's and reach the TUI unchanged.",
      ...helpRows(paint, forwarded),
      '',
      '',
      H('SUBCOMMANDS'),
      ...helpRows(paint, [
        // The two read DIFFERENT stores and answer different questions: `sessions` is the
        // history (finished conversations included), `ps` is the live process table. One
        // line each that says which, because "the processes this tool started" could be
        // read as "the sessions it started".
        ['session list', 'History: conversations this tool remembers, newest first'],
        ['session sync -- <agent>', 'Import titled remote sessions via ACP session/list (--dry-run, --match, --exclude, --limit, --directory, --json)'],
        ['serve', 'Be the bridge in the foreground (no TUI). Takes opencode\'s --port / --hostname / --cors'],
        ['service <a>', 'start | restart | stop | status the background server'],
        ['service get|set|unset', 'Get/set/unset its configuration (hostname, port, password, cors, env)'],
        ['pair', 'Print the service password and a tokenised link for each running agent'],
        ['upgrade, update', 'Move this package to a newer version'],
      ]),
      '',
      H('ENVIRONMENT'),
      ...helpRows(paint, environmentRows()),
      '',
      'The ready line (one JSON object on stdout) is what `serve` names its port with,',
      'and is printed whenever stdout is not a terminal.',
      '',
    ].join('\n'),
  );
}


/**
 * Is the agent command runnable?
 *
 * The agent is spawned lazily — on the first prompt — so without this check a
 * typo would be discovered only after the TUI had taken over the terminal, and
 * it would look like a dead composer rather than a bad command. Checking first
 * turns that into one readable line before anything starts.
 *
 * Deliberately does **not run** the command: an arbitrary ACP agent may not
 * support any probe flag, and one that ignores argv simply waits on stdin
 * (which is the trap that made `--dump-config` discovery unworkable).
 */
export function findExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): string | undefined {
  const executable = (path: string): boolean => {
    try {
      accessSync(path, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  // A path (relative or absolute) is checked as given, never searched for.
  // A *relative* one is resolved against the directory the agent will run in,
  // not against wherever we happened to be started — the agent is spawned with
  // the workspace directory as its cwd, so `tests/agent.mjs` means that file
  // inside the workspace.
  // ★ A path is "contains a separator", and on Windows that is `\`, not `/` — plus a
  // drive-absolute `C:\…` names its own location. Testing only for `/` treated
  // `C:\hostedtoolcache\windows\node\22\x64\node.exe` as a COMMAND NAME, so it was
  // looked up in PATH (where it is not) and the answer was `undefined` for a file that
  // plainly exists. Measured on windows-latest in CI. `path.isAbsolute` covers the
  // drive-letter form on both platforms it matters for.
  const looksLikePath = command.includes('/') || command.includes('\\') || isAbsolute(command);
  if (looksLikePath) {
    const target = isAbsolute(command) ? command : resolve(cwd, command);
    return executable(target) ? target : undefined;
  }

  // ★ On Windows a command is a FILE NAME WITH AN EXTENSION. This loop asked for the bare
  // `node`, which does not exist — the machine has `node.exe` — so every extensionless command
  // was reported as "agent command not found" while sitting on PATH. Measured on the Windows VM:
  // `oc-acp-client -- node tests/fake-acp-agent.mjs` refused to start with `node` on PATH.
  //
  // `PATHEXT` is Windows' own list, in its own order, and the shell searches it the same way;
  // an explicit extension (`agent.exe`, `run.cmd`) is tried as given and never re-appended.
  const extensions =
    process.platform === 'win32'
      ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter((ext) => ext.length > 0)]
      : [''];
  const hasExtension = command.includes('.');
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    for (const extension of extensions) {
      if (extension !== '' && hasExtension) continue;
      const candidate = join(dir, command + extension);
      if (executable(candidate)) return candidate;
    }
  }
  return undefined;
}

/**
 * Decide what to do about the client, then optionally start it.
 *
 * Returns the child to wait on, or undefined when we should just serve.
 * Exits the process when the answer is "you need a v2 client and we cannot get
 * one" — never silently, and never by installing anything unattended.
 */
async function handleClient(
  args: ParsedArgs,
  url: string,
  resolvedSession: string | undefined,
  epilogueTarget: () => string | undefined,
  log: (line: string) => void,
  onFatal: (message: string) => void,
  bridgePid: number = process.pid,
): Promise<ReturnType<typeof spawn> | undefined> {
  const binary = resolveOpenCodeBinary();
  let version = await readOpenCodeVersion(binary);
  log(`[bridge] ${describeVersion(binary, version)}`);

  if (version?.supported) {
    if (!args.launch) return undefined;
    return launchClient(args, binary, url, resolvedSession, epilogueTarget, log, onFatal, bridgePid);
  }

  // At this point the client is missing or too old.
  const reason = version ? `found v${version.major}, need v${MIN_MAJOR_VERSION}+` : 'not found';
  // A readable way out. The URL must be the **v2** installer: the unversioned
  // one serves v1, which this gate would reject again a minute later.
  const install = version
    ? `upgrade it: ${upgradeHint(binary)} — or install opencode v2: ${installHint()}`
    : `install opencode v2: ${installHint()}`;

  if (!args.launch) {
    // Server-only: no TUI is launched here, so this is advice, not a failure.
    log(`[bridge] warning: opencode v2 ${reason} (${binary.path}); continuing as a server`);
    log(`[bridge] ${install}`);
    return undefined;
  }

  log(`[bridge] opencode v2 ${reason} (${binary.path})`);
  log(`[bridge] ${install}`);
  // No TUI exists yet (it is started at the end of this function), so the
  // terminal is free — and a missing client is exactly the case where the user
  // needs to read this line, not go hunting for the log file.
  process.stderr.write(`[bridge] ${install}\n`);

  // Nothing to upgrade when there is no binary at all.
  if (!version) process.exit(1);

  if (!process.stdin.isTTY) {
    // Never install unattended: there may be no human, and no consent.
    log('[bridge] refusing to install unattended (stdin is not a terminal)');
    process.exit(1);
  }

  const agreed = await confirm(
    `Upgrade the opencode v2 client now? (${upgradeHint(binary)}) [y/N] `,
  );
  if (!agreed) {
    log(`[bridge] aborted; run: ${upgradeHint(binary)}`);
    process.exit(1);
  }

  const code = await runToCompletion(binary.path, ['upgrade'], log);
  if (code !== 0) {
    log(`[bridge] upgrade exited with ${code}`);
    process.exit(1);
  }

  version = await readOpenCodeVersion(binary);
  log(`[bridge] after upgrade: ${describeVersion(binary, version)}`);
  if (!version?.supported) {
    log('[bridge] still not v' + MIN_MAJOR_VERSION + '+ after upgrading; giving up');
    process.exit(1);
  }
  return launchClient(args, binary, url, resolvedSession, epilogueTarget, log, onFatal, bridgePid);
}

/**
 * Arguments for the launched client.
 *
 * Pure and exported so the `--session` can be asserted: leaving it out looks
 * fine — the TUI still renders — but the composer then sits on
 * `session/undefined` and Enter does nothing at all.
 */
export function clientArgs(args: ParsedArgs, url: string, session?: string): string[] {
  // `--server` connects to the bridge; `--standalone` would instead ask the
  // client to run its own private server, so the two must not be combined.
  //
  // `--session`/`--continue` reach the TUI through passThrough when the user
  // passed them — opencode's own flags, opencode's own meaning. The explicit
  // `session` argument is the bridge-side resume (same spelling, resolved by
  // the caller) and wins over a stray forwarded one.
  // ★ Say it out loud. These two are NOT forwarded (the bridge is the server, and a private
  // one would compete with it), and dropping them in silence is how `--server <url>` used to
  // become the workspace directory instead of an error.
  const forwarded = args.passThrough.filter((a) => a !== '--server' && a !== '--standalone');
  const argv = ['--server', url, ...(session ? ['--session', session] : []), ...forwarded];
  // The TUI needs a directory to key its workspace state on. The user may have
  // named one themselves — a bare positional, or opencode's own --directory/-C,
  // both of which arrived via passThrough — and then the TUI takes it; the
  // bridge's own copy (which is what `--` uses as its default when nothing was
  // named) is appended only when the forwarded argv names no directory at all.
  const namesDirectory =
    forwarded.some((a, i) => a === '--directory' || a === '-C' || a?.startsWith('--directory=') || a === '--')
      ? true
      : forwarded.some((a) => a !== undefined && !a.startsWith('-'));
  if (!namesDirectory) argv.push(args.directory);
  return argv;
}


function launchClient(
  args: ParsedArgs,
  binary: OpenCodeBinary,
  url: string,
  resolvedSession: string | undefined,
  epilogueTarget: () => string | undefined,
  log: (line: string) => void,
  onFatal: (message: string) => void,
  bridgePid: number = process.pid,
): ReturnType<typeof spawn> {
  // ★ The TUI gets the id the USER TYPED (`ses_…`), never the translated agent
  // id: the epilogue prints the TUI's session id, and handing it the UUID meant
  // the `Continue` line showed the agent's internal id — which the user should
  // not see, and which --session would refuse on the next run (it is not in the
  // map's keys). The bridge adopted the session from the map either way.
  const argv = clientArgs(args, url, args.session);
  log(`[bridge] launching: ${binary.path} ${argv.join(' ')}`);
  // ★ stdin stays a SOCKET inherited from us (a TTY): a `pipe` here strips the
  // TTY-ness the TUI probes for size and mouse support, and it rendered a small
  // window glued to the top-left corner of the terminal. The epilogue rewrite
  // therefore does NOT tap the live stream — it reads the TUI's *scrollback*
  // after exit (the frame is history by then) and rewrites only the final
  // `Continue` line, so the interactive path is untouched end to end.
  // ★ Session isolation from a native opencode install. The v2 TUI persists its tab
  // layout (and its own session db) under the XDG state/data roots; sharing them with
  // the native install meant a native TUI showed OUR tabs — and clicking one failed,
  // because those sessions live behind this bridge, not in opencode's own daemon or
  // db. Measured: ~/.local/state/opencode/latest/tui/tabs.json held both worlds.
  // Giving our TUI its own XDG roots keeps both worlds apart: our tabs stay ours,
  // the native install's tabs stay its own.
  const tuiEnv = prepareTuiEnv(args, binary.path, url, { pid: bridgePid });
  // ★ The same launch rule the agent gets, because `OPENCODE_BIN` may name a SCRIPT — a fake TUI
  // in a test, a wrapper in someone's checkout. Spawning that path directly dies with
  // `spawn EFTYPE` on Windows, where a script is not an executable; the entry e2e caught it and
  // the TUI's exit code never reached the bridge.
  const launch = launchSpec(binary.path, argv);
  const child = spawn(launch.file, launch.args, {
    stdio: 'inherit',
    ...(launch.verbatim ? { windowsVerbatimArguments: true } : {}),
    ...(tuiEnv ? { env: tuiEnv } : {}),
  });
  // Attached here rather than at the call site: `spawn` reports a failure on a
  // later tick, and a caller that attached afterwards could miss it and sit
  // serving a TUI that never appeared.
  child.on('error', (err) => onFatal(`failed to launch the opencode v2 TUI: ${err.message}`));
  // The epilogue rewrite is NOT attached here: it must run after the child's
  // stdio has closed ('close', not 'exit'), and the caller owns that event.
  return child;
}

/**
 * The environment our TUI runs under, so a native `opencode` install and this
 * product never share state — and the TUI cannot disturb the native install.
 *
 * The seams, each measured against the shipped binary (`opencode debug paths`,
 * v2.0.31) rather than assumed:
 *   XDG_STATE_HOME          → `…/tui/tabs.json` (TAB LAYOUT) and locks. Shared, a
 *                             native TUI listed our tabs and could not open them
 *                             (their sessions exist only behind the bridge).
 *   XDG_DATA_HOME           → `opencode.db`, log, snapshot, shell, repos. Shared,
 *                             the two worlds' session dbs interleave.
 *   XDG_CONFIG_HOME         → deliberately NOT redirected: TUI config (tui.json,
 *                             plugins, themes) is shared with the user's install.
 *   OPENCODE_DB             → the db file outright: a second belt even if an
 *                             XDG root is ignored.  (Measured: honoured.)
 *   OPENCODE_DISABLE_AUTOUPDATE → our TUI must not upgrade itself mid-run; a
 *                             silent version bump is what produced the "Server at
 *                             … has version X; this client is Y" warnings.
 *   OPENCODE_DISABLE_FILEWATCHER → two TUIs watching one worktree duplicate file
 *                             events; ours need not watch at all.
 *   OPENCODE_CONFIG_DIR     → ONLY when OPENCODE_ACP_CLIENT_ISOLATED_CONFIG=1: a
 *                             private config root. Off by default on purpose —
 *                             it would also hide the user's own providers/plugins
 *                             from OUR TUI, which is not what "isolation" should
 *                             cost. Measured nuance: `OPENCODE_CONFIG_DIR` adds a
 *                             config root but does not stop the user-level one
 *                             from loading, so this is a containment, not a wall.
 * ★ The root is named after the agent command (see `agentStateSlug`): two agents
 * never share a tabs.json, so a dsh launch cannot restore an opencode tab (reported
 * 2026-10-19 — the mixed tabs also mixed model catalogs). One client = one agent;
 * another agent is another launch, with its own tab set.
 *
 * `OPENCODE_ACP_CLIENT_SHARED_STATE=1` restores the old shared behaviour for anyone
 * who wants one opencode world.
 *
 * Not used for root isolation, each checked: `OPENCODE_TUI_CHANNEL` (build constant
 * by default; `writeTuiServiceRegistration` still honors it for the `service*.json`
 * filename), `OPENCODE_TEST_HOME` (moves only `home`, not data or state),
 * `OPENCODE_CONFIG`/`OPENCODE_CONFIG_CONTENT` (append/override, not a root).
 */
export function agentStateSlug(command: string, args: readonly string[] = []): string {
  const hash = createHash('sha256').update(JSON.stringify([command, ...args])).digest('hex').slice(0, 8);
  // `node /path/agent.mjs …` should read as the script, not as a path: the root
  // directory is user-visible and a full path would be truncated to noise.
  const runner = basename(command);
  const script =
    ['node', 'bun', 'deno', 'python', 'python3', 'npx'].includes(runner) && args[0]
      ? basename(args[0]).replace(/\.[^.]+$/, '')
      : undefined;
  const words = `${script ?? runner}-${(script ? args.slice(1) : args).join('-')}`
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return `${words || 'agent'}-${hash}`;
}

/**
 * Build the child TUI environment and register the bridge URL and pid under the
 * agent-isolated state root so opencode v2.6.0+ (`ServiceConfig.storageKey`)
 * treats this bridge as the registered service and keeps using `tabs.json`
 * across port changes and `--standalone` runs.
 *
 * When `--server` is explicit, any stale registration file in the isolated
 * state root is removed so opencode preserves its native per-server scoping.
 */
export function prepareTuiEnv(
  args: Pick<ParsedArgs, 'agentCommand' | 'agentArgs' | 'serverUrl'>,
  binaryPath: string,
  url: string,
  options: { env?: NodeJS.ProcessEnv; pid?: number } = {},
): NodeJS.ProcessEnv | undefined {
  const env = options.env ?? process.env;
  const isolated = isolatedTuiRoots(
    {
      command: args.agentCommand ?? binaryPath,
      args: args.agentArgs,
    },
    env,
  );
  if (!isolated) return undefined;
  if (isolated['XDG_STATE_HOME']) {
    if (args.serverUrl === undefined && args.agentCommand !== undefined) {
      writeTuiServiceRegistration(isolated['XDG_STATE_HOME'], url, {
        env,
        ...(options.pid !== undefined ? { pid: options.pid } : {}),
      });
    } else if (args.serverUrl !== undefined) {
      clearTuiServiceRegistration(isolated['XDG_STATE_HOME'], env);
    }
  }
  return { ...env, ...isolated };
}

function tuiServiceRegistrationFile(
  stateHome: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  // When OPENCODE_TUI_CHANNEL is unset we default to `service.json`, matching
  // standard latest/dev/beta/next builds; custom-channel builds (e.g. `local`)
  // require OPENCODE_TUI_CHANNEL to be set in the environment.
  const channel = env['OPENCODE_TUI_CHANNEL'];
  const filename =
    channel === undefined || channel === 'latest' || channel === 'dev' || channel === 'beta' || channel === 'next'
      ? 'service.json'
      : `service-${channel.replace(/[^a-zA-Z0-9._-]/g, '-')}.json`;
  return join(stateHome, 'opencode', filename);
}

export function writeTuiServiceRegistration(
  stateHome: string,
  url: string,
  options: { env?: NodeJS.ProcessEnv; pid?: number } = {},
): string {
  const env = options.env ?? process.env;
  const pid =
    options.pid !== undefined && Number.isInteger(options.pid) && options.pid > 0
      ? options.pid
      : process.pid;
  const file = tuiServiceRegistrationFile(stateHome, env);
  const dir = dirname(file);
  let normalizedUrl: string;
  try {
    const parsed = new URL(url);
    normalizedUrl = parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    normalizedUrl = url.replace(/\/+$/, '');
  }
  mkdirSync(dir, { recursive: true });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify({ url: normalizedUrl, pid })}\n`, { mode: 0o600 });
    renameSync(temp, file);
  } catch (err) {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* best-effort temp cleanup */
    }
    throw err;
  }
  return file;
}

export function clearTuiServiceRegistration(
  stateHome: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = tuiServiceRegistrationFile(stateHome, env);
  try {
    rmSync(file, { force: true });
  } catch {
    /* best-effort cleanup */
  }
}

/**
 * Resolve the actual bridge/service pid to record in the isolated opencode
 * `service.json`. Prefers an explicit pid handed over by the service, falls
 * back to querying `${attachedUrl}/api/info` when attached without a pid, and
 * uses `process.pid` when this process owns the bridge directly.
 */
export async function resolveBridgePid(
  attachedUrl: string | undefined,
  attachPid: number | undefined,
): Promise<number> {
  if (attachPid !== undefined && Number.isInteger(attachPid) && attachPid > 0) {
    return attachPid;
  }
  if (attachedUrl) {
    try {
      const info = (await (
        await fetch(`${attachedUrl.replace(/\/+$/, '')}/api/info`, {
          signal: AbortSignal.timeout(2000),
        })
      ).json()) as { pid?: unknown };
      if (typeof info.pid === 'number' && Number.isInteger(info.pid) && info.pid > 0) {
        return info.pid;
      }
    } catch {
      /* bridge unreachable or /api/info omitted pid; fall back to local pid */
    }
  }
  return process.pid;
}

export function isolatedTuiRoots(
  binding?: {
    command: string;
    args?: readonly string[];
  },
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  if (env['OPENCODE_ACP_CLIENT_SHARED_STATE'] === '1') return undefined;
  // ★ One client = one agent: the TUI's tab layout (tabs.json), db and locks live
  // under a root named after the agent command. Sharing one root let a dsh launch
  // restore an opencode tab, and the model picker then answered with the wrong
  // agent's catalog (reported 2026-10-19). Separate roots make that impossible:
  // each agent's TUI only ever sees the tabs it created.
  // ★ The state DIRECTORY can be relocated (`OPENCODE_ACP_CLIENT_STATE`, which every test and gate
  // uses), so the per-agent roots must follow it: they were hardcoded to `~`, so a gate that
  // redirected the state dir still wrote each TUI's tabs into the owner's home (measured: the
  // v2.4.4 gate wrote a tab for its fake agent into `~/.opencode-acp-client/opencode/`).
  const base = join(serviceDir(env), 'opencode');
  const root = binding ? join(base, agentStateSlug(binding.command, binding.args)) : base;
  const isolated: Record<string, string> = {
    XDG_STATE_HOME: join(root, 'state'),
    XDG_DATA_HOME: join(root, 'data'),
    // ★ Config is SHARED with the user's install (the same tui.json, plugins and
    // themes a native opencode uses): redirecting XDG_CONFIG_HOME made every
    // per-agent root carry its own copy, so changing one setting meant editing N
    // files. State/data stay per agent; the optional isolated config root below
    // is the only containment. No symlinks: not redirecting is the one-source-of-
    // truth version of "link them all to ~/.config/opencode/tui.json".
    OPENCODE_DB: join(root, 'data', 'opencode.db'),
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_FILEWATCHER: '1',
  };
  if (env['OPENCODE_ACP_CLIENT_ISOLATED_CONFIG'] === '1') {
    isolated['OPENCODE_CONFIG_DIR'] = join(root, 'config-root');
  }
  return isolated;
}

/**
 * The command the user ran, rebuilt for the TUI's exit epilogue.
 *
 * The owner's rule: the `Continue` line must read like the invocation that
 * started THIS process — `oc-acp-client …` when installed as the bin,
 * `node dist/index.js …` when run from a checkout (the actual entry file, not
 * some invented wrapper). process.argv carries resolved paths; the shapes are:
 *   - bin:    argv[1] = <prefix>/bin/oc-acp-client  → basename
 *   - node:   argv[1] = <...>/dist/index.js               → `node <path>`
 *             (relative to cwd when the entry sits under it — how a checkout
 *              is normally launched — absolute otherwise)
 * The remaining words are the user's own argv, verbatim.
 */
export function invocationCommand(): string {
  const entry = process.argv[1] ?? 'oc-acp-client';
  if (/\.m?js$/.test(entry)) {
    const cwd = process.cwd();
    const rel = entry.startsWith(cwd + '/') ? entry.slice(cwd.length + 1) : entry;
    return `node ${rel}`;
  }
  return basename(entry);
}

/**
 * The user's typed command with the resume id in place: an existing
 * `--session <id>` / `-s <id>` value is REPLACED (never appended — appending
 * produced `… --session ses_x … --session ses_y`, the owner's report), and a
 * `-c`/`--continue` becomes `--session <id>` too, because "continue" would
 * reopen whatever is newest at copy-time, not necessarily THIS conversation.
 * The id is the VISIBLE one (`ses_…`): the bridge translates it on the next
 * run. The TUI's own epilogue id cannot be used — on a resumed session it is
 * the AGENT's id (the bridge hands the TUI the translated UUID), which the
 * user should not have to see or copy.
 */
export function resumeCommand(sessionId: string): string {
  // Bridge plumbing flags are dropped from the rebuilt line: they are
  // environment details (a --bridge-log carries an absolute temp path that
  // alone can push the line past the terminal's width), and a hand-typed
  // resume never includes them.
  const BRIDGE_VALUE_FLAGS = new Set([
    '--bridge-port',
    '--bridge-host',
    '--bridge-log',
  ]);
  const BRIDGE_BOOL_FLAGS = new Set([
    '--bridge-local-tap',
    '--no-tui',
  ]);
  const typed = process.argv.slice(2).filter(
    (word, i, all) =>
      !BRIDGE_VALUE_FLAGS.has(word) &&
      !BRIDGE_BOOL_FLAGS.has(word) &&
      !(i > 0 && BRIDGE_VALUE_FLAGS.has(all[i - 1] ?? '')) &&
      !/^--bridge-(port|host|log)=/.test(word),
  );
  // One client = one agent: the resume line does NOT carry `-- <agent>` — `-s`
  // infers the agent from the session map. Drop the separator and everything after
  // it; the remaining words are our own flags and opencode pass-throughs.
  const dash = typed.indexOf('--');
  const words = [invocationCommand(), ...(dash === -1 ? typed : typed.slice(0, dash))];
  const out: string[] = [];
  let resumed = false;
  // `-s`, not `--session`: the owner's ask — the Continue line reads like a
  // hand-typed command, and the short spelling is what one actually types.
  const RESUME_FLAG = '-s';
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === '--session' || word === '-s') {
      out.push(RESUME_FLAG, sessionId);
      resumed = true;
      i += 1; // drop the old id
      continue;
    }
    const eq = /^--session=(.*)$/.exec(word);
    if (eq) {
      out.push(RESUME_FLAG, sessionId);
      resumed = true;
      continue;
    }
    if (word === '-c' || word === '--continue') {
      out.push(RESUME_FLAG, sessionId);
      resumed = true;
      continue;
    }
    if (word === '--' && !resumed) {
      // No resume flag in the invocation (the common case: the user started a
      // fresh conversation). Insert one before the agent separator so the
      // copied line reopens THIS session instead of a blank new one.
      out.push(RESUME_FLAG, sessionId, '--');
      resumed = true;
      continue;
    }
    out.push(word);
  }
  // No `--` at all (a native-style argv) — append at the end.
  if (!resumed) out.push(RESUME_FLAG, sessionId);
  return out.join(' ');
}

/**
 * The exit wordmark that replaces opencode's own.
 *
 * The TUI prints its epilogue as `wordmark(4 rows) + blank + Session + Continue
 * + blank`, so the four rows above the trailing blank are its logo. We are not
 * allowed to change opencode's binary, but we CAN overwrite those rows on the
 * way out — the same technique the `Continue` rewrite already uses, just eight
 * rows up instead of two. The result is that the screen the user comes back to
 * names THIS product.
 *
 * Width budget: 8 + 10 glyphs at 3 columns each joined by one space is 73
 * columns with the two-space indent; anything narrower gets a single styled
 * line (the four logo rows are cleared either way).
 */
/**
 * The exit wordmark: the TUI's own "opencode" rows, VERBATIM, plus our product
 * name in the same alphabet.
 *
 * Copying the glyph grammar but redrawing the letters was not enough — the owner
 * could not recognize `opencode` any more ("at least keep those letters
 * unchanged", with screenshots). So the first half is the TUI's own `logo.left`
 * and `logo.right` strings and its own `wordmark()` painter, byte for byte; the
 * second half spells `acp client` with the same 4-column alphabet (interior `_`
 * cells for the shadow, `^`/`~` accents), in the bright half's palette.
 */
const NATIVE_OPEN = [
  '                   ',
  '█▀▀█ █▀▀█ █▀▀█ █▀▀▄',
  '█__█ █__█ █^^^ █__█',
  '▀▀▀▀ █▀▀▀ ▀▀▀▀ ▀~~▀',
];
const NATIVE_CODE = [
  '             ▄     ',
  '█▀▀▀ █▀▀█ █▀▀█ █▀▀█',
  '█___ █__█ █__█ █^^^',
  '▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀',
];
/** The letters the native logo does not have, in the same 4-column grammar. */
const EXTRA_GLYPHS: Record<string, string[]> = {
  // ★ The rule every letter here obeys, read off the originals (o/p/e/n/c/d):
  //
  //   row 0  the ascender/gap row — only a letter that reaches above the x-height uses it, and
  //          only with `▄` (as `d` does: `   ▄`)
  //   row 1  a FULL `█` on the letter's first column, every x-height letter starts here
  //   row 2  the bowl / middle
  //   row 3  the baseline (`▀▀▀▀`), or a descender (`█▀▀▀`, as `p` does)
  //
  // Anything drawn outside that grid sits half a cell low and a column off, which is exactly how
  // `a` looked before this table was rewritten.
  //
  // `p` is opencode's own p: the descender is a full cell down the left, `█▀▀▀`.
  p: ['    ', '█▀▀█', '█__█', '█▀▀▀'],
  // `c`, `e`, `n`, `a` in the same grammar the originals use.
  c: ['    ', '█▀▀▀', '█___', '▀▀▀▀'],
  e: ['    ', '█▀▀█', '█^^^', '▀▀▀▀'],
  n: ['    ', '█▀▀▄', '█__█', '▀~~▀'],
  // The owner's own specification for these three, given as row-by-row text.
  a: ['    ', '▀▀▀█', '█__█', '▀▀▀▀'],
  // `l`: ascender on the gap row (as `d` has it), stem down the same column, SHORT foot — the
  // foot must not reach the full width or the letter looks like an L with a shelf.
  // Three columns: the foot reaches one past the stem, and the spare column goes back to the
  // letters either side (the pair of gaps around the `i` was what made `client` read as two words).
  l: ['▄ ', '█ ', '█ ', '▀▀'],
  // `i`: two half-cells stacked as the dot, then a full cell and its base — all in ONE column, so
  // the dot reads as tall enough to be a dot and nothing drifts sideways.
  // ★ The i is one column of ink, so its cell is ONE column wide. Every cell is padded to the same
  // width by `glyphRow`, so anything wider is a hole on both sides of the letter — two columns
  // still left the pair of gaps the eye reads as a broken word.
  i: ['▄', '▄', '█', '▀'],
  // `t`: the crossbar `▀█▀` sits on row 1 and the ascender (row 0) and stem (row 2) both take its
  // MIDDLE column; the foot starts under the stem and reaches one column further right.
  t: [' ▄  ', '▀█▀ ', ' █  ', ' ▀▀ '],
  ' ': ['    ', '    ', '    ', '    '],
};
const WORDMARK_ACP = 'acp';
const WORDMARK_CLIENT = 'client';
const WORDMARK_FG = '\x1b[90m';
const WORDMARK_BRIGHT = '\x1b[39m';
const WORDMARK_SHADOW = '\x1b[38;5;235m';
const WORDMARK_BG = '\x1b[48;5;235m';
const WORDMARK_SHADOW_BRIGHT = '\x1b[38;5;238m';
const WORDMARK_BG_BRIGHT = '\x1b[48;5;238m';
const WORDMARK_RESET = '\x1b[0m';

/** The TUI's own `wordmark()` painter, character for character. */
function drawGlyph(line: string, fg: string, shadow: string, bg: string): string {
  return [...line]
    .map((char) => {
      if (char === '_') return `${bg} ${WORDMARK_RESET}`;
      if (char === '^') return `${fg}${bg}▀${WORDMARK_RESET}`;
      if (char === '~') return `${shadow}▀${WORDMARK_RESET}`;
      if (char === ' ') return ' ';
      return `${fg}${char}${WORDMARK_RESET}`;
    })
    .join('');
}

/**
 * One row of a word, one cell per character plus the separator between them.
 *
 * `tight` names the characters that get NO separator on their left — the `i` is a single column
 * of ink, so the space the others need on both sides reads as two holes around it. Listing the
 * letter here is how the owner asked for it ("move the i two columns left"): nothing can move left
 * of column 0, so the only way is to take the gap away.
 */
function glyphRow(text: string, row: number): string {
  return [...text].map((char) => EXTRA_GLYPHS[char]?.[row] ?? '    ').join(' ');
}

/**
 * Four rows: the native wordmark, a space, then `acp client`. 91 columns with
 * the indent; a narrower terminal gets one plain line instead (the rows would
 * wrap and the cursor arithmetic would land somewhere else).
 */
export function epilogueWordmark(columns: number): string[] {
  // `open` (19) + a space + `code` (19) + gap + `acp` (14) + gap + `client` (29),
  // plus the two-space indent. The two gaps are the SAME width — a one-space gap
  // after the bright `code` read as no gap at all, while the 4-column space glyph
  // the first version used made `acp  client` look like two words apart.
  const gap = '  ';
  const width =
    2 +
    (NATIVE_OPEN[1]!.length * 2 + 1) +
    gap.length +
    (WORDMARK_ACP.length * 5 - 1) +
    gap.length +
    (WORDMARK_CLIENT.length * 5 - 1);
  if (columns < width + 1) {
    return [`  ${WORDMARK_BRIGHT}opencode acp client${WORDMARK_RESET}`];
  }
  return [0, 1, 2, 3].map(
    (row) =>
      `  ${drawGlyph(NATIVE_OPEN[row]!, WORDMARK_FG, WORDMARK_SHADOW, WORDMARK_BG)} ` +
      `${drawGlyph(NATIVE_CODE[row]!, WORDMARK_BRIGHT, WORDMARK_SHADOW_BRIGHT, WORDMARK_BG_BRIGHT)}` +
      gap +
      // `acp` in the dark half's palette (the owner's ask: same as `open`), and
      // `client` in the bright one, keeping the native dark/bright rhythm.
      `${drawGlyph(glyphRow(WORDMARK_ACP, row), WORDMARK_FG, WORDMARK_SHADOW, WORDMARK_BG)}` +
      gap +
      `${drawGlyph(glyphRow(WORDMARK_CLIENT, row), WORDMARK_BRIGHT, WORDMARK_SHADOW_BRIGHT, WORDMARK_BG_BRIGHT)}`,
  );
}

function formatAge(startedAt: number): string {
  const seconds = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

/** This package's version, for the daemon registry (best effort). */
function productVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: string;
    };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Every bridge this tool recorded, newest first — the data `service status` reads.
 *
 * (The `ps` command that used to print it was removed with the resident-bridge work; the reader
 * stayed because `service status` and `pair` both use it.)
 *
 * Stale entries (a pid that no longer exists) are exactly the cleanup signal:
 * a bridge that exits cleanly removes its own record, so a leftover means
 * something killed it without running the shutdown path — and its agent may
 * still be alive holding a backend's session lock. `--prune` forgets those
 * records; `--kill` is the explicit, never-automatic way to stop live ones.
 */
/**
 * `sessions` — every remembered conversation, newest first.
 *
 * Reads the same map the bridge writes, so it works with no bridge and no agent running.
 * `--limit`/`--offset` page it (`--next` is sugar for "offset by one page"); `--all`
 * prints everything and `--json` gives the rows unformatted.
 */
function runSessionsCommand(args: ParsedArgs): void {
  if (args.sessionsUnknown.length > 0) {
    // ★ Not a warning and not a silent default. `--director` (one letter short) used to be
    // swallowed and the command printed every session, which reads exactly like "the
    // filter does not work" — the failure hides the flag AND the feature.
    process.stderr.write(
      `  unknown option${args.sessionsUnknown.length > 1 ? 's' : ''} for \`sessions\`: ` +
        `${args.sessionsUnknown.join(' ')}\n` +
        '  known: --limit N, --offset N, --all, --directory S, --agent A, --width N, --json\n',
    );
    process.exitCode = 2;
    return;
  }
  const map = new SessionMap(() => {});
  const filter: SessionListOptions = {
    ...(args.sessionsDirectory ? { directory: args.sessionsDirectory } : {}),
    // ★ `sessions -- <agent>` is the one spelling every command uses now. The agent is compared
    // exactly against what the session map recorded for the session that created it.
    ...(args.agentCommand ? { agent: [args.agentCommand, ...(args.agentArgs ?? [])].join(' ') } : {}),
  };
  const total = countSessions(map, filter);
  const limit = args.sessionsLimit === 0 ? Math.max(total, 1) : args.sessionsLimit;
  const offset = args.sessionsOffset >= 0 ? args.sessionsOffset : 0;
  const rows = listSessions(map, { ...filter, limit, offset });

  if (args.sessionsJson) {
    process.stdout.write(`${JSON.stringify({ total, offset, limit, sessions: rows }, null, 2)}\n`);
    return;
  }
  if (total === 0) {
    process.stdout.write('  no sessions remembered yet.\n');
    return;
  }
  if (rows.length === 0) {
    process.stdout.write(`  nothing at offset ${offset} (${total} remembered)\n`);
    return;
  }
  // `stdout.columns` is undefined whenever the output is piped, which is exactly when a
  // wide table is most useful; `--width` covers that.
  const width = args.sessionsWidth ?? process.stdout.columns ?? 100;
  process.stdout.write(`${renderSessions(rows, { width })}\n\n`);
  const shown = `${offset + 1}-${offset + rows.length} of ${total}`;
  if (offset + rows.length < total) {
    process.stdout.write(`  ${shown}  —  next page: --offset ${offset + rows.length}\n`);
  } else {
    process.stdout.write(`  ${shown}\n`);
  }
}

/**
 * `session sync -- <agent>` — explicitly import titled remote sessions from ACP `session/list`.
 *
 * Kept out of `GET /api/session` on purpose: some agents return internal/private sessions
 * (e.g. system-prompted sub-runs), so batch import is an explicit command with preview and
 * regex filters rather than silent startup adoption.
 */
async function runSessionSyncCommand(args: ParsedArgs): Promise<void> {
  if (args.sessionsUnknown.length > 0) {
    process.stderr.write(
      `  unknown option${args.sessionsUnknown.length > 1 ? 's' : ''} for \`session sync\`: ` +
        `${args.sessionsUnknown.join(' ')}\n` +
        '  known: --dry-run, --match RE, --exclude RE, --limit N, --directory DIR, --json\n',
    );
    process.exitCode = 2;
    return;
  }
  if (!args.agentCommand) {
    process.stderr.write(
      '  `session sync` needs an agent after `--` (e.g. `oc-acp-client session sync -- <agent>`).\n',
    );
    process.exitCode = 2;
    return;
  }
  const compileRegex = (flag: string, pattern: string | undefined): RegExp | undefined | null => {
    if (pattern === undefined) return undefined;
    try {
      return new RegExp(pattern, 'i');
    } catch (error) {
      process.stderr.write(`  invalid ${flag} regex: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 2;
      return null;
    }
  };
  const match = compileRegex('--match', args.sessionSyncMatch);
  if (match === null) return;
  const exclude = compileRegex('--exclude', args.sessionSyncExclude);
  if (exclude === null) return;
  if (
    args.sessionSyncLimit !== undefined &&
    (!Number.isInteger(args.sessionSyncLimit) || args.sessionSyncLimit <= 0)
  ) {
    process.stderr.write('  --limit must be a positive integer\n');
    process.exitCode = 2;
    return;
  }

  if (args.sessionsDirectory !== undefined && args.sessionsDirectory.trim() === '') {
    process.stderr.write('  --directory must be a non-empty path\n');
    process.exitCode = 2;
    return;
  }
  const expandHome = (value: string): string => {
    if (value === '~') return homedir();
    if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2));
    return value;
  };
  const directory = args.sessionsDirectory !== undefined ? resolve(expandHome(args.sessionsDirectory)) : process.cwd();
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    process.stderr.write(`  --directory is not an existing directory: ${directory}\n`);
    process.exitCode = 2;
    return;
  }
  const agent = { command: args.agentCommand, args: args.agentArgs };
  const client = new AcpClient({
    command: agent.command,
    args: agent.args,
    cwd: directory,
    onLog: (line) => {
      if (process.env['OPENCODE_ACP_CLIENT_TRACE'] === '1') process.stderr.write(`${line}\n`);
    },
  });
  try {
    await client.initialize();
    if (!client.capabilities.listSessions) {
      process.stderr.write(
        `  agent \`${agentBindingLabel(agent)}\` does not advertise sessionCapabilities.list; nothing to sync.\n`,
      );
      process.exitCode = 1;
      return;
    }
    const remote = await client.listSessions(directory);
    const map = new SessionMap((line) => process.stderr.write(`${line}\n`));
    const result = syncSessions({
      map,
      agent,
      directory,
      sessions: remote,
      dryRun: args.sessionSyncDryRun,
      ...(match ? { match } : {}),
      ...(exclude ? { exclude } : {}),
      ...(args.sessionSyncLimit !== undefined ? { limit: args.sessionSyncLimit } : {}),
    });
    if (!args.sessionSyncDryRun && (result.imported > 0 || result.updated > 0)) {
      map.flush();
      const persisted = new Set(new SessionMap(() => {}).entries().map(([id]) => id));
      const evicted = result.entries.filter((item) => item.status === 'imported' && item.id && !persisted.has(item.id));
      if (evicted.length > 0) {
        process.stderr.write(
          `  warning: ${evicted.length} imported session${evicted.length > 1 ? 's were' : ' was'} evicted by the session map cap (500 entries)\n`,
        );
      }
    }
    if (args.sessionsJson) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`${renderSyncResult(result)}\n`);
    }
  } catch (error) {
    process.stderr.write(
      `  session sync failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  } finally {
    await client.dispose().catch(() => undefined);
  }
}

/**
 * `upgrade` / `update` — move this package, not opencode.
 *
 * `--check` reports what it found and stops; without it the installer runs, with the same
 * method that installed the current copy (see `detectManager`).
 */
async function runUpgradeCommand(args: ParsedArgs): Promise<void> {
  if (args.unknownUpgrade.length > 0) {
    process.stderr.write(
      `  unknown option${args.unknownUpgrade.length > 1 ? 's' : ''} for \`upgrade\`: ` +
        `${args.unknownUpgrade.join(' ')}\n  usage: upgrade [<version>] [--check]\n`,
    );
    process.exitCode = 2;
    return;
  }
  const { plan, found } = planUpgrade(args.upgradeTarget);
  if (!found) {
    process.stderr.write(
      `  ${PACKAGE_NAME} is not published to the registry this npm points at, so there is\n` +
        `  nothing to upgrade to from here. Install from the repo to track its main branch.\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`  ${PACKAGE_NAME} ${plan.current} → ${plan.latest}\n`);
  process.stdout.write(`  method: ${plan.manager} (${plan.reason})\n`);
  if (plan.upToDate) {
    process.stdout.write(`  already up to date\n`);
    return;
  }
  if (args.upgradeCheck) {
    process.stdout.write(`  would run: ${plan.command.join(' ')}\n`);
    return;
  }
  process.exitCode = await runUpgrade(plan, (line) => process.stdout.write(`${line}\n`));
}

/**
 * `oc-acp-client serve --service`
 *
 * The parent of every daemon and the web-UI helper on this machine. It is started detached by
 * whichever command needs an agent first, and it is the only process that knows what it started —
 * so stopping it stops everything, and a SIGKILL on it cannot orphan an agent.
 *
 * ★ It is not a router: each daemon keeps its own port. A desktop or a browser points at a URL and
 * gets exactly one agent, which is the shape users already had.
 */
/**
 * `oc-acp-client service start|stop|status`
 *
 * opencode's word for managing its background server, and the same three answers here — over the
 * service, which is what owns the daemons.
 *
 * ★ `status` is the one that earns its keep: with several agents it is the only place a person can
 * see WHICH agents are being served and on what port, without reading `ps` output.
 */
async function runServiceCommand(args: ParsedArgs): Promise<void> {
  const { findServiceStatus } = await import('./service.js');
  const { ensureService, stopService } = await import('./service-server.js');
  const action = args.serviceAction;
  if (!action) {
    throw new Error('service needs an action: start, stop, or status');
  }
  // ★★ The output contract is opencode's, and it is deliberately small:
  //
  //     service start   -> the URL, one line
  //     service status  -> the URL, one line; `stopped` when nothing runs
  //     service stop    -> nothing
  //
  // Measured against the real binary: `opencode service status` prints `http://127.0.0.1:49374` or
  // the single word `stopped`, `start` prints the URL, and `stop` prints nothing at all. Nobody
  // parsing that output has to know what our internals are called, because it never says the words.
  //
  // ★ The one addition is the agent list under `status`, and it is not decoration: OUR service
  // serves several agents on several ports, so "which agents, where" is a question opencode's
  // single background server never has to answer. Without this list the only ways to find out are
  // `pair` (which hands out a password and tokens to answer a question nobody asked it) or reading
  // `service.json` by hand — and `ps` shows one pid for every agent, so the process table cannot
  // tell them apart either. It sits BELOW the first line so `service status | head -1` still
  // behaves exactly like opencode's.
  if (action === 'restart') {
    // opencode's `service restart` is stop-then-start; the agents are restored by the SERVICE itself
    // (`BridgeServer` records survive a shutdown and `#restoreAgents` re-attaches each on its recorded
    // port), so a TUI already on screen reconnects on its own. The previous version snapshotted and
    // re-requested the agents here; that raced the service's own restore (two bridges for one agent).
    const status = await findServiceStatus();
    if (status.status === 'live' || status.status === 'timeout') {
      await stopService(status.entry.record, 'service restart');
    }
    const record = await ensureService({
      version: PACKAGE_VERSION,
      onLog: (line) => process.stderr.write(`  ${line.replace('[service] ', '')}\n`),
      ...(args.opencodeBin ? { opencodeBinary: args.opencodeBin } : {}),
    });
    process.stdout.write(`${record.url}\n`);
    return;
  }
  if (action === 'start') {
    const record = await ensureService({
      version: PACKAGE_VERSION,
      onLog: (line) => process.stderr.write(`  ${line.replace('[service] ', '')}\n`),
      ...(args.opencodeBin ? { opencodeBinary: args.opencodeBin } : {}),
    });
    process.stdout.write(`${record.url}\n`);
    return;
  }
  const status = await findServiceStatus();
  if (action === 'stop') {
    if (status.status === 'live' || status.status === 'timeout') {
      await stopService(status.entry.record, 'service stop');
    }
    return;
  }
  const running = status.status === 'live' ? status.entry : undefined;
  // status
  if (!running) {
    // ★ Upstream prints `stopped` and exits **0** (`service/status.ts`: `found?.url ?? "stopped"`).
    // Ours used to exit 1 like `systemctl is-active`, which is a different contract: a script that
    // asks "what is the URL?" must not treat "stopped" as a command failure.
    process.stdout.write('stopped\n');
    return;
  }
  // ★ The first line is opencode's, byte for byte, and nothing is added to it: a script that runs
  //   `service status | head -1` gets exactly what `opencode service status` prints. The pid belongs
  //   to the SERVICE, not to any one agent — every line below would repeat the same number — so it
  //   is not printed at all. `service stop` is how a person stops it; a pid is for `kill`, which is
  //   not something this output should invite.
  process.stdout.write(`${running.record.url}\n`);
  for (const endpoint of readSupervisedEndpoints()) {
    process.stdout.write(
      // ★ The directory is the bridge's DEFAULT location (the first requester's), not a property of
      // the agent: one bridge serves sessions from many directories, and those carry their own.
      // Labelling it keeps `status` from reading as "this agent belongs to that directory".
      `  ${endpoint.agent}  http://${endpoint.host}:${endpoint.port}  default dir:${endpoint.directory}\n`,
    );
    // ★ The public address goes BELOW the local one: `service status | head -1` keeps behaving
    // exactly like opencode's, and the remote line only appears when remote access is on.
    if (endpoint.remoteUrl) process.stdout.write(`    remote: ${endpoint.remoteUrl}\n`);
  }
  // ★ Then the one child that has no agent name: the shared web-UI helper.
  //
  // It is an `opencode serve` the service started to lend us the page's bytes. Nothing else can
  // show it — `ps` lists it as a bare `opencode serve`, indistinguishable from one the user started
  // themselves, and `pair` only prints agent bridges. A person asking "what is this service
  // actually running" gets the whole answer here.
  const helper = readHelperEndpoint();
  if (helper) {
    process.stdout.write(
      `  web UI helper  http://${helper.host}:${helper.port}  ${helper.binary ?? 'opencode serve'}\n`,
    );
  }
}

/**
 * The web-UI helper the service started, if it is still alive.
 *
 * Written by the service when it spawns the helper and removed when that child exits; a record
 * whose pid is gone is stale (a crash, a `kill -9`) and is dropped here rather than printed.
 */
function readHelperEndpoint(): { host: string; port: number; binary?: string } | undefined {
  const file = join(serviceDir(), 'helper.json');
  try {
    const record = JSON.parse(readFileSync(file, 'utf8')) as {
      host?: string;
      port?: number;
      pid?: number;
      binary?: string;
    };
    if (typeof record.port !== 'number' || record.port <= 0) return undefined;
    if (typeof record.pid === 'number' && record.pid > 0 && !isAlive(record.pid)) {
      try {
        rmSync(file, { force: true });
      } catch {
        /* nothing to clean */
      }
      return undefined;
    }
    return {
      host: record.host ?? '127.0.0.1',
      port: record.port,
      ...(record.binary ? { binary: record.binary } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * The bridges the running service holds, read from the endpoint files it writes.
 *
 * A dead pid is skipped: the file of a daemon that crashed outlives it (it is also the port memory
 * the next start reuses), and a `status` that lists a process nobody can talk to is worse than one
 * that lists nothing.
 */
/**
 * The raw `agents/*.json` records, as text.
 *
 * Read before a restart and written back after it, so `reusablePort()` can bind each bridge to the
 * port it had. The shutdown removes these files on purpose (they are its own trace), which is right
 * for a stop and wrong for a restart whose whole point is that open clients keep working.
 */

/** Put them back, but never overwrite a record the new service already wrote. */

function readSupervisedEndpoints(): Array<{
  agent: string;
  pid: number;
  host: string;
  port: number;
  directory: string;
  command?: string;
  args?: string[];
  typed?: string;
  remoteUrl?: string;
}> {
  const directory = join(serviceDir(), 'agents');
  if (!existsSync(directory)) return [];
  const rows: Array<{
    agent: string;
    pid: number;
    host: string;
    port: number;
    directory: string;
    command?: string;
    args?: string[];
    remoteUrl?: string;
  }> = [];
  for (const name of readdirSync(directory)) {
    if (!name.endsWith('.json')) continue;
    try {
      const record = JSON.parse(readFileSync(join(directory, name), 'utf8')) as {
        agent?: string;
        pid?: number;
        host?: string;
        port?: number;
        directory?: string;
        command?: string;
        args?: string[];
        typed?: string;
        remoteUrl?: string;
      };
      if (!record.agent || typeof record.pid !== 'number' || !isAlive(record.pid)) continue;
      rows.push({
        agent: record.agent,
        pid: record.pid,
        host: record.host ?? '127.0.0.1',
        ...(typeof record.command === 'string' ? { command: record.command } : {}),
        ...(typeof record.typed === 'string' ? { typed: record.typed } : {}),
        ...(Array.isArray(record.args) ? { args: record.args as string[] } : {}),
        ...(record.remoteUrl ? { remoteUrl: record.remoteUrl } : {}),
        port: record.port ?? 0,
        directory: record.directory ?? '',
      });
    } catch {
      /* a half-written record is not worth failing status for */
    }
  }
  return rows;
}

/**
 * `oc-acp-client pair [-- <agent>]`
 *
 * A link that signs a browser in without anyone typing a password — opencode's `pair` prints the
 * same thing as a QR code. The token is the `?auth_token=` form the web UI and this bridge both
 * accept, so the link works against either.
 *
 * ★ Printed to stdout and NOT to a log. It is a credential for anything that can reach the port.
 */
async function runPairCommand(args: ParsedArgs): Promise<void> {
  const { findLiveService } = await import('./service.js');
  const running = await findLiveService();
  if (!running) {
    throw new Error('no service is running; start one with `oc-acp-client service start`');
  }
  const password = running.record.password;
  if (!password) {
    throw new Error('the running service has no web password; restart it to generate one');
  }
  const token = Buffer.from(`opencode:${password}`).toString('base64');
  const wanted = args.agentCommand
    ? [args.agentCommand, ...(args.agentArgs ?? [])].join(' ')
    : undefined;
  const agents = readSupervisedAgents();
  const shown = wanted ? agents.filter((agent) => agent === wanted) : agents;
  if (wanted && shown.length === 0) {
    throw new Error(`no agent named ${wanted} is running (see \`oc-acp-client service status\`)`);
  }
  process.stdout.write(`\n  The service is at ${running.record.url}\n`);
  process.stdout.write(`  Password: ${password}\n`);
  // ★ `pair --url <base>` — opencode's flag for "build the links against THIS address instead of
  //   the one the server bound to": a reverse proxy, a tunnel, or another machine's view of this
  //   host. The path and the token are ours; only the origin changes.
  const base = args.pairUrl ? args.pairUrl.replace(/\/+$/, '') : undefined;
  // ★ `pair --remote` answers the tunnel address. It is not `--url`'s job: this address is derived
  // (salt + agent), not typed, and it only exists when `service set remote true` ran.
  const remote = readServiceConfig().remote;
  const remoteOn = remote !== undefined && remote !== false;
  process.stdout.write('  \n  Open a bridge in a browser (the token signs you in):\n');
  for (const agent of shown) {
    const endpointPath = join(serviceDir(), 'agents');
    const files = readdirSync(endpointPath).filter((name) => name.endsWith('.json'));
    for (const file of files) {
      try {
        const endpoint = JSON.parse(readFileSync(join(endpointPath, file), 'utf8')) as {
          agent?: string;
          host?: string;
          port?: number;
        };
        if (endpoint.agent !== agent || !endpoint.port) continue;
        // `--remote` answers the address the tunnel provider derived for THIS agent; without one
        // (or without `service set remote true`) the link is the local origin, as before.
        const tunnel =
          remoteOn && args.pairRemote
            ? readSupervisedEndpoints().find((e) => e.agent === agent)?.remoteUrl ?? undefined
            : undefined;
        const origin = base ?? tunnel ?? `http://${endpoint.host}:${endpoint.port}`;
        process.stdout.write(`    ${agent}: ${origin}/?auth_token=${token}\n`);
      } catch {
        /* a half-written record is not worth failing the whole command for */
      }
    }
  }
  if (shown.length === 0) process.stdout.write('    (no agents are running yet)\n');
  process.stdout.write('\n');
}

async function runServiceMode(args: ParsedArgs): Promise<void> {
  const { Service } = await import('./service-server.js');
  const { findServiceStatus } = await import('./service.js');
  const status = await findServiceStatus();
  if (
    (status.status === 'live' || status.status === 'timeout') &&
    status.entry.record.pid !== process.pid
  ) {
    process.stdout.write(`  a service is already running (pid ${status.entry.record.pid})\n`);
    return;
  }
  // ★ `service set password` wins, then `--web-password`, then the environment, then a fresh one.
  // A pinned password is the difference between "remote access works tomorrow" and "the link in
  // yesterday's chat no longer signs in".
  const { readServiceConfig } = await import('./service-config.js');
  const serviceConfig = readServiceConfig();
  const password =
    serviceConfig.password ??
    args.webPassword ??
    process.env['OPENCODE_WEB_PASSWORD'] ??
    randomBytes(16).toString('hex');
  // ★ The version every bridge answers `/api/info` with is OPENCODE's, resolved here once because
  // the TUI compares it against its own and warns on a mismatch. `serve` already did this; the
  // service did not, so its bridges fell back to a hardcoded `'2.1.0'` and every service user saw
  // "Server at … has version 2.1.0; this client is 2.4.1" on every launch.
  const serviceClientVersion = await readOpenCodeVersion(
    resolveOpenCodeBinary(args.opencodeBin ? { OPENCODE_BIN: args.opencodeBin } : undefined),
  );
  const service = new Service({
    // ★ Upstream's `hostname`/`port` are the SERVICE's own bind address (the control API), and the
    // service configuration is where they live. The default stays loopback when unset.
    host: serviceConfig.hostname ?? '127.0.0.1',
    port: args.servicePort ?? serviceConfig.port ?? 0,
    ...(serviceConfig.hostname ? { agentHost: serviceConfig.hostname } : {}),
    ...(serviceConfig.port !== undefined ? { agentPort: serviceConfig.port } : {}),
    ...(serviceConfig.env ? { agentEnv: serviceConfig.env } : {}),
    ...(serviceConfig.cors ? { cors: serviceConfig.cors } : {}),
    ...(serviceConfig.ports ? { agentPorts: serviceConfig.ports } : {}),
    ...(typeof serviceConfig.remote === 'object' && serviceConfig.remote?.salt
      ? { remoteSalt: serviceConfig.remote.salt }
      : {}),
    version: PACKAGE_VERSION,
    // It is spawned detached with `stdio: 'ignore'`, so without this nothing it says survives.
    logFile: defaultLogPath(),
    ...(serviceClientVersion
      ? {
          clientVersion: `${serviceClientVersion.major}.${serviceClientVersion.minor}.${serviceClientVersion.patch}`,
        }
      : {}),
    webPassword: password,
    // File read/list/find are proxied to the helper, so start it alongside the TUI rather than
    // making the first file picker pay the cold start.
    warmHelper: true,
    ...(args.opencodeBin ? { opencodeBinary: args.opencodeBin } : {}),
    onLog: (line) => process.stdout.write(`${line}\n`),
  });
  const address = await service.listen();
  process.stdout.write(`  service ready: http://${address.host}:${address.port} (pid ${process.pid})\n`);

  const stop = (reason: string): void => {
    void service.shutdown(reason).then(() => process.exit(0));
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
  // Keep the process alive: the HTTP server does, but say so explicitly for a reader wondering
  // why nothing awaits here.
  await new Promise<void>(() => {
    /* the server holds the loop open */
  });
}

/**
 * `oc-acp-client daemon -- <agent>`
 *
 * One bridge, in the foreground, for the service to own — or, with `--no-service`, on its own.
 * It is what `--bridge-port` already was, plus the identity it answers to and the credentials it
 * shares with the rest of the machine.
 */



/** Send SIGTERM to one bridge and wait briefly for it to go, so the next command sees the truth. */
function signalOne(pid: number): void {
  try {
    process.kill(pid, 'SIGTERM');
  } catch (error) {
    process.stderr.write(`  could not signal ${pid}: ${String(error)}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`  sent SIGTERM to ${pid}\n`);
  // Up to ~3s: the bridge closes the server, unregisters, and kills its agent.
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) {
      process.stdout.write(`  ${pid} exited\n`);
      pruneDaemons();
      return;
    }
    try {
      execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 100)']);
    } catch {
      /* busy-wait shim: Node has no sleepSync */
    }
  }
  process.stdout.write(`  ${pid} is still running after 3s; it will exit when its turn ends\n`);
  process.stdout.write(`  (the agent it spawned dies with it; SIGKILL would orphan the agent)\n`);
}

/**
 * The agents the running service is driving, from the endpoint files it writes.
 *
 * Reading the files rather than asking the service keeps a listing usable when the service is being
 * restarted, and costs one directory listing.
 */
/**
 * The agents the service is really serving.
 *
 * ★ Files on disk are not agents. Every endpoint record outlives the process that wrote it — a
 * killed service, a crashed bridge, an `agents/*.json` from a previous build — and listing them
 * unfiltered is how `service status` came to show a bridge whose port nothing was listening on,
 * and how `pair` handed out browser links for dead bridges. The record carries `pid`, so ask the
 * OS: an entry whose process is gone is not listed, and its file is removed so the next restart
 * starts clean.
 */
function readSupervisedAgents(): string[] {
  const directory = join(serviceDir(), 'agents');
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
  const alive: string[] = [];
  for (const name of names) {
    const file = join(directory, name);
    let endpoint: { agent?: string; pid?: number; port?: number } = {};
    try {
      endpoint = JSON.parse(readFileSync(file, 'utf8')) as typeof endpoint;
    } catch {
      /* unreadable: treated as dead below */
    }
    const label = typeof endpoint.agent === 'string' ? endpoint.agent : name.replace(/\.json$/, '');
    if (typeof endpoint.pid === 'number' && !isAlive(endpoint.pid)) {
      try {
        rmSync(file, { force: true });
      } catch {
        /* nothing to do; it is simply not listed */
      }
      continue;
    }
    alive.push(label);
  }
  return alive;
}


/**
 * Fix the TUI's exit epilogue so the `Continue` line resumes THIS product.
 *
 * ★ Why not a stdout pipe: the TUI probes the stdio it is handed for TTY-ness
 * (terminal size, mouse). A piped stdout is not a TTY, and the measured result
 * was a small window glued to the terminal's top-left corner — the full-screen
 * layout collapsed to a fallback size. stdio therefore stays inherited, and the
 * rewrite happens AFTER the child exits.
 *
 * ★ The geometry is exact: the epilogue ends with `Continue …\n\n` (a trailing
 * blank line), so when the TUI finishes the cursor sits TWO rows below the
 * `Continue` row. `ESC[2A` lands on it, `CR + ESC[2K` clears the row, and the
 * replacement is printed with the blank restored.
 *
 * ★ The four logo rows sit ABOVE the Session row, i.e. eight rows above the
 * cursor, and they are replaced in the same pass (`ESC[8A`, four rows, then
 * `ESC[4B` back to the cursor's original row). Every opencode v2 build we
 * support prints that wordmark; the version gate already refuses <2.
 *
 * ★ Guards: only on a TTY, and only when the bridge served a session (the
 * epilogue exists). The line must not wrap — a wrapped row breaks the two-row
 * geometry — so an over-long one is SHORTENED, not abandoned: the full command
 * first, then a form without the agent tail (`oc-acp-client -s ses_…`).
 * Abandoning it (an earlier shape) left the native `opencode -s …` line, which
 * the owner reported as the rewrite "not working" — measured on a 130-column
 * terminal where the full line was 149 columns.
 */
function rewriteEpilogue(epilogueTarget: () => string | undefined, log: (line: string) => void): void {
  const out = process.stdout;
  if (!out.isTTY) {
    log('[bridge] epilogue left as-is: stdout is not a TTY');
    return;
  }
  // A probe for the geometry itself: leave the TUI's epilogue untouched so a
  // capture shows exactly what it printed (used while measuring the wordmark
  // rows; harmless otherwise, and cheaper than guessing).
  if (process.env['OPENCODE_ACP_CLIENT_EPILOGUE_PROBE'] === '1') {
    log('[bridge] epilogue left as-is: probe mode');
    return;
  }
  const sessionId = epilogueTarget();
  if (!sessionId) {
    // Nothing to resume, so there is no Continue line to write — but the TUI has still
    // printed its own epilogue, and on a screen with no transcript it lands on top of
    // whatever was there before the client started (measured in tmux: the native TUI
    // exits from the welcome screen leaving its block over the user's old prompt lines).
    // Clear from the cursor down so the terminal is tidy; this only touches the visible
    // area, never the scrollback.
    out.write('\r\x1b[J');
    log('[bridge] epilogue cleared: no session was named this run');
    return;
  }
  const columns = out.columns ?? 80;
  const line = epilogueLine(sessionId, columns);
  if (!line) {
    log(`[bridge] epilogue left as-is: even '${shortResumeCommand(sessionId)}' would wrap in ${columns} columns`);
    return;
  }
  // ★ Replace the wordmark above the `Continue` row too. The TUI's epilogue is
  // `logo(4 rows) + blank + Session + Continue + blank`, so the logo is exactly
  // eight rows above where the cursor sits now. We cannot change opencode's
  // binary, but overwriting its own rows is the same trick this function already
  // uses for the Continue line — and it makes the screen the user returns to
  // name THIS product instead of the TUI it borrowed.
  const wordmark = epilogueWordmark(columns);
  // ★ Anchored on the Continue row, never on an absolute offset. The epilogue is
  // `logo + blank + Session + Continue + blank`, and the TUI's logo is four rows
  // whose FIRST is all spaces — the row that scrolls away when the block sits at
  // the bottom of the screen. Measured in tmux: moving up eight rows from the
  // cursor landed on the blank row in a tall screen but one row ABOVE the top in
  // a 42-row pane, which lost our first row and shifted everything up. The three
  // visible logo rows are always `cursor-7 .. cursor-5`, so those are the rows we
  // write, and `cursor-2` is always the Continue row.
  // One write for the whole block: it cannot interleave with itself, and it ends
  // on the Continue line (no trailing newlines, which could scroll a bottom-row
  // block).
  const logoRows = [...wordmark];
  // The TUI's block is four rows; the top row is mostly blank, so if the screen
  // scrolled it is the row that went off (and clipping it is what the native logo
  // does too). Pad regardless: the cursor arithmetic must not depend on the
  // fallback having produced fewer rows.
  while (logoRows.length < 4) logoRows.push('');
  // ★ Ends with a newline: without it the user's shell prompt was printed on the
  // same line as `Continue` (owner's screenshot). The two newlines restore the
  // blank line the TUI itself leaves after the block.
  out.write(
    `\x1b[8A${logoRows.map((row) => `\r\x1b[2K${row}\n`).join('')}\x1b[2B` +
      `\r\x1b[2K${line}\n`,
  );
  log(`[bridge] epilogue rewritten: ${line}`);
}

/**
 * The replacement `Continue` row, or undefined when even the shortest form would
 * wrap.
 *
 * Exported and pure because the width rule has a measured history: an over-long
 * line was once ABANDONED (leaving the TUI's native `opencode -s …` — read by the
 * owner as "the rewrite is broken"), and the fix was to shorten it instead. A
 * wrapped row also breaks the `ESC[2A` geometry, which is why the length check is
 * a hard filter rather than best effort. `  Continue  ` is the client's own
 * prefix and is part of the measurement.
 */
export function epilogueLine(sessionId: string, columns: number): string | undefined {
  const command = [resumeCommand(sessionId), shortResumeCommand(sessionId)].find(
    (candidate) => `  Continue  ${candidate}`.length < columns,
  );
  return command ? `  Continue  ${command}` : undefined;
}

/** The narrow-terminal fallback: the launcher and the id, nothing else. */
function shortResumeCommand(sessionId: string): string {
  return `${invocationCommand()} -s ${sessionId}`;
}

/**
 * The id the exit epilogue's `Continue` line should name, in order of how sure
 * we are about it. Pure and exported so the ordering itself can be tested; the
 * three sources and why they rank this way:
 *
 *   1. `prompted` — the session the user actually TYPED into this run. The one
 *      signal the bridge owns outright (it is set at the top of the prompt
 *      handler), so nothing outranks it.
 *   2. `intent` — the session the user ASKED to resume (`--session <id>`, or the
 *      id `-c` resolved to). This is intent, not inference. Measured: with
 *      several restored tabs the client hydrates each one in turn, and the
 *      last-read heuristic named a DIFFERENT tab than the one the user resumed.
 *   3. `viewed` — the last session the client hydrated/read. A resume with no
 *      typing and no flag lands here; it beats leaving the TUI's native
 *      `opencode -s <id>` line in place (which names neither this product nor
 *      an id the native daemon knows), but a prefetch can end up last, so it
 *      never outranks intent.
 */
export function epilogueSessionCandidates(sources: {
  prompted?: string | undefined;
  intent?: string | undefined;
  viewed?: string | undefined;
}): string[] {
  return [sources.prompted, sources.intent, sources.viewed].filter(
    (id): id is string => typeof id === 'string' && id.length > 0,
  );
}

export function epilogueSessionId(sources: {
  prompted?: string | undefined;
  intent?: string | undefined;
  viewed?: string | undefined;
}): string | undefined {
  return epilogueSessionCandidates(sources)[0];
}

/**
 * The epilogue may only name an id the NEXT start can resolve.
 *
 * Measured by the owner (2026-10-18): after a real conversation the line said
 * `-s ses_eb55…`, and the next start answered "unknown session id" — the session had a
 * record, but its map pairing was filed under a different (pre-adoption) id. That
 * particular bug is fixed at the source, but a session that never reached an agent (a
 * POST with no prompt) still has no pairing, and the `viewed` tier can name it. So the
 * candidate list is filtered by `resolveSessionId`: never print a line that cannot work.
 */
export function firstResolvableSessionId(
  candidates: Array<string | undefined>,
  resolve: (id: string) => string | undefined = (id) => resolveSessionId(id),
): string | undefined {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      resolve(candidate);
      return candidate;
    } catch {
      // Provably unknown (`ses_…` with no map entry): try the next tier instead of
      // printing a Continue line that is guaranteed to fail.
    }
  }
  return undefined;
}

function confirm(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(/^y(es)?$/i.test(answer.trim()));
    });
  });
}

function runToCompletion(command: string, argv: string[], log: (line: string) => void): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(command, argv, { stdio: 'inherit' });
    child.on('error', (err) => {
      log(`[bridge] ${command} failed: ${err.message}`);
      resolve(1);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/**
 * Where our own logs go.
 *
 * When the TUI is started (the default) it takes over the terminal, and any
 * stray write — even one log line — tears its rendering. So in that mode the
 * default sink is a file rather than stderr, and the path is printed once,
 * before the TUI starts, while the terminal is still ours.
 */
/**
 * Where a TUI-owning run writes its log: `<state>/log/<timestamp>.log`.
 *
 * The timestamp sorts, so `ls -t` gives the newest run first, and two runs in the same second get a
 * distinct name rather than appending to one another — `bridge.log` used to mean the second run's
 * evidence was mixed into the first's.
 */
function defaultLogPath(): string {
  const dir = join(process.env['OPENCODE_ACP_CLIENT_STATE'] ?? join(homedir(), '.opencode-acp-client'), 'log');
  mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace(/-?Z$/, '');
  let file = join(dir, `${stamp}.log`);
  for (let n = 2; existsSync(file); n += 1) file = join(dir, `${stamp}-${n}.log`);
  return file;
}

function makeLogSink(args: ParsedArgs): { log: (line: string) => void; where: string } {
  // ★ `--bridge-log` is gone; the file still needs a destination when the TUI owns the terminal.
  // An environment switch is where every other debug knob already lives, and it keeps the flag list
  // matching opencode's.
  // ★ A FIXED directory, not a fresh temp dir per run. `mkdtemp` under `$TMPDIR` meant the log of a
  //   service-hosted bridge could not be found afterwards at all — the terminal never printed a path
  //   there, and a temp directory is collected on reboot — so "the tool misbehaved" had no evidence
  //   to look at. opencode keeps its own at `<data>/log/<timestamp>.log`; this is the same idea in
  //   our own state directory, so the newest run is always `ls -t ~/.opencode-acp-client/log | head -1`.
  const path = process.env['OPENCODE_ACP_CLIENT_LOG'] || (args.launch ? defaultLogPath() : undefined);
  if (!path) return { log: (line) => process.stderr.write(`${line}\n`), where: 'stderr' };
  const stream = createWriteStream(path, { flags: 'a' });
  // Everything that writes to the terminal must go through here, or it tears the TUI's
  // rendering. `sse.ts` logs its frames with `console.error` directly, and the default sink
  // in server.ts is `process.stderr`: in the single-entry mode both land on the same
  // terminal the TUI is drawing on, and every broadcast damages the screen — which is what
  // made a shell card's content disappear while the rest of the row survived. The split
  // setups never showed it because their bridge wrote to another window. Redirecting the
  // console here covers those two and anything added later.
  const forward = (level: string, parts: unknown[]): void => {
    stream.write(`${level} ${parts.map((p) => (typeof p === 'string' ? p : String(p))).join(' ')}\n`);
  };
  console.error = (...parts: unknown[]) => forward('[stderr]', parts);
  console.log = (...parts: unknown[]) => forward('[stdout]', parts);
  return { log: (line) => stream.write(`${line}\n`), where: path };
}

/**
 * Get a daemon for this agent from the service, then start the TUI against it.
 *
 * The service owns the bridge, so this process can exit whenever the user closes the TUI and the
 * desktop or the browser keeps working. The TUI is started exactly as before — same environment,
 * same state roots — with one difference: the URL is the daemon's.
 *
 * ★ State isolation is unchanged and still ours: `XDG_STATE_HOME`/`XDG_DATA_HOME` are injected into
 * the TUI we spawn, which is the injection point that matters. Moving the bridge out of this
 * process does not move that.
 */
async function attachThroughService(
  args: ParsedArgs,
  resume: {
    resume?: { agentSessionId?: string; visibleSessionId?: string };
    agent?: { command: string; args: string[] };
  } = {},
): Promise<void> {
  const { ensureService, requestAgent, AGENT_REQUEST_TIMEOUT_MS } = await import(
    './service-server.js'
  );
  // `service set disabled true` means "I manage the service myself": a launch must not start one.
  {
    const { readServiceConfig } = await import('./service-config.js');
    const { findLiveService } = await import('./service.js');
    if (readServiceConfig().disabled && !(await findLiveService())) {
      throw new Error(
        'the background service is disabled (`service set disabled true`).\n' +
          '  Start it explicitly with `oc-acp-client service start`, or `oc-acp-client service unset disabled`.',
      );
    }
  }
  const { agentIdentity } = await import('./agent-identity.js');

  const password = args.webPassword ?? process.env['OPENCODE_WEB_PASSWORD'];
  const service = await ensureService({
    version: PACKAGE_VERSION,
    // ★ A restart the user did not ask for must say so. Without this line the upgrade is invisible:
    // the TUI starts, everything works, and nobody knows the previous service was replaced.
    onLog: (line) => {
      // Only what the user needs to see: a restart they did not ask for, and an upgrade that stopped
      // bridges from an older build. Everything else is the service's own log.
      if (line.includes('restarting') || line.includes('->') || line.startsWith('[upgrade]')) {
        process.stderr.write(`  ${line.replace('[service] ', '')}\n`);
      }
    },
    ...(password ? { webPassword: password } : {}),
    ...(args.opencodeBin ? { opencodeBinary: args.opencodeBin } : {}),
  });
  // ★ A resume names no agent on the command line (that is forbidden); the binding was read from
  // the session map instead, and it is what the daemon must be keyed on.
  const command = args.agentCommand ?? resume.agent?.command;
  const commandArgs = args.agentCommand ? (args.agentArgs ?? []) : (resume.agent?.args ?? []);
  if (!command) throw new Error('cannot tell which agent this session belongs to');
  const identity = agentIdentity(command, commandArgs, {
    ...(args.agentName ? { name: args.agentName } : {}),
  });
  const endpoint = await requestAgent(
    service,
    {
      // ★ The command as it will be SPOKEN, not the path that gets executed. `identity.command` is
      // `resolveCommand`'s output (`dsh` → `…/@deepseek-ai/dsh/lib/bin.js`), and the service keys
      // its agent list — and thus every state directory — on whatever name it is handed. Sending
      // the resolved path is what named a daemon `…/lib/bin.js fish` while the user had typed
      // `dsh fish`, so the same agent appeared twice and its sessions were refused between the two
      // spellings.
      command,
      args: commandArgs,
      directory: args.directory,
      ...(args.agentName ? { name: args.agentName } : {}),
      ...(args.localSubagentTap ? { localSubagentTap: true } : {}),
      ...(resume.resume ? { resume: resume.resume } : {}),
    },
    AGENT_REQUEST_TIMEOUT_MS,
  );
  const url = `http://${endpoint.host}:${endpoint.port}`;
  // ★ The hint names commands that EXIST. It used to say `ps`, which v0.3.1 removed — it was the
  //   resident-bridge tool, and the service is what replaced it. A user following that line got
  //   "`ps` is gone: use `oc-acp-client service status`", which is a fine message but a poor thing
  //   to print at someone who has only just started a bridge.
  process.stderr.write(
    `  bridge for ${identity.name} is running in the background at ${url}\n` +
      `  (it outlives this terminal; \`oc-acp-client service status\` lists it, \`oc-acp-client service stop\` stops it)\n`,
  );
  // ★ The URL is passed as a value, NOT through argv. `--server` is refused on this command line
  //   on purpose ("this tool IS the server"), so a handover that re-typed it would be rejected by
  //   our own parser — measured. `main()` takes the attach target directly, which is also honest:
  //   no user ever typed it.
  await main({ attachTo: url, attachPid: endpoint.pid });
}

/**
 * Check that a `--server` URL really is a bridge before the TUI is pointed at it.
 *
 * ★ Same shape as opencode's: one `/api/health` request, five seconds, and a message for each way it
 * can fail. Pointing a TUI at a typo otherwise produces a screen full of failed requests and no clue
 * which URL is wrong.
 *
 * The password comes from the environment, as it does there (`OPENCODE_PASSWORD`), so a bridge with
 * `--web-password` on another machine can be reached without putting a secret in the argv.
 */
async function probeExistingBridge(url: string): Promise<{ version?: string }> {
  const password = process.env['OPENCODE_PASSWORD'] ?? process.env['OPENCODE_SERVER_PASSWORD'];
  const headers: Record<string, string> = {};
  if (password) headers['authorization'] = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  let response: Response;
  try {
    response = await fetch(`${url.replace(/\/+$/, '')}/api/health`, {
      headers,
      signal: AbortSignal.timeout(5_000),
    });
  } catch {
    throw new Error(`could not reach a bridge at ${url}`);
  }
  if (response.status === 401) {
    throw new Error(
      password === undefined
        ? `the bridge at ${url} requires a password; set OPENCODE_PASSWORD`
        : `the bridge at ${url} rejected the password in OPENCODE_PASSWORD`,
    );
  }
  if (!response.ok) {
    throw new Error(`the server at ${url} did not answer like a bridge (HTTP ${response.status})`);
  }
  const body = (await response.json().catch(() => undefined)) as { healthy?: unknown; version?: unknown } | undefined;
  if (body?.healthy !== true) {
    throw new Error(`the server at ${url} did not answer like a bridge`);
  }
  return typeof body.version === 'string' ? { version: body.version } : {};
}

/**
 * `service get|set|unset …` — opencode's configuration commands.
 *
 * ★ Parsed HERE, ahead of `parseArgs`, and deliberately narrow: only the three words and
 * `--env-value` are accepted. The main parser decides between "launch the TUI", "attach", "serve"
 * and "native opencode subcommand" from bare words — a second positional consumer inside it is
 * exactly where a lexing bug hides a whole branch (this repo has been bitten twice). A recogniser
 * that only fires on `service get|set|unset` cannot affect any launch path.
 */
export interface ServiceConfigInvocation {
  action: 'get' | 'set' | 'unset';
  key?: string;
  value?: string;
  name?: string;
  envValue?: string;
}

export function parseServiceConfigInvocation(argv: readonly string[]): ServiceConfigInvocation | undefined {
  if (argv[0] !== 'service') return undefined;
  const action = argv[1];
  if (action !== 'get' && action !== 'set' && action !== 'unset') return undefined;
  const words: string[] = [];
  let envValue: string | undefined;
  for (let i = 2; i < argv.length; i++) {
    const word = argv[i]!;
    if (word === '--') {
      throw new Error(
        `\`service ${action}\` takes no \`-- <agent>\`: it manages the background service, not an agent.\n` +
          `  Agents start on first attach: \`oc-acp-client -- <agent>\`.`,
      );
    }
    if (word === '--env-value') {
      envValue = argv[++i];
      continue;
    }
    if (word.startsWith('--env-value=')) {
      envValue = word.slice('--env-value='.length);
      continue;
    }
    if (word.startsWith('-')) throw new Error(`\`service ${action}\`: unknown flag ${word}`);
    words.push(word);
  }
  if (action === 'get') {
    // `service get env NAME` is upstream's form — only `env` takes a second word.
    if (words.length > 1 && words[0] !== 'env') {
      // Upstream rejects this too (`service get hostname extra` raises its own usage error); only
      // `env` names a second thing to read.
      throw new Error(`Usage: oc-acp-client service get ${words[0]}`);
    }
    if (words.length > 2) throw new Error('Usage: oc-acp-client service get env <name>');
    return { action, ...(words[0] ? { key: words[0] } : {}), ...(words[1] ? { name: words[1] } : {}) };
  }
  if (action === 'set') {
    if (words.length === 0) throw new Error('`service set` needs a setting name');
    if (words[0] === 'env') {
      // ★ Upstream's form is three positionals: `service set env <key> <value>`. `--env-value` is
      // kept as an alias because this CLI accepted it before the alignment; the positional form
      // is what `opencode` users type and what the help now shows.
      if (words.length > 3) throw new Error('Usage: oc-acp-client service set env <key> <value>');
      const name = words[1];
      const value = words[2] ?? envValue;
      if (name === undefined || value === undefined) {
        throw new Error('Usage: oc-acp-client service set env <key> <value>');
      }
      return { action, key: 'env', name, value: name, envValue: value };
    }
    if (envValue !== undefined) {
      throw new Error('`--env-value` is only meaningful for `service set env <key> <value>`');
    }
    if (words.length < 2) throw new Error(`\`service set ${words[0]}\` needs a value`);
    if (words.length > 2) {
      // Upstream has one value positional; joining extra words silently stored a value nobody
      // typed (`service set hostname a b` became "a b"). Quote a value with spaces instead.
      throw new Error(`\`service set ${words[0]}\` takes one value (quote a value with spaces)`);
    }
    return { action, key: words[0], value: words[1] };
  }
  if (words.length === 0) throw new Error('`service unset` needs a setting name');
  // `unset env NAME` removes one variable; every other key takes no second word.
  if (words.length > 1 && words[0] !== 'env') {
    // Upstream's spec has an optional `name` for every key, but only `env` uses it; accepting a
    // second word on `hostname` and ignoring it is the silent no-op this surface refuses.
    throw new Error(`Usage: oc-acp-client service unset ${words[0]}`);
  }
  if (words.length > 2) throw new Error('Usage: oc-acp-client service unset env <name>');
  return { action, key: words[0], ...(words[1] ? { name: words[1] } : {}) };
}

async function runServiceConfigCommand(invocation: ServiceConfigInvocation): Promise<void> {
  // ★ `get`/`set`/`unset` are UPSTREAM's handlers (compiled from the pinned source at build time,
  // see src/upstream-service.ts): same validation, same output, and upstream's rule that a setting
  // change stops the running service before writing. Two keys are ours: `ports` (per-agent pinned
  // ports, which upstream has no concept of) and `remote` (an upstream single route cannot address
  // several agent bridges; ours is a route per agent — the one registered delta).
  const { readServiceConfig, setServiceConfig, unsetServiceConfig, formatServiceConfig } = await import(
    './service-config.js'
  );
  const { runUpstreamServiceConfig } = await import('./upstream-service.js');

  const stopForSetting = async (): Promise<void> => {
    const { findServiceStatus } = await import('./service.js');
    const status = await findServiceStatus();
    if (status.status !== 'live' && status.status !== 'timeout') return;
    const { stopService } = await import('./service-server.js');
    await stopService(status.entry.record, 'a setting changed');
    process.stderr.write('  the running service was stopped; the new setting applies on the next start\n');
  };

  if (invocation.action === 'get') {
    if (invocation.key === 'remote') {
      process.stdout.write(`${String(readServiceConfig().remote !== undefined)}\n`);
      return;
    }
    if (invocation.key === 'ports' || invocation.key === undefined) {
      // `ports` is ours; a bare `get` is upstream's (JSON without the password) — but our extras are
      // merged into the view, so print upstream's shape with the extras added rather than lying.
      if (invocation.key === 'ports') {
        const printed = formatServiceConfig(readServiceConfig(), 'ports');
        if (printed.length > 0) process.stdout.write(`${printed}\n`);
        return;
      }
    }
    await runUpstreamServiceConfig(invocation);
    return;
  }

  if (invocation.action === 'set') {
    if (invocation.key === 'remote') {
      const { ensureTunnel, newSalt } = await import('./remote.js');
      const { patchServiceConfig } = await import('./service-config.js');
      if (invocation.value === 'false') {
        unsetServiceConfig('remote');
        process.stderr.write('  remote access off; the address is forgotten\n');
        return;
      }
      if (invocation.value !== 'true') {
        throw new Error(`\`service set remote\` takes true or false, not "${invocation.value}"`);
      }
      process.stderr.write('  setting up remote access; this can take a minute...\n');
      const hostname = await ensureTunnel((stage) => process.stderr.write(`  ${stage}\n`));
      await stopForSetting();
      const existing = readServiceConfig().remote;
      const salt = (typeof existing === 'object' && existing?.salt) || newSalt();
      patchServiceConfig({ remote: { salt } });
      process.stdout.write(`  ${hostname}\n`);
      process.stderr.write('  the tunnel attaches on the next start: `oc-acp-client service start`\n');
      return;
    }
    if (invocation.key === 'ports') {
      await stopForSetting();
      setServiceConfig('ports', invocation.value);
      return;
    }
    await runUpstreamServiceConfig(invocation);
    return;
  }

  if (invocation.key === 'remote' || invocation.key === 'ports') {
    await stopForSetting();
    unsetServiceConfig(invocation.key, invocation.name);
    return;
  }
  await runUpstreamServiceConfig(invocation);
}

async function main(options: { attachTo?: string; attachPid?: number } = {}): Promise<void> {
  // ★ A closed stdout is normal, not an error: `service status | head -1` (the spelling that gives
  // the URL and nothing else, exactly like opencode) closes the pipe after one line, and the next
  // write throws EPIPE — which took the whole process down with a stack trace. `status` prints one
  // line per agent now, so the situation is easy to reach. opencode never hits it because its
  // output fits in the pipe buffer; "it cannot happen upstream" is not a reason to crash here.
  //
  // The work still finishes; only writing to a reader that went away is dropped.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') process.exit(0);
    throw error;
  });

  const configInvocation = parseServiceConfigInvocation(process.argv.slice(2));
  if (configInvocation) {
    await runServiceConfigCommand(configInvocation);
    return;
  }
  const args = parseArgs(process.argv.slice(2));
  if (args.completionShell) {
    process.stdout.write(completionScript(args.completionShell));
    process.stdout.write('\n');
    return;
  }
  // Set when the service already owns the bridge for this agent: skip starting one here, and
  // point the TUI at the daemon's URL.
  const attachedUrl = options.attachTo;

  // `ps`: no agent, no TUI, no opencode binary — just the registry.
  if (args.bridgeCommand === 'upgrade') {
    await runUpgradeCommand(args);
    return;
  }
  if (args.bridgeCommand === 'sessions') {
    if (args.sessionSync) {
      await runSessionSyncCommand(args);
    } else {
      runSessionsCommand(args);
    }
    return;
  }
  if (args.bridgeCommand === 'service') {
    await runServiceCommand(args);
    return;
  }
  if (args.bridgeCommand === 'pair') {
    await runPairCommand(args);
    return;
  }
  if (args.serviceMode) {
    await runServiceMode(args);
    return;
  }

  // A NATIVE opencode subcommand (`models`, `acp`, `api`, `plugin`, `run`, …):
  // the command means opencode itself, so behave as the binary would — argv
  // as-is, the binary's own output on our stdio, its exit code as ours. No
  // bridge is started (nothing speaks ACP), no TUI (the subcommand is not the
  // TUI), no agent requirement (that is why this check precedes the agent
  // preflight: `oc-acp-client models` must work without an `-- <agent>`
  // argument at all).
  if (args.nativeCommand) {
    const binary = resolveOpenCodeBinary();
    const dashIndex = process.argv.indexOf('--');
    const argv = process.argv.slice(2, dashIndex === -1 ? undefined : dashIndex);
    // ★ No wrapped-subcommand branch. `models` / `api` / `session` are opencode's own words and are
    // REFUSED during parsing (`OPENCODE_OWNED_WORDS`), so this code path could never be reached: a
    // whole `runWrappedSubcommand` + `waitCatalogReady` pair (with a 60 s deadline and comments
    // claiming `models` reads our catalogue) existed only to serve it, and one of those comments is
    // what misled a later investigation. Removed rather than kept "in case" — it answers for a
    // command this product deliberately does not own.
    try {
      execFileSync(binary.path, argv, { stdio: 'inherit', killSignal: 'SIGINT' });
      process.exit(0);
    } catch (err) {
      // execFileSync throws on a non-zero exit; the child's stdio is already
      // ours, so only the exit code is left to mirror.
      const status = (err as { status?: number }).status;
      process.exit(status === undefined ? 1 : status);
    }
  }

  const { log, where } = makeLogSink(args);
  // Machine-facing noise ON A TERMINAL: the launch path inherits the terminal,
  // and this line (like the ready JSON) was left on the primary screen, where it
  // reappeared under the TUI on exit. Print it only when something is capturing
  // the stream (a script, a log) or when serving without a TUI.
  if (!args.launch || !process.stderr.isTTY) process.stderr.write(`[bridge] logs: ${where}\n`);

  // One client = one agent: with -s the session's map entry names the agent; with -c
  // the newest remembered session for this directory does. No `--` is needed (or
  // accepted) in either case. A new session still needs `-- <agent>`.
  if (args.session || args.continueSession) {
    const map = new SessionMap(() => undefined);
    if (args.session) {
      const owner = map.agentFor(args.session);
      if (!owner) {
        const known = map.acpIdFor(args.session) !== undefined;
        throw new Error(
          known
            ? `session ${args.session} predates the agent binding; start a new session with -- <agent>`
            : `cannot infer the agent for ${args.session}: it is not in the session map; ` +
                `start a new session with -- <agent>`,
        );
      }
      args.agentCommand = owner.command;
      args.agentArgs = [...owner.args];
      const note = crossDirectoryNote({
        sessionDirectory: map.directoryFor(args.session),
        cwd: args.directory,
        agent: [owner.command, ...owner.args].join(' '),
      });
      if (note) process.stderr.write(`  ${note}\n`);
    } else {
      const entry = newestContinueEntry(map.entries(), args.directory);
      if (!entry) {
        throw new Error(
          `no session to continue in ${args.directory}; start a new one with -- <agent>`,
        );
      }
      args.agentCommand = entry.agent.command;
      args.agentArgs = [...entry.agent.args];
      args.session = entry.visibleId;
      log(`[bridge] -c -> ${entry.visibleId} (${agentBindingLabel(entry.agent)})`);
    }
  }
  // ★ `--server <url>`: attach to a bridge that is already running.
  //
  // The probe order and the messages follow opencode's (`server-connection.ts`): a health request
  // with a 5 s timeout BEFORE anything else, then one of three answers — unreachable, password
  // needed/rejected, or a version that differs (which is a warning, not a refusal: the operator may
  // know exactly what they are connecting to).
  // ★ `attachedUrl` guards the re-entry: `main({ attachTo })` re-parses the same argv, so the
  // second pass would probe and warn again — measured, the warning printed twice.
  // ★ Only the FIRST pass probes and hands over. `attachedUrl` means this call IS the handover, so
  // the branch must not run again — the re-entry re-parses the same argv and would call `main`
  // forever (measured: four nested runs and no TUI).
  if (args.serverUrl && !attachedUrl) {
    const target = args.serverUrl;
    const probe = attachedUrl ? { version: undefined } : await probeExistingBridge(target);
    if (probe.version) {
      // The bridge reports the OPENCODE version it satisfies; ours comes from the binary this
      // launcher would have used. Read it here rather than from `clientVersionLabel`, which is
      // computed further down and would be a use-before-declaration.
      const mine = await readOpenCodeVersion(resolveOpenCodeBinary()).then((found) =>
        found ? `${found.major}.${found.minor}.${found.patch}` : undefined,
      );
      if (mine && probe.version !== mine) {
        process.stderr.write(
          `  warning: the bridge at ${target} runs opencode ${probe.version}; this client is ${mine}. Continuing anyway.\n`,
        );
      }
    }
    await main({ attachTo: target });
    return;
  }

  // ★ A handover has its bridge: `--server` and the daemon path both call `main({ attachTo })` with
  // an argv that names no agent, and the requirement below would reject it. `attachedUrl` is that
  // promise, so it answers before the question is asked.
  if (args.agentCommand === undefined && !attachedUrl) {
    throw new Error('missing agent command (put it after --)');
  }
  // A handover has no agent to check: it is not starting one, only a TUI against a bridge that
  // already did.
  if (args.agentCommand !== undefined && !findExecutable(args.agentCommand, process.env, args.directory)) {
    const problem = `agent command not found: ${args.agentCommand}`;
    if (args.launch) {
      throw new Error(`${problem} (put a runnable command after --, or pass --no-tui to serve without one)`);
    }
    log(`[bridge] warning: ${problem}; continuing as a server`);
  }

  // `--session <id>` takes the id the TUI shows (`ses_…`) — but the agent only
  // answers to its OWN id (a UUID), and the two never match. The session map is
  // exactly the visible→agent pairing, written on every session this bridge
  // serves, so translate before resuming. An id the map does not know is
  // passed through as given: the agent's session/load answers for whether it
  // exists — that keeps `--session <agent-uuid>` working for ids learned
  // elsewhere (dsh's web UI shows those).
  const launchBinding = args.agentCommand
    ? { command: args.agentCommand, args: args.agentArgs }
    : undefined;
  const resolvedSession = resolveSessionId(args.session, log, launchBinding);

  // Resolve the client version before the bridge starts so `/api/info` reports the
  // same version the TUI will compare against itself. The fallback (direct
  // BridgeServer construction) is only for tests/desktop with no launcher.
  const clientBinary = resolveOpenCodeBinary();
  const clientVersion = await readOpenCodeVersion(clientBinary);
  const clientVersionLabel = clientVersion
    ? `${clientVersion.major}.${clientVersion.minor}.${clientVersion.patch}`
    : undefined;
  // ★ `oc-acp-client -- <agent>` with no explicit port no longer starts a bridge inside this
  // process: it asks the service for one and points the TUI at it. That is what lets the desktop
  // and the browser stay connected after the terminal closes — the daemon is not this process's
  // child, so this process exiting says nothing about it.
  //
  // `--bridge-port` still means "run it here, in the foreground": it is the scripted, one-shot
  // spelling every e2e uses, and changing it would break them for no user's benefit.
  // `--server <url>` in argv means a bridge already exists somewhere: never start another here.
  const alreadyAttached = process.argv.some(
    (value) => value === '--server' || value.startsWith('--server='),
  );
  // A `--bridge-port` launch is already `server-only` (`launch` is false for it), so `args.launch`
  // alone is the question "does the user want a TUI"; if they do, the bridge belongs to the
  // service unless they pointed us at one.
  // ★ `attachedUrl` is the re-entry guard: `main()` calls itself with the daemon's URL, and the
  //   argv it re-parses still looks exactly like "start a TUI for this agent". Without this the
  //   second pass asked the service again — measured as the same daemon announced three times.
  // ★ With `--standalone` the bridge IS this process, so the TUI exiting takes it down — which is
  // what the flag promises and what a user who asked for a private bridge expects. Nothing else is
  // needed: this process already owns the TUI child and its own lifetime.
  if (args.standalone) {
    log('[bridge] --standalone: this process owns the bridge; it ends when the TUI does');
  }

  // ★ `-s` / `-c` reach the service like any other launch, and the reason is simple: the
  // launcher has ALREADY backfilled `agentCommand` from the session map by this point (see the
  // `-s`/`-c` block above). Nothing extra is needed to know the agent — only the SESSION it should
  // attach, which used to travel nowhere and left `-c` starting an empty bridge in this process.
  const resumeIntent =
    args.agentCommand && (args.session || args.continueSession) && resolvedSession
      ? {
          ...(resolvedSession ? { agentSessionId: resolvedSession } : {}),
          ...(args.session ? { visibleSessionId: args.session } : {}),
        }
      : undefined;
  if (
    args.launch &&
    args.agentCommand &&
    !args.noService &&
    !alreadyAttached &&
    !attachedUrl &&
    // ★ `--standalone` is the explicit opposite of "use the service's daemon". Routing it there
    // would silently ignore the flag — the same class of mistake as dropping it.
    !args.standalone
  ) {
    await attachThroughService(args, { ...(resumeIntent ? { resume: resumeIntent } : {}) });
    return;
  }

  // ★★ One bridge per agent, machine-wide.
  //
  // ACP's agent programs are one-writer: two processes serving the same agent (the service's
  // bridge, plus a `serve` or a launcher that started its own) take turns failing `session/load`
  // with a bare "Internal error" while each log looks healthy. Measured on the owner's machine: one
  // `-s` produced two `dsh` processes, the second load was refused, and the TUI showed "could not
  // load this session" for a conversation that had loaded perfectly in the other process.
  //
  // `--standalone` is exempt on purpose: it is the documented "run a private bridge in this
  // process" escape, and refusing it would remove the only way out of exactly this situation.
  if (!attachedUrl && !args.standalone && args.agentCommand) {
    const { readAgentEndpoint } = await import('./service.js');
    const { agentIdentity } = await import('./agent-identity.js');
    const identity = agentIdentity(args.agentCommand, args.agentArgs ?? []);
    const running = readAgentEndpoint(identity);
    if (running && running.pid !== process.pid) {
      throw new Error(
        `the agent '${identity.name}' is already served by pid ${running.pid} at ` +
          `http://${running.host}:${running.port}\n` +
          `  attach to it with that URL (\`--server\`), stop it (\`oc-acp-client service stop\`),\n` +
          `  or run a private bridge for this process with \`--standalone\`.`,
      );
    }
  }

  const resolveHelper = async (): Promise<string | undefined> => {

  const { findLiveService, requestWebHelper } = await import('./service.js');
  // ★ A foreground `serve` / `--standalone` is ITS OWN server. Asking a background service for
  // its helper made the helper belong to a different state/profile — measured in the `cd` TUI
  // mode: the owner's long-running service answered fs/list with a stale-secret 401 and directory
  // completion said "Could not search directories". Only a launcher that attaches to the service
  // may ask it for the helper.
  const service =
    args.serveCommand || args.standalone || args.noService ? undefined : await findLiveService();
  if (service) {
    const helper = await requestWebHelper(service.record);
    // The helper requires Basic auth for `/api/*`; the service keeps its password in a
    // 0600 file rather than exposing it on the unauthenticated control endpoint.
    let secret = '';
    try {
      secret = readFileSync(join(serviceDir(), 'helper-secret'), 'utf8').trim();
    } catch {
      /* helper not up yet; the URL without auth will be retried after start */
    }
    return secret
      ? `http://opencode:${encodeURIComponent(secret)}@${helper.host}:${helper.port}`
      : `http://${helper.host}:${helper.port}`;
  }
  // ★ `serve` runs standalone in this case (it IS the server, so no service is asked).
  // Its page still has to come from somewhere, and opencode is the only place it can:
  // start one here, borrow its bytes, and let this process's shutdown take it away.
  const { startLocalWebHelper } = await import('./service-server.js');
  return await startLocalWebHelper(args.opencodeBin, log);
  };

  const server = new BridgeServer({
    command: args.agentCommand!,
    // The user's own spelling, kept beside the resolved path so the map and the "is this your
    // agent?" comparison both speak the language the user typed.
    typedCommand: args.agentCommand,
    args: args.agentArgs,
    directory: args.directory,
    host: args.host,
    port: args.port,
    clientVersion: clientVersionLabel,
    // ★ The resume fields obey ONE rule, and it is exported so it can be tested: an attached
    // launcher never asks its own BridgeServer to resume. See `bridgeResumeFields`.
    ...bridgeResumeFields({
      attached: attachedUrl !== undefined,
      ...(resolvedSession !== undefined ? { resolvedSession } : {}),
      ...(args.resumeAgentSession !== undefined ? { resumeAgentSession: args.resumeAgentSession } : {}),
      ...(args.session !== undefined ? { visibleSessionId: args.session } : {}),
    }),
    eagerCatalog: process.env['OPENCODE_ACP_CLIENT_EAGER_CATALOG'] === '1',
    // ★ The LOCAL routes need the helper even when the page is off (a TUI run). This resolver is
    // therefore unconditional; `webProxyResolver` below only adds the page.
    fsProxyResolver: resolveHelper,
    // ★ A daemon does not run the helper — the service owns it — so it asks on first use. The
    //   flag turns the page ON; where its bytes come from is the service's answer.
    ...(args.webPassword || process.env['OPENCODE_WEB_PASSWORD']
      ? { webProxyResolver: resolveHelper }
      : {}),
    webPassword: args.webPassword ?? process.env['OPENCODE_WEB_PASSWORD'],
    ...(args.corsOrigins.length > 0 ? { corsOrigins: args.corsOrigins } : {}),
    continueMode: false,
    ...(args.localSubagentTap ? { localSubagentTap: true } : {}),
    onLog: log,
  });

  // ★ When a service already runs this agent's bridge, this process starts no server at all:
  //   it only launches the TUI. `server` stays unlistened, and the shutdown path tolerates that —
  //   that is what makes closing the terminal leave the daemon (and the desktop, and the browser)
  //   completely untouched.
  const { host, port } = attachedUrl
    ? { host: new URL(attachedUrl).hostname, port: Number(new URL(attachedUrl).port) }
    : await server.listen();
  const url = attachedUrl ?? `http://${host}:${port}`;
  // ★ A foreground `serve`/`--standalone` gets its local helper warm at startup, like the service
  // does for its bridges. Otherwise the TUI's first directory completion can fire several
  // requests while the 4-second helper cold start is still in flight; the client aborts all but a
  // slow one and the `/cd` popup ends as "Could not search directories" (measured 3/3).
  if (!attachedUrl && !args.serviceMode && (args.serveCommand || args.standalone || args.noService)) {
    void resolveHelper().catch((error: unknown) => {
      log(`[bridge] the local helper did not start: ${String(error)}`);
    });
  }
  // ★ A private bridge registers itself too, and removes the record when it goes.
  //
  // The registry is how anyone asks "who serves this agent" without parsing `ps` (see
  // `src/service.ts`), and it was only written by the SERVICE. So a `serve` was invisible: a second
  // one for the same agent started happily, and both took turns failing `session/load` with a bare
  // "Internal error". Measured: two `dsh` processes, one conversation loaded in each, neither able
  // to work. Writing the record here is what makes the guard in `main` able to see it.
  let registeredEndpointFile: string | undefined;
  if (!attachedUrl && args.agentCommand) {
    try {
      const { agentEndpointFile } = await import('./service.js');
      const { agentIdentity } = await import('./agent-identity.js');
      const { writeFileSync, mkdirSync } = await import('node:fs');
      const { dirname } = await import('node:path');
      const identity = agentIdentity(args.agentCommand, args.agentArgs ?? []);
      const file = agentEndpointFile(identity);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        `${JSON.stringify(
          {
            agent: identity.name,
            command: identity.command,
            args: identity.args,
            host,
            port,
            directory: args.directory,
            pid: process.pid,
            version: PACKAGE_VERSION,
            startedAt: Date.now(),
          },
          undefined,
          2,
        )}\n`,
      );
      registeredEndpointFile = file;
      const cleanup = (): void => {
        try { rmSync(file, { force: true }); } catch { /* already gone */ }
      };
      process.once('exit', cleanup);
      for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, cleanup);
    } catch (error) {
      log(`[bridge] could not register this bridge: ${String(error)} (local serving is unaffected)`);
    }
  }
  // Same rule as the log line: the ready line is for scripts that need the port.
  // On a terminal the user never reads it, and it was part of the exit noise.
  if (!args.launch || !process.stdout.isTTY) {
    process.stdout.write(
      `${JSON.stringify({
        type: 'ready',
        url,
        directory: args.directory,
        agent: args.agentCommand,
      })}\n`,
    );
  }

  // ★ Only a process that actually serves records itself. When attached, the bridge lives in the
  // daemon (which registers its own record) — a second record here would make `ps` show two
  // bridges for one agent and make `stop` have to choose between them.
  if (!attachedUrl) registerDaemon({
    directory: args.directory,
    agent: args.agentCommand!,
    agentArgs: args.agentArgs ?? [],
    url,
    version: productVersion(),
    // ★ `--service-port` is present exactly when the service started us (it passes the flag
    // down). That is what makes this bridge the service's to stop — a `serve` or `--standalone`
    // run must not be stopped by a service that starts later.
    ...(args.servicePort !== undefined && !args.noService ? { supervised: true } : {}),
  });

  // Shutdown discipline. Installed before anything that can take real time:
  // a Ctrl-C during a slow (or broken) agent startup must still stop us, or the
  // agent child is orphaned with nobody left to dispose it.
  //
  // `client` is the opencode v2 TUI and the only child this process spawns itself;
  // every agent and shell the server owns is disposed by `server.close()`. Both
  // go through explicit PIDs — never a name-based kill.
  let client: ReturnType<typeof spawn> | undefined;
  let shuttingDown = false;
  let signalGrace: NodeJS.Timeout | undefined;
  const shutdown = async (
    reason: string,
    code = 0,
    options: { keepClient?: boolean } = {},
  ): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (signalGrace) {
      clearTimeout(signalGrace);
      signalGrace = undefined;
    }
    log(`[bridge] ${reason}, shutting down`);
    if (!options.keepClient) client?.kill(reason === 'SIGINT' ? 'SIGINT' : 'SIGTERM');
    await server.close();
    unregisterDaemon();
    process.exit(code);
  };
  // ★ A signal reaches the TUI too (same process group), and the TUI exits through
  // its own quit path — the path that prints the `Continue` epilogue this product
  // rewrites. Exiting here first raced that: measured on Ctrl-C, the native
  // `Continue  opencode -s …` line appeared with no rewrite. Wait for the child's
  // 'close' (which owns the rewrite), with a grace period so a TUI that ignores
  // the signal cannot leave us serving forever.
  const onSignal = (reason: string): void => {
    if (shuttingDown) return;
    if (!client) {
      void shutdown(reason);
      return;
    }
    log(`[bridge] ${reason}, waiting for the TUI to exit`);
    if (signalGrace) return;
    signalGrace = setTimeout(() => {
      signalGrace = undefined;
      void shutdown(reason);
    }, 5_000);
  };
  // The shutdown path covers SIGINT/SIGTERM and the TUI exiting; this covers any
  // other orderly exit (a throw, `process.exit` from a wrapped subcommand path).
  process.on('exit', () => unregisterDaemon());
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));
  // SIGHUP is how a terminal session ends (closing the window, tmux kill-session,
  // the parent shell dying). Without a handler the bridge dies INSTANTLY and its
  // agent children are orphaned — measured: 14 orphaned dsh processes held the
  // workspace's one-writer lock and every later session/load answered "Internal
  // error", so resumed conversations came up blank until the orphans were
  // reaped by hand. The handler gives the same orderly teardown as Ctrl-C.
  process.on('SIGHUP', () => onSignal('SIGHUP'));

  // Give ACP a moment to advertise its models before the TUI can read them,
  // otherwise it submits the placeholder and the session breaks.
  //
  // ★ NEVER on a handover. When `attachedUrl` is set this process's `server` is a HUSK (it was
  //   never listened — see the `attachedUrl ? startClient : server.listen()` above); the TUI talks
  //   to the bridge inside the service. But `args.agentCommand` is backfilled from the session map
  //   for `-s`, so this call made the husk spawn a SECOND agent for the same session and wait for
  //   its catalog. Measured on the owner's Linux box: `-s` took ~5.2 s before the TUI appeared
  //   (the husk's dsh handshake), a duplicate `dsh fish` was alive beside the service's (one-writer
  //   hazard), and the TUI then connected to the service anyway. The attached bridge already has
  //   its catalog — the TUI reads it from there.
  if (args.launch && !attachedUrl) await server.waitForCatalog();

  // What the exit epilogue names: see `epilogueSessionId` for the ordering and
  // the measurements behind it. `args.session` is the id the USER typed (the
  // visible one), and `continueSession.visibleId` is the visible pair for the id
  // `-c` resolved to; both are what `--session` accepts on the next run.
  const resumeTarget = args.session;
  // Kept in a named binding because the close handler below (which owns the
  // epilogue rewrite) needs the same closure.
  // ★ In SERVICE mode the `server` above is a husk: the TUI talks to the bridge inside the
  //   service, so this process's BridgeServer answered no traffic and both ids stayed undefined —
  //   measured, the epilogue then fell back to the native `opencode -s …` line, which is the exact
  //   failure the rewrite exists to prevent. `attachedUrl` is the bridge that actually served, so
  //   ask THAT one; the in-process server is still the answer when we are the one serving.
  // ★ In SERVICE mode the `server` above is a husk: the TUI talks to the bridge inside the
  //   service, so this process's BridgeServer answered no traffic and both ids stayed undefined —
  //   measured, the epilogue then fell back to the native `opencode -s …` line, which is exactly
  //   the failure the rewrite exists to prevent.
  //
  //   The ids are fetched ONCE, when the child exits, from the bridge that actually served them
  //   (`/api/info` carries them as a registered superset). They are kept in this binding because
  //   `epilogueTarget` is synchronous by contract — the close handler calls it while the terminal
  //   is still ours.
  let remoteIds: { prompted?: string; viewed?: string } = {};
  const epilogueTarget = () => {
    const sources = attachedUrl
      ? { prompted: remoteIds.prompted, intent: resumeTarget, viewed: remoteIds.viewed }
      : { prompted: server.promptedSessionId(), intent: resumeTarget, viewed: server.viewedSessionId() };
    return firstResolvableSessionId(epilogueSessionCandidates(sources));
  };
  const bridgePid =
    args.launch && args.serverUrl === undefined && args.agentCommand !== undefined
      ? await resolveBridgePid(attachedUrl, options.attachPid)
      : process.pid;
  client = await handleClient(
    args,
    url,
    resolvedSession,
    epilogueTarget,
    log,
    (message) => {
      // A TUI that never started must not leave us serving nothing.
      log(`[bridge] ${message}`);
      void shutdown('TUI launch failed', 1);
    },
    bridgePid,
  );

  if (client) {
    // The TUI owns the session: when it exits, so do we, and its exit code is
    // the useful one. This is what leaves no adapter behind.
    // ★ 'close' (stdio drained), not 'exit': the epilogue is written by the TUI's
    // own scrollback writer, and rewriting on 'exit' interleaved with it —
    // measured: the first wordmark row was lost and the block shifted up by one.
    client.on('close', async (code) => {
      // ★ Fetch the ids the bridge actually recorded BEFORE rewriting. In service mode the ids
      //   live in the service's process, not here, and the epilogue is written while the terminal
      //   is still ours — so this is the one moment to ask.
      if (attachedUrl) {
        try {
          const info = (await (await fetch(`${attachedUrl}/api/info`, { signal: AbortSignal.timeout(2000) })).json()) as {
            prompted?: string;
            viewed?: string;
          };
          remoteIds = { ...(info.prompted ? { prompted: info.prompted } : {}), ...(info.viewed ? { viewed: info.viewed } : {}) };
        } catch {
          /* the bridge is gone; the intent tier still decides */
        }
      }
      rewriteEpilogue(epilogueTarget, log);
      void shutdown('the TUI exited', code ?? 0);
    });
  }
}

/**
 * Whether this file is the program being run.
 *
 * `process.argv[1]` is a *symlink* path when the command is installed as a bin
 * (`/…/bin/oc-acp-client`), while `import.meta.url` is the real file, so
 * comparing the strings directly makes the CLI a no-op that exits 0. Resolve
 * both sides before comparing.
 */
function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    // A missing entry (e.g. `node -e`) is simply not a direct invocation.
    return false;
  }
}

const invokedDirectly = isDirectInvocation();

if (invokedDirectly || process.env.OPENCODE_ACP_CLIENT_RUN === '1') {
  main().catch((err) => {
    process.stderr.write(`oc-acp-client: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
