/**
 * HTTP surface: an opencode v2 compatible server in front of one ACP agent.
 *
 * Route shapes come from opencode's own TUI test fixture plus the backend-oc's proven
 * bridge, so the *contract* is observed rather than guessed. The boot routes
 * below return deliberately boring values — the goal is that the client starts
 * and opens a session, not that every panel is populated yet. Anything the
 * client asks that we do not implement is answered with a truthful empty value
 * rather than a 404, because several client screens treat 404 as fatal.
 */

/**
 * the backend encodes a model choice as a JSON array string `["provider","model"]`.
 * Tolerate a plain `provider/model` or bare `model` too, so a config option
 * shape change degrades instead of producing `undefined/[...]` model ids.
 */
/**
 * Where opencode's own config lives, for the few UI-shape routes (`/api/config`) that need a
 * document path. ACP agent MCP configuration is deliberately not read here: the TUI's MCP
 * panel must reflect the agent's own state, or be empty, never an unrelated opencode config.
 */
function opencodeConfigBase(): string {
  const sandbox = process.env['OPENCODE_ACP_CLIENT_HELPER_CONFIG'];
  if (sandbox) return join(sandbox, 'opencode');
  return process.env.XDG_CONFIG_HOME
    ? join(process.env.XDG_CONFIG_HOME, 'opencode')
    : join(homedir(), '.config', 'opencode');
}

const CONTEXT_WINDOW_FALLBACK = 1_000_000;

function mapQwenMcpStatus(payload: unknown): McpServerLike[] {
  if (!payload || typeof payload !== 'object') return [];
  const servers = (payload as { servers?: unknown }).servers;
  if (!Array.isArray(servers)) return [];
  const failed = (error: unknown): string => (typeof error === 'string' && error ? error : 'MCP server failed');
  return servers.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const server = entry as Record<string, unknown>;
    if (typeof server['name'] !== 'string' || !server['name']) return [];
    const rawStatus = typeof server['mcpStatus'] === 'string'
      ? server['mcpStatus']
      : typeof server['status'] === 'string'
        ? server['status']
        : '';
    const disabled = server['disabled'] === true || rawStatus === 'disabled' || rawStatus === 'disabled' && server['disabledReason'] === 'config';
    const status: McpServerLike['status'] = disabled
      ? { status: 'disabled' }
      : rawStatus === 'connected' || rawStatus === 'ok'
        ? { status: 'connected' }
        : rawStatus === 'connecting' || rawStatus === 'pending' || rawStatus === 'warning'
          ? { status: 'pending' }
          : rawStatus === 'needs_auth' || server['requiresAuth'] === true
            ? { status: 'needs_auth', error: failed(server['authenticationError'] ?? server['error']) }
            : { status: 'failed', error: failed(server['error'] ?? server['hint'] ?? server['disabledReason']) };
    return [{ name: server['name'], status }];
  });
}

type McpServerLike = {
  name: string;
  status:
    | { status: 'connected' }
    | { status: 'pending' }
    | { status: 'disabled' }
    | { status: 'failed'; error: string }
    | { status: 'needs_auth'; error: string };
  title?: string;
};

/** Exported for the tests: the accepted spellings are the contract with agents. */
export function modelValueParts(value: string): { providerID?: string; modelID: string } {
  return parseModelValue(value);
}

import http from 'node:http';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync, type Dirent } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import {
  AcpClient,
  AcpError,
  isEffortOption,
  isModelOption,
  modelChoicesOf,
  parseModelValue,
  resolveAdvertisedModelValue,
} from './acp/client.js';
import {
  AUTH_COOKIE,
  authCookieHeader,
  cookieMatches,
  cookieValue,
  credentialAccepted,
  pairingToken,
  forwardStatic,
  isLoopback,
  passwordAccepted,
  passwordRequiredFor,
} from './web-proxy.js';
import { isAllowedCorsOrigin, isAllowedRequestOrigin } from './cors.js';
import { filterPromptBlocks } from './acp/capabilities.js';
import { discoverSkills, formatSkillBlock } from './skills.js';
import { vcsBase, vcsBranches, vcsDiff, vcsInitNotSupported, vcsStatus } from './vcs.js';
import { UPDATE } from './acp/types.js';
import type {
  ElicitationProperty,
  ElicitationRequest,
  ElicitationResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionConfigSelectGroup,
  SessionConfigSelectOption,
  SessionNewResponse,
  SessionUpdate,
} from './acp/types.js';
import {
  EVENT,
  PLACEHOLDER_BACKEND,
  isRealModelRef,
  FORM_KIND_ELICITATION,
  type FormAnswer,
  type FormField,
  type FormFieldOption,
  type FormInfo,
  type Location,
  type PermissionRequestInfo,
  type PromptBody,
  type ShellRecord,
} from './contract.js';
import { serviceDir } from './service.js';
import { historyFromReplay } from './acp-replay.js';
import type { HistoryEntry } from './acp-replay.js';
import { projectMessage, specMessageId } from './project.js';
import type { Message, TextPart, UserFileAttachment } from './contract.js';
import { BridgeState, type SessionRecord } from './state.js';
import {
  agentBindingKey,
  agentBindingLabel,
  importedVisibleId,
  normalizeVariant,
  SessionMap,
  type AgentBinding,
  type SessionMapModel,
} from './session-map.js';
import type { ChildSessionEvent } from './subagent-sessions.js';
import { PACKAGE_NAME, PACKAGE_VERSION } from './upgrade.js';
import { LocalSubagentTap, resolveAgyAppDataDir } from './local-subagent-tap.js';
import {
  AGY_ARTIFACT_PROVIDERS,
  createAgyArtifactStore,
  extractArtifactCandidatePaths,
  isAgyAgentCommand,
  isAgyAgentName,
  isArtifactWriteTool,
  resolveBrainArtifactRelPath,
  type AgyArtifactStore,
  type AgySessionBinding,
} from './agy-artifacts.js';
import { SseHub } from './sse.js';
import { AcpTranslator } from './translate/events.js';
import { buildPermissionRequestInfo } from './translate/permissions.js';

/** Reported by /api/info. Clients compare it against their own build. */
const SHELL_RESPONSE_TIMEOUT_MS = 120_000;

// The client warns when the server's version does not match its own build
// ("Server at … has version 2.0.26; this client is 2.0.30. Continuing anyway"). The
// surface we serve is the published v2 OpenAPI. The launcher passes the ACTUAL
// resolved client binary's version (v2.0.32 or v2.1.0) so the TUI's own version
// check matches; this is only the fallback for direct BridgeServer construction.
const CLIENT_VERSION_HINT = '2.1.0';

/**
 * The launch command as one readable line, for the footer when the agent never names
 * itself. Three rules, each learned from what the line looks like on screen:
 *   - a value behind a secret-looking flag (`--token`, `--api-key`, `--password`, …) is
 *     masked, since this line is on screen and in screenshots;
 *   - absolute paths are shortened to their tail, because the footer is narrow and
 *     `node /Users/me/very/deep/tree/agent.mjs` spends the whole width on one directory;
 *   - the whole thing is capped, because a long `npx …` invocation would push the layout.
 *
 * Note the client title-cases this field (`Locale.titlecase` in its footer), so `bash` will
 * read `Bash`. Passing the command verbatim is still the point: it stays a truthful
 * identifier even when its capitals are not ours to choose.
 */
export function displayAgentCommand(command: string): string {
  const secret = /^(-{1,2})?[\w-]*(token|key|apikey|secret|password|passwd|pwd|auth)[\w-]*$/i;
  const words = command
    .trim()
    .split(/\s+/)
    // `/a/b/c/agent.mjs` → `agent.mjs`; a bare word, a flag or `--k=v` is left alone.
    .map((word) => (word.startsWith('/') && !word.includes('=') ? word.slice(word.lastIndexOf('/') + 1) : word));
  const masked = words.map((word, index) => {
    const previous = words[index - 1] ?? '';
    // `--token=abc` carries its value in the same word; `--token abc` in the next one.
    const equals = word.startsWith('-') ? word.indexOf('=') : -1;
    const name = equals === -1 ? word : word.slice(0, equals);
    if (secret.test(name) && word.startsWith('-')) {
      return equals === -1 ? word : `${name}=***`;
    }
    // The word AFTER a secret flag is that flag's value — unless it is another flag.
    if (secret.test(previous) && previous.startsWith('-') && !word.startsWith('-')) return '***';
    return word;
  });
  const line = masked.join(' ');
  const LIMIT = 80;
  return line.length <= LIMIT ? line : `${line.slice(0, LIMIT - 1)}…`;
}

export interface BridgeServerOptions {
  /** Command that launches the ACP agent, `my-agent`. */
  command: string;
  /**
   * The same command as the USER typed it, when it differs from `command` (`dsh` vs the
   * `…/lib/bin.js` it resolves to).
   *
   * ★ Identity comes from this one, never from `command`. The map records which agent owns a
   * session so a later `-s` can refuse a foreign id — and that comparison is only meaningful if
   * both sides spell the agent the way the user does. Recording the resolved path is how one
   * launch became two agents (`bin.js fish` vs `dsh fish`) and `-s` refused its own session.
   * `command` stays what gets executed; this is what gets named.
   */
  typedCommand?: string;
  args?: string[];
  /** Working directory exposed to the client and passed to `session/new`. */
  directory: string;
  host?: string;
  port?: number;
  /**
   * The resolved opencode client binary's version (e.g. `2.1.0`). `/api/info`
   * reports it so the launched TUI does not warn that the server is older than
   * itself; the launcher always knows this before it starts the TUI.
   */
  clientVersion?: string;
  /** Extra env for the agent process. */
  env?: Record<string, string | undefined>;
  /**
   * An existing the backend session to continue instead of creating one: the
   * AGENT's own id (a UUID), translated from what the user typed by the
   * launcher via the session map. This is what `session/load` is asked for.
   */
  resumeSession?: string;
  /**
   * The id the user TYPED for `--session` (the visible `ses_…`). The TUI is
   * launched with this id and asks for it, so the pre-created session must be
   * keyed by it too — otherwise the TUI's request misses the record, falls to
   * the adoption path, and a SECOND agent process loads the same backend
   * session. Measured: with the translated UUID as the pre-created record's
   * id, dsh (one writer per session) refused the second load and the TUI opened
   * an empty conversation wearing a title this bridge had marked as not-resumed.
   */
  resumeVisibleSessionId?: string;
  /**
   * `-c`/`--continue`: the launcher wants the NEWEST conversation, imported via
   * session/list. With this set the pre-created record does NOT eagerly spawn
   * an agent: two concurrent agent processes on one workspace measured as a
   * refused load (dsh: one writer per workspace — the eager shell's session/new
   * plus the adopted conversation's session/load = "Internal error" twice, then
   * a blank "resumed" conversation). The empty record still exists for the
   * routes that need one; nothing spawns until the user actually prompts it.
   */
  continueMode?: boolean;
  /**
   * Why `-c` had nothing to continue, so the fallback can name the cause instead
   * of leaving a directory title looking like a continuation that lost its
   * history. `no-list` is a CAPABILITY gap (the agent has no `session/list`).
   */
  continueModeReason?: 'no-list' | 'nothing' | 'failed';
  /**
   * Eagerly bring up the FIRST agent session (and with it the model catalog the
   * agent advertises) instead of waiting for the first prompt. Set by the
   * wrapped-subcommand bridge: `oc-acp-client models -- <agent>` has no
   * prompt coming — nobody would ever start the agent — and `models` answers
   * from the catalog, so without this the answer is the `acp/default`
   * placeholder no matter which agent is attached. The TUI never sets this:
   * its sessions are per-tab and start on the first message.
   */
  eagerCatalog?: boolean;
  /**
   * Base URL of a running `opencode serve` whose web UI this bridge should serve from its own
   * origin. Unset means no page at all — the default, because a person running the TUI did not ask
   * for a browser UI on their port. See `docs/WEB-UI.md`.
   */
  webProxy?: string;
  /**
   * Resolve the web-UI helper on first use, instead of naming one up front.
   *
   * ★ Lazy because the helper is a second `opencode serve` (~150 MB measured) and most runs never
   * open a browser. The first `GET /` is the signal that somebody wants the page; nothing pays for
   * it before that. The daemon does not start the helper itself — the service owns it — so this
   * is a resolver rather than a URL, keeping the whole feature "ask the parent".
   */
  webProxyResolver?: () => Promise<string | undefined>;
  /**
   * Resolve the helper for the LOCAL (fs/PTY/config) routes. Independent of the page: a TUI run
   * does not serve a page but still needs the helper for files. `webProxyResolver` is tried first
   * when both exist.
   */
  fsProxyResolver?: () => Promise<string | undefined>;
  /**
   * Password the web UI must present. Required whenever `webProxy` is set: the page is a URL a
   * person bookmarks, and everything reachable through it can drive the agent.
   */
  webPassword?: string;
  /**
   * Secret behind the session cookie (default: created once in the state directory). Kept separate
   * from `webPassword` on purpose: the cookie must survive a password rotation, or a cached page
   * keeps presenting a stale one and every request it makes answers 401 — measured on the owner's
   * host as `401 … cookie=yes` on a hard reload with a perfectly valid pairing token.
   */
  webCookieSecret?: string;
  /** `serve --cors`: allowed origins; empty means `*`. */
  corsOrigins?: string[];
  /** Override the stale active prompt retry delay (default `1_500` ms) for tests. */
  stalePromptRetryDelayMs?: number;
  /** Override the startup prefetch focus-gap window (default `1_000` ms) for tests. */
  focusGapMs?: number;
  /** Override the out-of-turn wakeup quiescence settle delay (default `300` ms) for tests. */
  outOfTurnIdleMs?: number;
  /** Override the paired `/agent` -> `/model` switch-time confirm window (default `1_500` ms) for tests. */
  pairSwitchWindowMs?: number;
  /** Enable fork-only passive read-only local `transcript.jsonl` subagent tap (`--bridge-local-tap`). */
  localSubagentTap?: boolean;
  /** Override Antigravity `appDataDir` for `localSubagentTap` (defaults to `--app-data-dir` or `~/.gemini/antigravity-cli`). */
  localSubagentTapDir?: string;
  /** Override poll interval (ms) for `localSubagentTap` in tests. */
  localSubagentTapPollMs?: number;
  /** Override Antigravity `appDataDir` for `/api/experimental/artifacts` (also enables artifacts in tests). */
  agyArtifactsDir?: string;
  onLog?: (line: string) => void;
}

interface PendingPermission {
  sessionId: string;
  requestId: string;
  request: RequestPermissionRequest;
  info: PermissionRequestInfo;
  resolve: (answer: RequestPermissionResponse) => void;
}

/** One form the TUI is showing, and the elicitation waiting behind it. */
interface PendingForm {
  form: FormInfo;
  resolve: (answer: ElicitationResponse) => void;
}

interface ReadLoadWaiter {
  sessionId: string;
  wake: () => void;
}

interface ModeModelTransition {
  prevMode: string;
  nextMode: string;
  prevModel: SessionMapModel;
  nextModel: SessionMapModel;
}

export class BridgeServer {
  private readonly state = new BridgeState();
  /**
   * The most recently PROMPTED session's visible id. The single strongest signal
   * about "which conversation did the user actually use this run", because the
   * bridge sets it itself at the top of the prompt handler. Undefined until the
   * user actually sends a message.
   *
   * Read through `promptedSessionId()` — deliberately in memory, not over HTTP:
   * the exit epilogue reads it while shutting down, and a fetch at that moment
   * raced the listener closing (measured: the line kept the TUI's native one).
   */
  private lastPromptedSessionId: string | undefined;
  /**
   * The most recently VIEWED session's visible id: set by `POST /api/session/:id/view`
   * and by the singular `GET /api/session/:id`.
   *
   * Wider than "prompted" on purpose. Resuming a session and leaving without
   * typing never reaches the prompt path, and keying the exit epilogue off
   * prompts alone made the bridge fall back to the TUI's native
   * `opencode -s <visible id>` line — which names neither this product nor an id
   * the native daemon knows. It ranks BELOW the user's own `--session`/`-c`
   * intent, though: with several restored tabs the client hydrates each one in
   * turn, so this can end up naming a tab the user never opened.
   */
  private lastViewedSessionId: string | undefined;
  private foregroundSessionId: string | undefined;
  private readonly startupViewedIds = new Set<string>();
  private readonly hub: SseHub;
  private readonly agents = new Map<string, AcpClient>();
  /**
   * One ACP connection per (command, args) — the agent program, not the tab.
   *
   * ACP sessions are independent on one connection (dsh's `acp` profile ships this shape: one
   * stdio connection, many session tabs), and a whole agent process per tab is what
   * made every new tab pay a cold start. Sessions still keep their own catalog
   * (`AcpClient` tracks config per session id) and their own translator; only the
   * process is shared.
   */
  private readonly pools = new Map<string, AcpClient>();
  /** Clients whose pooled `initialize()` has answered successfully. */
  private readonly initializedAgents = new WeakSet<AcpClient>();
  /**
   * Initialization promise per pooled agent program. The pool is shared by every session of the
   * same agent, and it is inserted BEFORE `initialize()` resolves so two tabs cannot spawn two
   * agents. A second tab must therefore wait for this promise before reading capabilities:
   * otherwise it sees the default `loadSession: false` and concludes "this agent cannot reopen an
   * existing session" while the first tab is still initializing (measured after a service
   * restart: the selected tab got that notice, the other tab loaded 974 replay updates).
   */
  private readonly poolReady = new Map<string, Promise<unknown>>();
  /**
   * The transcript load a *read* is currently waiting on. See the `/message` route:
   * single-flight (one at a time) so workspace-locking backends (e.g. dsh) never see
   * concurrent `session/load` calls. A concurrent `/message` read for another unloaded
   * tab waits for this slot to clear and then loads its own transcript rather than
   * returning `200 []`, because opencode's `createSync()` permanently caches any HTTP
   * 200 response and will not re-read on tab switch.
   */
  private readLoad: { sessionId: string; startedAt: number; done: Promise<void> } | null = null;
  private readLoadGrant: ReadLoadWaiter | null = null;
  private readonly readLoadWaiters: ReadLoadWaiter[] = [];
  private static readonly OUT_OF_TURN_IDLE_MS = 300;
  private readonly loadingNoticesEmitted = new Set<string>();
  /** Visible session IDs currently running `createAgentSession()` (through config reconcile). */
  private readonly creatingSessions = new Set<string>();
  private readonly loadingNoticeTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * `record\0agent session` pairs whose foreign updates were already reported.
   *
   * One pooled `AcpClient` serves every record of one agent program, so a record with no binding
   * sees other sessions' frames. Dropping them must be said out loud (the repo's "never degrade
   * silently" rule), but a whole `session/load` replay is thousands of frames — so the line is
   * emitted once per pair, which is enough to explain the tab.
   */
  private readonly foreignUpdatesReported = new Set<string>();
  private readonly outOfTurnTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly startedAtMs = Date.now();
  private localSubagentTapEnabled = false;
  private localTap: LocalSubagentTap | null = null;
  private closing = false;
  /**
   * The session the client is looking at, for the model catalog.
   *
   * `/api/model` carries only `location[directory]` — no session id — yet the catalog must
   * be the one of the tab's OWN agent: two tabs may be bound to dsh and to opencode, and
   * offering dsh's models on the opencode tab means every pick is rejected by the agent.
   * A tab switch makes the client read that session (mount sync); the startup tab
   * prefetch reads many sessions in one burst. So a read only moves the focus when it
   * arrives after a quiet gap — the visible mount comes first at connect, the prefetch
   * lands inside the same second and is ignored — while a human tab switch always does.
   */
  private focus: { id: string; at: number } | undefined;
  /**
   * Which agent each record's translator is already listening to. Needed because a
   * translator can exist BEFORE an agent does (a turn that failed to start still has
   * to render its own failure), and the listener must be wired exactly once per
   * agent — not once per translator.
   */
  /** Which `AcpClient` each session's translator is currently wired to. */
  private readonly wiredTranslators = new Map<string, AcpClient>();
  /** Single connection-level `'update'` / `'child'` router per `AcpClient` (avoids O(N) listener leaks). */
  private readonly agentRouters = new Map<
    AcpClient,
    {
      onUpdate: (sessionId: string, update: SessionUpdate) => void;
      onChild: (rootSessionId: string, event: ChildSessionEvent) => void;
    }
  >();
  /** O(1) index from ACP session id -> `SessionRecord` for pooled router & permission/elicitation dispatch. */
  private readonly acpRecords = new Map<string, SessionRecord>();
  /** Child sessions actively driven by `opencode/session/child_update` (suppress out-of-turn idle timers). */
  private readonly activeChildTurns = new Set<string>();
  /** Connection-level log/exit listeners wired once per AcpClient instance (pooled or unpooled). */
  private readonly loggedAgents = new WeakSet<AcpClient>();
  /** Per-directory SSE catalog/command fingerprints to suppress redundant invalidations. */
  private readonly lastModelFingerprints = new Map<string, string>();
  private readonly lastAgentFingerprints = new Map<string, string>();
  private readonly lastCommandFingerprints = new Map<string, string>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  /** Forms the TUI is showing and the agent is still waiting on, by form id. */
  private readonly pendingForms = new Map<string, PendingForm>();
  /** Active switch-time "Confirm model change" FormPrompt per session id. */
  private readonly pendingSwitchConfirms = new Map<
    string,
    {
      formId: string;
      nextModel: SessionMapModel;
      superseded: boolean;
      promise: Promise<'keep' | 'switch' | 'cancel' | 'superseded'>;
    }
  >();
  /** Serialized empty-inbox turn-end config reconciliation promises per session id. */
  private readonly pendingTurnEndFlush = new Map<string, Promise<void>>();
  private readonly mcpStatusCache = new Map<string, { expires: number; value: McpServerLike[] }>();
  private server: http.Server | null = null;
  /** Set by `listen()`; `ServerInfo.urls` reports it back to the client. */
  private listenUrl = '';
  private readonly log: (line: string) => void;
  private readonly clientVersion: string;

  /**
   * The helper's base URL once resolved. `undefined` = not asked yet; `null` = asked and unavailable
   * (so a broken helper does not cost a service round trip on every asset).
   */
  private resolvedWebProxy: string | null | undefined;
  /** Upgraded PTY sockets, so `close()` does not wait on a terminal that is still open. */
  private readonly upgradeSockets = new Set<import('node:stream').Duplex>();

  constructor(readonly options: BridgeServerOptions) {
    // ★ Normalise the workspace once, at the boundary. On Windows a caller can pass
    // `C:/Users/...` (Git Bash's `mktemp`, a config file, a hand-typed path) while Node's own APIs
    // and the opencode web page speak `C:\\Users\\...`; the page keys its project list by exact
    // string, so the two spellings never match and it renders an EMPTY main area while every request
    // succeeds. Measured: `/api/location` answered `C:/Users/poet/...`, the page asked
    // `/api/session` and never `/api/project`, and `<main>` stayed empty.
    //
    // `realpathSync` both canonicalises separators and resolves symlinks; a path it cannot resolve
    // (an agent workspace that does not exist yet) keeps its own spelling, which is the honest
    // fallback — inventing a normalisation for a path we cannot verify would be worse.
    this.options = { ...options, directory: normaliseSeparators(options.directory) };
    this.localSubagentTapEnabled = Boolean(options.localSubagentTap);
    this.clientVersion = options.clientVersion ?? CLIENT_VERSION_HINT;
    this.sessionMap = new SessionMap((line) => this.log(line));
    this.projectRegistryPath = join(
      dirname(this.sessionMap.path),
      'projects',
      `${createHash('sha256')
        .update(agentBindingKey(this.agentBinding()))
        .digest('hex')
        .slice(0, 16)}.json`,
    );
    this.hub = new SseHub();
    this.log = options.onLog ?? ((line) => process.stderr.write(`${line}\n`));
  }

  get location(): Location {
    // No `workspaceID`. The client keys every location-scoped catalog by
    // `JSON.stringify([directory, workspaceID])`, and it asks with no workspace
    // (`?location[directory]=...`), so an invented id publishes the catalog under
    // one key and looks it up under another — every list then reads as empty.
    // Omitting it keeps both sides on `[directory, null]`.
    return {
      directory: this.options.directory,
      project: {
        id: this.projectId,
        directory: this.options.directory,
        canonical: this.options.directory,
      },
    };
  }

  /**
   * Stable id for the project we serve. Not a workspace: see `location`.
   * Lazy because class field initialisers run before the constructor assigns
   * `options`.
   */
  private get projectId(): string {
    // ★ `projectIdFor`, not a hash of the raw string. The raw hash and `projectIdFor` disagreed for
    // the SAME workspace whenever the two spellings of a path differ — on macOS `/var/...` is
    // `/private/var/...`, so this getter produced `proj_d94b…` while `/api/project` answered
    // `proj_f4e4…` for the identical directory. A client that takes `location.project.id` and
    // looks for that project in `/api/project` finds nothing, and then never asks for sessions:
    // measured on opencode desktop, whose sidebar stayed empty while the bridge served fine.
    return projectIdFor(this.options.directory);
  }

  /**
   * The agent command this bridge was launched with — the default owner for new sessions.
   *
   * ACP never says which agent owns a session (`session/resume`/`load` just take an id), so a
   * remembered tab from another backend would otherwise be resumed into whatever agent this
   * run launched: measured, a session created with `opencode acp` reopened under `dsh` gave an
   * empty tab with nothing on screen explaining why. The session map records the binding, and
   * a restored tab is reattached with ITS agent instead.
   */
  /**
   * Directories the client explicitly opened as projects. The web UI's "Add project" resolves a
   * directory through `GET /api/location` and then refreshes `/api/project`; a directory with no
   * session is otherwise invisible here, so the picker closed with no new row. Persist per agent
   * under the session-map directory; the project id is derived from the canonical path.
   */
  private rememberedProjectDirectories(): Set<string> {
    if (this.projectRegistryDirectories) return this.projectRegistryDirectories;
    const directories = new Set<string>();
    try {
      if (existsSync(this.projectRegistryPath)) {
        const parsed = JSON.parse(readFileSync(this.projectRegistryPath, 'utf8')) as {
          directories?: unknown;
        };
        if (Array.isArray(parsed.directories)) {
          for (const directory of parsed.directories) {
            if (typeof directory === 'string' && directory.length > 0) directories.add(directory);
          }
        }
      }
    } catch (error) {
      this.log(`[bridge] could not read the project registry: ${String(error)}`);
    }
    this.projectRegistryDirectories = directories;
    return directories;
  }

  private rememberProjectDirectory(directory: string): void {
    let canonical: string;
    try {
      const info = statSync(directory);
      if (!info.isDirectory()) return;
      canonical = canonicalPath(directory);
    } catch {
      return;
    }
    const directories = this.rememberedProjectDirectories();
    if (directories.has(canonical)) return;
    directories.add(canonical);
    try {
      mkdirSync(dirname(this.projectRegistryPath), { recursive: true });
      const temporary = `${this.projectRegistryPath}.${process.pid}.tmp`;
      writeFileSync(
        temporary,
        `${JSON.stringify({ directories: [...directories].sort() }, null, 2)}\n`,
        { mode: 0o600 },
      );
      renameSync(temporary, this.projectRegistryPath);
      this.log(`[bridge] remembered project directory ${canonical}`);
    } catch (error) {
      this.log(`[bridge] could not persist the project registry: ${String(error)}`);
    }
  }

  private agentBinding(): AgentBinding {
    return {
      command: this.options.typedCommand ?? this.options.command,
      args: this.options.args ?? [],
    };
  }

  async listen(): Promise<{ host: string; port: number }> {
    const host = this.options.host ?? '127.0.0.1';
    this.server = http.createServer((req, res) => {
      void this.handle(req, res).catch((err) => {
        this.log(`[bridge] request failed: ${String(err)}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'content-type': 'application/json' });
        }
        res.end(JSON.stringify({ error: String(err) }));
      });
    });
    // ★ The terminal's live channel is a WebSocket (`GET /api/pty/{id}/connect`), which the normal
    // request handler never sees: Node hands it to an `upgrade` listener. It is proxied to the same
    // helper, with the same Origin allowlist; the helper validates the single-use token that the
    // client fetched through our authenticated HTTP surface.
    this.server.on('upgrade', (req, socket, head) => {
      void this.proxyUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => this.server!.listen(this.options.port ?? 0, host, resolve));
    if (this.options.eagerCatalog) {
      // Wrapped-subcommand mode: no prompt will ever arrive, so the agent (and
      // its catalog) must come up now. Errors are the honest empty answer: the
      // health route still serves, `models` then lists the placeholder.
      void this.ensureAgent(this.ensureSession()).catch((err) => {
        this.log(`[bridge] eager catalog failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    const address = this.server.address();
    const port = typeof address === 'object' && address ? address.port : (this.options.port ?? 0);
    this.listenUrl = `http://${host}:${port}`;
    return { host, port };
  }

  /** Where this server is reachable, for `ServerInfo.urls`. */
  private url(): string {
    return this.listenUrl;
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const socket of this.upgradeSockets) socket.destroy();
    this.upgradeSockets.clear();
    this.localTap?.close();
    this.localTap = null;
    for (const timer of this.loadingNoticeTimers.values()) clearTimeout(timer);
    this.loadingNoticeTimers.clear();
    this.loadingNoticesEmitted.clear();
    this.creatingSessions.clear();
    for (const timer of this.outOfTurnTimers.values()) clearTimeout(timer);
    this.outOfTurnTimers.clear();
    this.hub.closeAll();
    while (this.readLoadWaiters.length > 0) {
      this.readLoadWaiters.shift()?.wake();
    }
    for (const shell of [...this.shells.values()]) this.killShell(shell);
    // One connection may back several sessions: dispose each pool once.
    // ★ In PARALLEL, because `dispose()` waits up to 3 s for a child that ignores SIGTERM before
    // it resorts to SIGKILL. Serially, a bridge holding N such agents cost N × 3 s on every close —
    // and that is exactly what made an `afterEach` in `tests/server.test.ts` blow a 20 s hook
    // timeout under the full suite's load, on a test that had passed three minutes earlier.
    // Nothing here depends on the order: the pools are independent connections, and each
    // connection's router is detached first so a disposal cannot re-enter the bridge.
    await Promise.all(
      [...this.pools.values()].map((agent) => {
        this.detachAgentRouter(agent);
        return agent.dispose();
      }),
    );
    this.pools.clear();
    this.poolReady.clear();
    this.agents.clear();
    this.wiredTranslators.clear();
    this.acpRecords.clear();
    await new Promise<void>((resolve) => {
      if (!this.server) return resolve();
      const server = this.server;
      server.close(() => resolve());
      // ★ Do not wait for connections that will never end on their own.
      //
      // `close()` only calls back once every socket is gone, and a client can hold a keep-alive
      // connection — or an SSE stream it never closed — for as long as it likes. Measured as a
      // teardown that blew a 20 s hook timeout in `tests/server.test.ts` under the full suite's
      // load, on a test whose body had run in 0.4 s. Closing the sockets makes teardown a function
      // of what the bridge owns, not of what its clients do.
      server.closeAllConnections?.();
    });
  }

  // ---------------------------------------------------------------- routing

  /**
   * Whether the borrowed local opencode helper really advertises persistent terminals. The
   * bridge itself has no ACP terminal surface, so without a helper the answer is false; with
   * one, mirror its /api/info capability so v2.6 TUI does not enable a terminal it cannot use.
   */
  private async persistentPtyAvailable(): Promise<boolean> {
    const helper = await this.webProxyBase();
    if (!helper) return false;
    const now = Date.now();
    if (this.persistentPtyCache && this.persistentPtyCache.base === helper && now - this.persistentPtyCache.at < 30_000) {
      return this.persistentPtyCache.value;
    }
    let value = false;
    try {
      const target = new URL('/api/info', helper);
      const authorization = BridgeServer.helperAuthorization(target);
      target.username = '';
      target.password = '';
      const response = await fetch(target, {
        ...(authorization ? { headers: { authorization } } : {}),
        signal: AbortSignal.timeout(2000),
      });
      if (response.ok) {
        const info = (await response.json()) as { capabilities?: { persistentPty?: unknown } };
        value = info.capabilities?.persistentPty === true;
      }
    } catch {
      value = false;
    }
    this.persistentPtyCache = { base: helper, value, at: now };
    return value;
  }

  /**
   * The secret behind the session cookie. Created once in the bridge's state directory, so the cookie
   * OUTLIVES a password rotation — which is the difference between "reload works" and the measured
   * `401 … cookie=yes` after a hard reload with a stale cookie.
   */
  private cookieSecret(): string {
    if (this.options.webCookieSecret) return this.options.webCookieSecret;
    try {
      const path = join(serviceDir(), 'web-secret');
      // ★ `existsSync` first: reading a file that is not there throws ENOENT, and the old `try`
      // swallowed that into the per-process fallback — so the secret was never written and every
      // restart invalidated every cookie, which is the very bug this change exists to remove.
      if (existsSync(path)) {
        const existing = readFileSync(path, 'utf8').trim();
        if (existing.length >= 32) return existing;
      }
      const fresh = randomBytes(32).toString('hex');
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, fresh, { mode: 0o600 });
      return fresh;
    } catch {
      // A read-only state dir must not take the page down: a per-process secret still works for the
      // life of this bridge, it simply does not survive a restart.
      this.fallbackCookieSecret ??= randomBytes(32).toString('hex');
      return this.fallbackCookieSecret;
    }
  }
  private fallbackCookieSecret?: string;
  /** Short-lived browser pairing codes for /api/pair -> /auth/connect/:code. */
  private readonly pairingCodes = new Map<string, { expiresAt: number; consumed: boolean }>();
  /** Cache of the helper's own persistentPty capability (null = not probed). */
  private persistentPtyCache: { base: string; value: boolean; at: number } | null = null;

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    // opencode v2.1-v2.6 browser pairing: POST /api/pair issues a code, and this GET redeems it.
    // A browser navigation receives a bridge cookie and is redirected to the Rune pair hash; a
    // JSON request consumes the code and receives the pairing token. The same response works for
    // older v2.1-v2.5 Web UI (which ignores the hash and uses the cookie) and v2.6 Rune (which
    // redeems the code from the hash and stores the token). Do not route this through the
    // password gate: the code itself is the credential, and the page must be reachable before
    // the browser has a cookie.
    if (path.startsWith('/auth/connect/') && method === 'GET') {
      const code = decodeURIComponent(path.slice('/auth/connect/'.length));
      const entry = this.pairingCodes.get(code);
      const valid = entry !== undefined && !entry.consumed && entry.expiresAt > Date.now();
      const browser = (req.headers.accept ?? '').includes('text/html');
      if (browser) {
        if (!valid) {
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          res.end('This pairing link expired or was already used. Run `oc-acp-client pair` to get a new one.\n');
          return;
        }
        // Keep the code unconsumed for Rune's JSON redeem below; set the cookie for legacy pages.
        if (this.options.webPassword) {
          res.setHeader('set-cookie', authCookieHeader(req, cookieValue(this.cookieSecret())));
        }
        res.writeHead(302, { location: `/#pair=${encodeURIComponent(code)}`, 'cache-control': 'no-store' });
        res.end();
        return;
      }
      if (!valid || !this.options.webPassword) {
        res.writeHead(401, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ _tag: 'UnauthorizedError', message: 'Pairing link expired or already used' }));
        return;
      }
      entry!.consumed = true;
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ token: pairingToken(this.cookieSecret()) }));
      return;
    }
    // ★ The body is read AFTER the local-file/PTY proxy decision below: a proxied request must
    // reach the helper as the bytes the client sent (a file write is not always JSON, and reading
    // it as JSON here would consume the stream and could reject it).
    //
    // Trace every request. Without this the only visible traffic is *unhandled*
    // routes, which makes "the client did nothing" indistinguishable from "the
    // client called something we handled". Set OPENCODE_ACP_CLIENT_TRACE=0 to quiet it.
    if (process.env.OPENCODE_ACP_CLIENT_TRACE !== '0') {
      const qs = url.search && url.search !== '?' ? ` ${url.search}` : '';
      this.log(`[http] ${method} ${path}${qs}`);
    }

    // ★ A pairing link signs the browser in for one request; this hands it a cookie so the page's
    // own `/api/*` fetches (and anything it opens next) do not re-prompt. Set before routing, so the
    // page and the API both benefit.
    if (this.options.webPassword && url.searchParams.has('auth_token') && passwordAccepted(req, this.options.webPassword)) {
      res.setHeader(
        'set-cookie',
        authCookieHeader(req, cookieValue(this.cookieSecret())),
      );
      // ★ Say it out loud. In the owner's report — "typing the token URL works, a hard reload does
      // not" — the decisive question is whether the answer to the token navigation actually carried
      // `Set-Cookie`; with the service worker in play the navigation can be served from cache and
      // never reach us at all. A line here separates "we did not mint it" from "the browser dropped
      // it", which no amount of guessing at the client can.
      this.log(`[web] minted the session cookie for ${req.socket.remoteAddress ?? '?'} (${method} ${path})`);
    }

    // ★ The origin is an ALLOWLIST (upstream's `server/src/cors.ts`): the desktop renderer,
    // localhost/127.0.0.1, the tauri origins, opencode.ai, and whatever `--cors` names. NOT `*`:
    // a wildcard would let any site the user visits read this API, and for a password-less loopback
    // bridge act through it. A disallowed origin is a cross-site request and gets 403 — this also
    // covers the PTY WebSocket upgrade, which never passes through the password gate.
    const requestOrigin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    const corsOrigins = this.options.corsOrigins;
    if (!isAllowedRequestOrigin(requestOrigin, req.headers.host, corsOrigins)) {
      this.log(`[bridge] refused a cross-site request from ${requestOrigin} (${method} ${path})`);
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          _tag: 'ForbiddenError',
          message: 'Cross-site requests to the API are not allowed',
          error: 'cross-site request refused',
        }),
      );
      return;
    }
    if (requestOrigin && isAllowedCorsOrigin(requestOrigin, corsOrigins)) {
      res.setHeader('access-control-allow-origin', requestOrigin);
      res.setHeader('vary', 'origin');
      res.setHeader('access-control-allow-credentials', 'true');
      res.setHeader('access-control-allow-methods', 'GET,POST,PATCH,PUT,DELETE,OPTIONS');
      res.setHeader(
        'access-control-allow-headers',
        (req.headers['access-control-request-headers'] as string | undefined) ?? 'authorization, content-type',
      );
      if (method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
    } else if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    // ★★ The password guards `/api/*`, not just the page.
    //
    // Measured: with `--hostname 0.0.0.0` and a password set, a request from ANOTHER machine got
    // `200` from `/api/info` with no credentials — the check existed only inside `serveWebUi`, which
    // `/api/*` never reaches. So the page asked to sign in while the API behind it answered anyone:
    // the agent's whole execution surface was open to the network, and only the HTML was locked.
    //
    // Static assets stay public (the page must be able to paint its own sign-in screen), which is
    // the rule `docs/WEB-UI.md` §4.2 already states; it is only the implementation that disagreed.
    if (
      passwordRequiredFor({
        path,
        ...(this.options.webPassword ? { password: this.options.webPassword } : {}),
        ...(req.socket.remoteAddress ? { remoteAddress: req.socket.remoteAddress } : {}),
      })
    ) {
      if (!credentialAccepted(req, this.options.webPassword!, this.cookieSecret()) && !cookieMatches(req, this.cookieSecret())) {
        // ★ Say WHICH credential was missing, without ever printing one. "no password" could not
        // distinguish "the browser sent nothing" from "it sent a cookie the browser then replaced"
        // — and that difference is the whole question when a token link 401s.
        const presented = req.headers.cookie ?? '';
        const hasOurs = presented.split(';').some((part) => part.trim().startsWith(`${AUTH_COOKIE}=`));
        const said = {
          // `stale` = a cookie we recognise by name but cannot verify with the current secret, which
          // is what "minted before the secret existed / for another secret" looks like.
          cookie: !presented ? 'no' : cookieMatches(req, this.cookieSecret()) ? 'ok' : hasOurs ? 'stale' : 'other',
          referer: typeof req.headers.referer === 'string' ? (/auth_token=/.test(req.headers.referer) ? 'token' : 'plain') : 'none',
          basic: req.headers.authorization ? 'yes' : 'no',
          query: (req.url ?? '').includes('auth_token=') ? 'yes' : 'no',
        };
        this.log(
          `[web] 401 ${method} ${path} (no password from ${req.socket.remoteAddress ?? '?'}; ` +
            `query=${said.query} cookie=${said.cookie} referer=${said.referer} basic=${said.basic})`,
        );
        // ★ No `WWW-Authenticate`. A browser turns a `401` that carries a Basic challenge into a
        // native account/password dialog, and the token link then looks broken even though it is
        // valid — measured twice on the owner's page: the navigation with `?auth_token=` answered
        // 200 and set the cookie, but a service-worker-cached sub-request replayed an older 401 and
        // the dialog appeared. Without the challenge the browser shows the body instead, and the
        // page's own error state is what the user sees. `Authorization: Basic` is still ACCEPTED
        // (scripts use it); it is simply not advertised.
        // ★ A cookie can be STALE: it was minted for a password this bridge no longer has (the
        // password rotated on an earlier restart), and because the page came from the service
        // worker's cache it never received the fresh `Set-Cookie`. Measured: `cookie=yes` on a 401,
        // with the link's token valid — the browser was presenting an old value. Clearing it here
        // makes the next click on the pairing link self-heal instead of 401ing until the user finds
        // the site data by hand.
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (hasOurs) {
          headers['set-cookie'] = `${AUTH_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`;
        }
        res.writeHead(401, headers);
        res.end(
          JSON.stringify({
            _tag: 'UnauthorizedError',
            message: 'Authentication required',
            error: 'authentication required',
          }),
        );
        return;
      }
      if (this.options.webPassword && !cookieMatches(req, this.cookieSecret())) {
        res.setHeader('set-cookie', authCookieHeader(req, cookieValue(this.cookieSecret())));
      }
    }

    // ★ Local-machine surfaces that are NOT about the agent — files, terminals and shells — are
    // served by the real `opencode serve` this bridge already borrows for the web page. They are
    // directory-scoped (`location[directory]`) and stateless as far as this product is concerned,
    // so a proxy is honest: the filesystem and the shell belong to the machine, not to our session
    // store. Everything agent-scoped (`/api/session*`, `/api/project`, models, permissions, MCP) is
    // deliberately NOT proxied — it would answer from opencode's own state instead of ours.
    if (BridgeServer.isLocalProxyRoute(path)) {
      const helper = await this.webProxyBase();
      if (!helper) {
        // No native filesystem exists in this product any more: fs/PTY are the helper's. Say so
        // plainly instead of silently falling back to a second implementation.
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              type: 'ServiceUnavailable',
              message: 'the local opencode helper (opencode serve) is not running; fs/PTY need it',
            },
          }),
        );
        return;
      }
      await this.proxyLocal(req, res, helper);
      return;
    }

    // ★ Shared machine-local capabilities (reference search and websearch) may be proxied to the
    // helper. opencode's own configuration state (config/plugins/MCP) is deliberately NOT in this
    // family: it must stay the bridge's synthetic/agent-derived answer, never the helper's state.
    // In a `desktop --root` sandbox the helper shares the sandbox config directory, but only
    // these public capabilities are proxied; config/plugin/MCP routes stay native above.
    if (this.isSandboxConfigRoute(path, method)) {
      const helper = await this.webProxyBase();
      if (helper) {
        await this.proxyLocal(req, res, helper);
        return;
      }
      // No helper: fall through to the native/empty answers below.
    }

    const body = method === 'POST' || method === 'PATCH' ? await readJson(req) : undefined;
    const json = (data: unknown, status = 200): void => {
      if (process.env.OPENCODE_ACP_CLIENT_TRACE !== '0') this.log(`[http] -> ${status} ${method} ${path}`);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    const noContent = (): void => {
      if (process.env.OPENCODE_ACP_CLIENT_TRACE !== '0') this.log(`[http] -> 204 ${method} ${path}`);
      res.writeHead(204);
      res.end();
    };
    // The spec's envelope carries `Location.PublicRef`, which is `{directory}`
    // and nothing else (`additionalProperties: false`). The rich location — with
    // `project` — belongs to `/api/location`, whose schema is `Location.PublicInfo`.
    // The desktop is multi-workspace: it asks with `?location[directory]=<path>`, and
    // it filters payloads by the directory they carry. Stamping every envelope with
    // the bridge's own directory therefore made the agent and model lists, though
    // populated, count as belonging to another workspace — the composer then refused
    // with "select an agent and a model". Answer for the directory that was asked
    // about; fall back to ours when the client asks for nothing (the TUI does that).
    const asked = new URL(req.url ?? '/', 'http://localhost').searchParams.get('location[directory]');
    const envelopeDirectory = asked && asked.length > 0 ? asked : this.location.directory;
    const located = (data: unknown): void =>
      json({ location: { directory: envelopeDirectory }, data });

    // ── events ────────────────────────────────────────────────────────────
    if (path === '/api/event' && method === 'GET') {
      const response = this.hub.connect({
        lastEventId: req.headers['last-event-id'] as string | undefined,
      });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      const reader = response.body!.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(Buffer.from(value));
      }
      res.end();
      return;
    }

    // ── sessions ──────────────────────────────────────────────────────────
    if (path === '/api/session' && method === 'GET') {
      this.ensureSession(asked);
      const askedParentId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('parentID');
      // `GET /api/session` deliberately serves `state ∪ SessionMap` only and never
      // auto-adopts unpaired `session/list` entries (some agents return internal/private
      // conversations). Users opt in via `oc-acp-client session sync -- <agent>`.
      // ★ The query the client sends is part of the contract, not decoration. This route
      // used to answer with every session it held whatever was asked, which is invisible
      // while there is one session per workspace and wrong as soon as there are more: the
      // TUI opens its list with `parentID=null&archived=false`, so anything without those
      // filters would start listing subagent sessions and archived ones among the
      // conversations. Semantics follow the published store
      // (`packages/core/src/session/store.ts`, `SessionStore.list`).
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
      // ★ The list is map ∪ state, not state alone.
      //
      // The bridge only materialises a session when something loads it (a TUI tab, a resume, a
      // prompt), so a fresh bridge listed ONE session while `session list` showed three — measured
      // on the owner's machine after a restart: `/api/session` answered the charon session only.
      // Native opencode's server owns its database, so its list is complete; ours has to say what it
      // REMEMBERS, and the agent-side load happens when a row is opened — an implementation detail
      // the user should not have to perceive, so these rows carry no "unloaded" marker.
      const known = new Set(this.state.all().map((r) => r.session.id));
      const binding = this.agentBinding();
      const remembered = this.sessionMap
        .entries()
        .filter(
          ([id, entry]) =>
            !known.has(id) &&
            entry.agent !== undefined &&
            agentBindingKey(entry.agent) === agentBindingKey(binding),
        )
        .map(([id, entry]) => ({
          id,
          title: entry.title ?? id,
          location: { directory: entry.directory ?? this.options.directory },
          model: { id: 'default', providerID: PLACEHOLDER_BACKEND },
          time: { created: entry.createdAt ?? entry.updatedAt, updated: entry.updatedAt },
        }));
      const listed = [
        ...this.state.all().map((r) =>
          r.session.model
            ? r.session
            : { ...r.session, model: { id: 'default', providerID: PLACEHOLDER_BACKEND } },
        ),
        ...remembered,
      ];
      json({
        location: this.location,
        // ★ Every row carries a `model`, even before one is known.
        //
        // `Session.Info.model` is a required reference, and clients decode it without a guard —
        // docs/DESKTOP.md records the desktop failing on a row that lacked one. The bridge knows a
        // real model only after the agent's catalog arrives; until then `/api/model` serves the
        // placeholder, so a row that names the same placeholder resolves against the same catalog
        // instead of being the one shape a client cannot read. `adoptCatalogModels()` replaces it
        // as soon as the agent says what it is really using (the placeholder is not a "real model",
        // so adoption still happens).
        data: sessionListQuery(
          listed.filter((row) => {
            // ★ The web UI asks each PROJECT for its own sessions
            // (`?location[directory]=<path>`), and answering with every session made every
            // project show every conversation — measured on the owner's page: the metabase
            // conversation appeared under all three projects. Native opencode owns one database
            // and scopes the answer per location, so we filter the same way: canonical compare,
            // because the client and the map spell a path differently (a trailing slash, a
            // symlinked prefix). No parameter = the whole list, which is what the TUI asks for.
            // ★ The web UI asks a project with a PLAIN `directory` query
            // (`?limit=114&order=desc&parentID=null&directory=%2Fhome%2F…`), measured on the
            // owner's page — not the `location[directory]` the desktop uses. Both spellings
            // mean the same thing here; missing the plain one is why the first fix changed
            // nothing on screen.
            const asked = query.get('location[directory]') ?? query.get('directory');
            if (!asked) return true;
            const directory = row.location?.directory;
            return typeof directory === 'string' && canonicalPath(directory) === canonicalPath(asked);
          }),
          query,
        ),
        cursor: {},
      });
      return;
    }
    if (path === '/api/session' && method === 'POST') {
      // The client sends the workspace in the BODY here (`SessionCreateInput.location`),
      // unlike the `?location[directory]=` most GETs carry. After a first-screen `/cd`
      // this is how a new session lands in the switched-to directory; ignoring it made
      // the agent run in the bridge's own directory while the UI showed the new one.
      const bodyDirectory = (
        (body as { location?: { directory?: unknown } } | undefined)?.location
      )?.directory;
      const directory =
        typeof bodyDirectory === 'string' && bodyDirectory.length > 0
          ? bodyDirectory
          : envelopeDirectory;
      const sessionLocation = {
        directory,
        project: { id: projectIdFor(directory), directory, canonical: directory },
      };
      const createdTitle = titleFrom(body);
      const requestedId = sessionIdFrom(body);
      const requestedAgent = typeof (body as { agent?: unknown } | undefined)?.agent === 'string'
        ? (body as { agent: string }).agent
        : undefined;
      const requestedModel = parseRequestedModel(body);
      // ★ Adopt the pre-created shell instead of leaving a duplicate. Without this a fresh
      // TUI conversation ended with TWO sessions (an empty one titled after the directory)
      // and TWO agent processes: the shell's, warmed for the catalog, and the new record's
      // first turn. Reusing it keeps one session and one agent, and the catalog it already
      // fetched stays valid.
      const shell = this.state
        .all()
        .find(
          (candidate) =>
            candidate.precreated === true &&
            candidate.messages.length === 0 &&
            !candidate.busy &&
            canonicalPath(candidate.directory ?? this.options.directory) === canonicalPath(directory),
        );
      if (shell) {
        const oldId = shell.session.id;
        const adoptId = requestedId ?? oldId;
        // Compare IDS, not objects: `state.rekey` mutates and returns the same record, so
        // `record !== shell` was false and the per-session maps (agent, translator) stayed
        // keyed by the old id — the first prompt then found no agent, spawned a second one
        // and re-ran the resume branch ("cannot resume … Starting a NEW conversation"),
        // which is exactly the duplicate this was meant to remove.
        const adopted = adoptId === oldId ? shell : this.state.rekey(oldId, adoptId);
        if (adopted) {
          shell.precreated = false;
          if (adoptId !== oldId) this.rekeySession(oldId, adoptId, adopted);
          if (createdTitle) {
            adopted.session.title = createdTitle;
            adopted.titleFromUser = true;
          }
          adopted.session.time = { ...adopted.session.time, updated: Date.now() };
          adopted.timeSynthesized = false;
          adopted.session.location = { ...adopted.session.location, directory };
          adopted.session.directory = directory;
          adopted.session.projectID = projectIdFor(directory);
          await this.withMutedConfigUpdates(adopted.session.id, async () => {
            if (requestedModel && this.canAcceptRequestedModel(adopted, requestedModel)) {
              this.setSessionModel(adopted, requestedModel);
              adopted.pendingVariant = requestedModel.variant;
              const attached = this.agents.get(adopted.session.id);
              if (attached && adopted.acpSessionId) {
                await this.reconcileSessionModel(adopted, attached, adopted.acpSessionId);
                await this.reconcileSessionVariant(adopted, attached, adopted.acpSessionId);
              }
            }
            if (requestedAgent) {
              await this.applyRequestedMode(adopted, requestedAgent, {
                emitSelected: false,
                failOnUnsupported: false,
              });
            } else if (!adopted.session.agent) {
              const initialMode =
                this.sessionMap.modeFor(adopted.session.id) ?? this.defaultModeFor(adopted);
              if (initialMode) adopted.session.agent = initialMode;
            }
          });
          // Creating a session is a deliberate tab switch, not a startup prefetch read:
          // make it the focus, so the model catalog the client asks for next is THIS
          // session's agent (the one the user launched), not whichever restored tab the
          // client happened to read first.
          this.promoteForeground(adopted.session.id);
          json({ location: this.location, data: adopted.session });
          return;
        }
      }
      const record = this.state.createSession(sessionLocation, createdTitle, requestedId);
      // A title the client asked for at creation is the user's, not a default.
      if (createdTitle) record.titleFromUser = true;
      // Remember whose workspace this is: the agent must run *there*, not in the
      // bridge's own directory — and the session object must say the same, because
      // the footer and the sidebar read `session.location.directory`.
      record.directory = directory;
      if (requestedModel && this.canAcceptRequestedModel(record, requestedModel)) {
        this.setSessionModel(record, requestedModel);
        record.pendingVariant = requestedModel.variant;
      } else {
        // Seed the session's model from the catalog *only* when it is a real one. The
        // pre-ACP catalog is a single placeholder (`acp/default`); storing that as the session's
        // model made the assistant card's footer render `acp/unknown` — the card looks the
        // message's model up in the catalog and falls back to `${providerID}/${id}` when it is
        // absent, which a placeholder can never match. A session created before the agent reports
        // its models now stays unset and is backfilled by `adoptCatalogModels` below.
        // This ACP session's own catalog, never another session's: one process drives
        // one agent, but each ACP session advertises its own config options. The
        // global catalog is only the same agent's pre-spawn fallback.
        let catalog = this.modelCatalog(record).models[0] as { providerID?: string; modelID?: string } | undefined;
        if (!catalog || !this.isRealModel(catalog as Record<string, unknown>)) {
          // A session created after startup: its own agent may not be spawned yet, but
          // one client drives one agent, so the global catalog is the same agent's.
          const fallback = this.defaultModel();
          if (fallback) catalog = { providerID: fallback.providerID, modelID: fallback.modelID };
        }
        if (catalog?.providerID && catalog.modelID && this.isRealModel(catalog as Record<string, unknown>)) {
          this.setSessionModel(record, { providerID: catalog.providerID, modelID: catalog.modelID });
        }
      }
      if (requestedAgent) {
        await this.applyRequestedMode(record, requestedAgent, {
          emitSelected: false,
          failOnUnsupported: false,
        });
      } else {
        const initialMode =
          this.sessionMap.modeFor(record.session.id) ?? this.defaultModeFor(record);
        if (initialMode) record.session.agent = initialMode;
      }
      this.hub.emit({
        type: EVENT.sessionCreated,
        // `sessionID` *and* `session`: the client's store keys off
        // `event.data.sessionID` (and syncs whatever it finds there), so sending
        // only `session` makes it ask for `GET /api/session/undefined` — which is
        // exactly what the real TUI did before this was fixed.
        data: { sessionID: record.session.id, session: record.session },
        location: this.location,
      });
      this.promoteForeground(record.session.id);
      // The envelope carries the session's own directory, not the query's: a desktop
      // client filters payloads by the directory they carry, and the session we just
      // built belongs to `directory`, which the body may have named differently.
      json({ location: { directory }, data: record.session });
      return;
    }
    // The TUI only enables its composer on a *session route* (`!session` guards
    // everywhere in packages/tui). It does not create one on submit, so the
    // bridge guarantees at least one session exists and reports it as active.
    if (path === '/api/session/active' && method === 'GET') {
      // A MAP of sessionId -> status, but only the sessions that are actually
      // running. The client hydrates with
      // `Object.keys(active).map((id) => [id, "running"])` — it never reads the
      // values — so listing idle sessions marks them all as running and the TUI
      // shows a permanent spinner with "esc interrupt".
      //
      // The key set must therefore be exactly the running sessions; an idle
      // bridge answers `{}`.
      this.ensureSession(asked);
      // The value is `SessionActive` = `{type: "running"}`; only the *key set*
      // matters to the client, but the spec is explicit about the value shape.
      const statuses: Record<string, { type: string }> = {};
      for (const record of this.state.all()) {
        if (record.busy) statuses[record.session.id] = { type: 'running' };
      }
      json({ location: this.location, data: statuses });
      return;
    }

    // MUST precede the generic session match below: `/api/session/:id` accepts
    // any trailing path, so it would swallow `/permission/:requestID/reply` and
    // answer 204 without ever resolving the pending ACP request — the approval
    // dialog then hangs forever.
    const permissionMatch = /^\/api\/session\/([^/]+)\/permission\/([^/]+)\/reply$/.exec(path);
    if (permissionMatch && method === 'POST') {
      const permSessionId = decodeURIComponent(permissionMatch[1]!);
      const answered = this.replyPermission(
        permSessionId,
        decodeURIComponent(permissionMatch[2]!),
        body,
      );
      // 404 for an unknown request: the terminal answer the TUI needs to recover instead of
      // sitting on a dialog it believes it answered.
      if (!answered) {
        json({ error: 'permission request not found' }, 404);
        return;
      }
      if (this.state.get(permSessionId)) this.promoteForeground(permSessionId);
      noContent();
      return;
    }

    // Literal `/api/session/<word>` routes. These are NOT session ids, so they
    // have to be answered before the generic `:id` match below or they resolve
    // to a 404 and the caller dereferences undefined — `/stats` crashed the TUI
    // with exactly that.
    // The TUI calls the `experimental/` spelling, which is not in the SDK types
    // at all — only the real request log shows it. Accept both.
    if ((path === '/api/session/stats' || path === '/api/experimental/session/stats') && method === 'GET') {
      located(this.emptyStats());
      return;
    }
    if (path === '/api/session/import' && method === 'POST') {
      noContent();
      return;
    }

    // `session.wait` lives under /api/experimental/session/:id/wait, so the plain session
    // matcher below would miss it and the generic fallback would answer 200 with an array —
    // a status the client does not accept for this route. Route it through the same session
    // handler so it can wait on the record and answer the declared 204.
    // `session.export` lives under /api/experimental/session/:id/export — `/copy` and
    // `/export` fetch the whole transcript through it. Routed through the session handler
    // so it can serve the merged view instead of the generic array fallback (an array made
    // the client dereference `transcript.info` on an Array and fail every copy).
    const assetMatch = /^\/api\/experimental\/session\/([^/]+)\/asset$/.exec(path);
    if (assetMatch && method === 'GET') {
      json({
        location: { directory: envelopeDirectory },
        data: [],
        counts: { image: 0, video: 0, audio: 0, document: 0 },
        cursor: { next: null },
      });
      return;
    }

    const exportMatch = /^\/api\/experimental\/session\/([^/]+)\/export$/.exec(path);
    if (exportMatch && method === 'GET') {
      await this.handleSessionRoute(
        req,
        res,
        method,
        decodeURIComponent(exportMatch[1]!),
        '/export',
        body,
        json,
        located,
        noContent,
      );
      return;
    }

    const waitMatch = /^\/api\/experimental\/session\/([^/]+)\/wait$/.exec(path);
    if (waitMatch && method === 'POST') {
      await this.handleSessionRoute(
        req,
        res,
        method,
        decodeURIComponent(waitMatch[1]!),
        '/wait',
        body,
        json,
        located,
        noContent,
      );
      return;
    }

    const sessionMatch = /^\/api\/session\/([^/]+)(\/.*)?$/.exec(path);
    if (sessionMatch) {
      const sessionId = decodeURIComponent(sessionMatch[1]!);
      const rest = sessionMatch[2] ?? '';
      await this.handleSessionRoute(req, res, method, sessionId, rest, body, json, located, noContent);
      return;
    }

    // ── permissions / forms (list) ─────────────────────────────────────────
    if (path === '/api/permission/request' && method === 'GET') {
      located([...this.pendingPermissions.values()].map((p) => p.info));
      return;
    }
    // Pending forms, location-wide. This is the route the TUI polls for a form
    // that is not owned by a session (`session.selected.form.list("global")`),
    // and the one `form.request.list` resolves to.
    if (path === '/api/form/request' && method === 'GET') {
      located([...this.pendingForms.values()].map((pending) => pending.form));
      return;
    }
    // The TUI polls this alongside the permission queue; an empty list is a
    // truthful "nothing to ask you right now".
    if (path === '/api/form' && method === 'GET') {
      located([...this.pendingForms.values()].map((pending) => pending.form));
      return;
    }

    // ── server identity ───────────────────────────────────────────────────
    // The client refuses to attach without this: `server-connection.resolve`
    // treats a non-200 here as fatal, so it is the first thing it asks for.
    // BARE, like /api/location: the client reads `version` at the top level and
    // warns `Server … has version undefined` if it is wrapped in the envelope.
    // Browser pairing API used by opencode v2.6's /pair dialog (and v2.1-v2.5's Pair UI).
    // A code is short-lived and single-use; the browser redeems it through /auth/connect/:code.
    if (path === '/api/pair' && method === 'POST') {
      while (this.pairingCodes.size > 100) {
        const oldest = this.pairingCodes.keys().next().value;
        if (oldest === undefined) break;
        this.pairingCodes.delete(oldest);
      }
      const code = randomBytes(16).toString('base64url');
      const expiresIn = 300;
      this.pairingCodes.set(code, { expiresAt: Date.now() + expiresIn * 1000, consumed: false });
      json({ code, expires_in: expiresIn });
      return;
    }

    if (path === '/api/info') {
      // `ServerInfo`: version, pid, urls and paths are required, and the schema
      // forbids extras — so no `healthy` here, however tempting.
      json({
        version: this.clientVersion,
        pid: process.pid,
        urls: [this.url()],
        paths: { tmp: tmpdir() },
        capabilities: { persistentPty: await this.persistentPtyAvailable() },
        bridge: {
          name: PACKAGE_NAME,
          version: PACKAGE_VERSION,
        },
        // ★ A registered superset (see scripts/check-openapi.py's ALLOWED table). The launcher
        // needs it at TUI exit, and in service mode this process is the only one that knows.
        ...this.epilogueIds(),
      });
      return;
    }

    // v2.0.0's `/pair` screen reads this one and calls `urls.some(...)` on it — we
    // did not serve the route, so our shape-correct empty envelope (`[]`, no
    // `urls`) made the client throw `TypeError: undefined is not an object
    // (evaluating 'V.urls.some')` and crash (measured by running the whole gate
    // against 2.0.0). The schema is `{urls: string[]}`; `/api/info` already has
    // the same field.
    if (path === '/api/server') {
      json({ urls: [this.url()] });
      return;
    }

    // v2.2.0's TUI reads the location's Console budgets on startup (it renders usage
    // alerts from them). ACP says nothing about a Console, so the honest answer is the
    // declared `data: null` ("no limits known here") — not the catch-all empty array,
    // which is the wrong shape for `UsageLimits.Info | null` and logged as unhandled.
    if (path === '/api/experimental/usage/limits') {
      located(null);
      return;
    }

    // The health probe the *desktop* app gates "Add server" on. opencode split
    // this out of `/api/info` after 2.0.27 — current source has no `/api/info` at
    // all — so a bridge that serves only one of them is incompatible with half the
    // clients. Both are served, and the probe only checks `healthy === true` and
    // that `version` is a string.
    if (path === '/api/health') {
      json({ healthy: true, version: this.clientVersion, pid: process.pid });
      return;
    }

    // ── boot routes: the client will not start without these ───────────────
    // Values are intentionally minimal but well-formed (see the module note).
    if (path === '/path') {
      json({
        home: process.env.HOME ?? '',
        state: this.options.directory,
        config: this.options.directory,
        worktree: this.options.directory,
        directory: this.options.directory,
      });
      return;
    }
    if (path === '/config/providers') {
      json({ providers: {}, default: {} });
      return;
    }
    if (path === '/config' || path === '/mcp' || path === '/provider/auth' || path === '/session/status') {
      json({});
      return;
    }
    if (path === '/provider') {
      json({ all: [], default: {}, connected: [] });
      return;
    }
    if (path === '/experimental/capabilities') {
      json({ backgroundSubagents: false });
      return;
    }
    if (path === '/experimental/console') {
      json({ consoleManagedProviders: [], switchableOrgCount: 0 });
      return;
    }
    if (
      ['/agent', '/command', '/formatter', '/lsp', '/experimental/workspace', '/experimental/workspace/status'].includes(
        path,
      )
    ) {
      json([]);
      return;
    }
    // NOTE: `/api/location` is a *bare* location, not the {location,data}
    // envelope. The client feeds `directory`/`canonical` straight into a path
    // helper, so an array here crashes it with
    // `The "to" property must be of type string, got undefined`.
    // `POST /api/location/reload` — the TUI's `/reload`. The declaration is
    // `successStatus: 204`, and the generic unknown-route fallback (200 + an array) is
    // outside the declared set, so it showed up as `UnexpectedStatus` after the
    // "Reloading configuration…" toast. This bridge holds its configuration in the
    // process arguments; there is nothing to reload, and 204 says exactly that.
    if (path === '/api/location/reload' && method === 'POST') {
      noContent();
      return;
    }
    if (path === '/api/location') {
      // The rich location for the workspace being asked about, not necessarily ours:
      // the client keys its per-workspace state off this directory. A GET is also how the web
      // UI's "Add project" registers a directory; remember it here (and only here) so the
      // immediately following `/api/project` can include a directory with no session yet.
      const dir = envelopeDirectory;
      if (method === 'GET') this.rememberProjectDirectory(dir);
      json({
        directory: dir,
        project: {
          // ★ `Location.PublicInfo.project` is its own inline object and it REQUIRES exactly
          // `id`, `directory`, `canonical` — which is why this trio stays. `worktree` and `expanded`
          // were added here by `90d3282` ("give the project routes what desktop needs"), the schema
          // has neither, and the desktop ships on its own branch, so they are gone.
          id: dir === this.location.directory ? this.location.project.id : projectIdFor(dir),
          directory: dir,
          canonical: dir,
        },
      });
      return;
    }
    if (path === '/api/plugin') {
      located([]);
      return;
    }
    if (path === '/api/vcs') {
      json({
        location: { directory: envelopeDirectory },
        data: { branch: { current: currentBranch(envelopeDirectory), default: 'main' } },
      });
      return;
    }
    // ── the `vcs` surface ────────────────────────────────────────────────
    //
    // Real `git` data for the web/desktop panels (git list, file changes, the diff tab). The TUI has
    // no git panel, so none of this was reachable before the web UI existed — and a missing route
    // reads as "no changes", which is a silent lie. Not a work tree → the spec's
    // `LocationNotFoundError`; `init` → the spec's `VcsInitNotSupportedError` (we do not create
    // repositories in a user's directory).
    if (path.startsWith('/api/vcs/')) {
      const action = path.slice('/api/vcs/'.length);
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const locationRef = { directory: envelopeDirectory };
      const locationNotFound = () => ({
        _tag: 'LocationNotFoundError' as const,
        location: locationRef,
        message: `not a git work tree: ${envelopeDirectory}`,
      });
      if (action === 'status' && method === 'GET') {
        const rows = vcsStatus(envelopeDirectory);
        if (!rows) return json(locationNotFound(), 404);
        return json({ location: locationRef, data: rows });
      }
      if (action === 'diff' && method === 'GET') {
        const mode = query.get('mode') ?? undefined;
        const base = query.get('base') ?? undefined;
        const context = Number(query.get('context') ?? '');
        // `untracked=folders` would collapse a new directory to one row; the spec's two values are
        // `files` (default) and `folders`, and we always walk to files — the panel shows files.
        const rows = vcsDiff(envelopeDirectory, { mode: mode ?? undefined, base, context });
        if (!rows) return json(locationNotFound(), 404);
        return json({ location: locationRef, data: rows });
      }
      if (action === 'branch' && method === 'GET') {
        const branches = vcsBranches(
          envelopeDirectory,
          query.get('search') ?? undefined,
          Number(query.get('limit') ?? '') || undefined,
        );
        if (!branches) return json(locationNotFound(), 404);
        return json({ location: locationRef, data: branches });
      }
      if (action === 'base' && method === 'GET') {
        const base = vcsBase(envelopeDirectory);
        if (base === undefined) return json(locationNotFound(), 404);
        return json({ location: locationRef, data: base });
      }
      if (action === 'init' && method === 'POST') {
        const provider = new URL(req.url ?? '/', 'http://localhost').searchParams.get('provider') ?? 'git';
        return json(vcsInitNotSupported(provider), 501);
      }
      // Any other verb under /api/vcs falls through to the generic unknown-route answer.
    }
    if (path === '/api/agent' && method === 'GET') {
      // The composer refuses to submit when `local.agent.current()` is empty,
      // and it does so *silently* (no toast, text stays in the box), which is
      // indistinguishable from "the bridge is broken". When the ACP agent
      // advertises `category: "mode"` config options or ACP v1 `modes`, project
      // each mode as an Agent.Info so `Shift+Tab` / `/agents` switches modes;
      // otherwise advertise a single primary agent that mirrors the ACP session.
      const focused = this.focusRecord();
      if (!this.modeOptionFor(focused)) {
        await this.ensureCatalogSession(focused, asked, 'the agent catalog');
      }
      located(this.agentCatalog(focused));
      return;
    }
    {
      const agentMatch = /^\/api\/agent\/([^/]+)$/.exec(path);
      if (agentMatch && method === 'GET') {
        const wanted = decodeURIComponent(agentMatch[1]!);
        const focused = this.focusRecord();
        if (!this.modeOptionFor(focused)) {
          await this.ensureCatalogSession(focused, asked, 'the agent catalog');
        }
        const found = this.agentCatalog(focused).find((entry) => entry['id'] === wanted);
        if (!found) {
          json({ error: `agent not found: ${wanted}` }, 404);
          return;
        }
        located(found);
        return;
      }
    }
    // ── shell (`!` mode) ──────────────────────────────────────────────────
    // The TUI creates a command here and then *polls* for its output; nothing
    // is streamed. `session.shell.started/ended` render the transcript row.
    if (path === '/api/shell' && method === 'GET') {
      // Only in-flight shells, which is what the client's live table is for and what it says:
      // "Currently running shell commands… Entries are removed once the command exits or is
      // deleted, so this only ever holds in-flight shells"
      // (packages/client/src/solid/data.ts). Its shell row derives
      // `backgroundRunning = Boolean(id && data.shell.get(id))` from this list, so listing an
      // exited shell made every reopened `!command` card spin forever. The record itself is kept
      // and stays queryable — the official viewer's final read after exit is
      // `GET /api/shell/:id/output`, which must still answer.
      located(
        [...this.shells.values()]
          .filter((sh) => sh.status === 'running')
          .map((sh) => this.shellInfo(sh)),
      );
      return;
    }
    if (path === '/api/shell' && method === 'POST') {
      const shellBody = (body ?? {}) as { command?: { command?: string; cwd?: string; timeout?: number } };
      const command = shellBody.command?.command;
      if (!command) {
        json({ error: 'shell command required' }, 400);
        return;
      }
      // The global route still announces itself. It has no session of its own — it is
      // the "run a command via the API" surface — so it uses the current session, which
      // is what it did before the session-scoped route started passing its own id. The
      // smoke suite asserts `session.shell.started` here, and it caught the regression
      // when this call stopped passing one.
      const record = this.startShell(command, shellBody.command?.cwd, this.state.all()[0]?.session.id);
      located(this.shellInfo(record));
      return;
    }
    {
      const shellMatch = /^\/api\/shell\/([^/]+)(\/output)?$/.exec(path);
      if (shellMatch) {
        const id = decodeURIComponent(shellMatch[1]!);
        const record = this.shells.get(id);
        if (!record) {
          json({ error: 'shell not found' }, 404);
          return;
        }
        if (shellMatch[2] === '/output' && method === 'GET') {
          const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
          // Shell.Output is byte-addressed in the published v2 schema. JavaScript string
          // `.length` / `.slice()` counts UTF-16 code units, so non-ASCII output made cursor
          // pagination repeat, skip or corrupt data in the official TUI viewer.
          const captured = Buffer.from(record.output, 'utf8');
          const size = captured.length;
          const rawCursor = Number(query.get('cursor') ?? '0');
          const cursor = Number.isFinite(rawCursor) && rawCursor > 0 ? Math.floor(rawCursor) : 0;
          const rawLimit = query.get('limit');
          const parsedLimit = rawLimit === null ? 64 * 1024 : Number(rawLimit);
          const limit = Number.isFinite(parsedLimit) && parsedLimit >= 0 ? Math.floor(parsedLimit) : 64 * 1024;
          if (cursor >= size) {
            json({
              location: { directory: this.location.directory },
              data: { output: '', cursor: size, size, truncated: false },
            });
            return;
          }
          const start = Math.max(0, cursor);
          const end = Math.min(size, start + limit);
          json({
            location: { directory: this.location.directory },
            data: {
              output: captured.subarray(start, end).toString('utf8'),
              cursor: end,
              size,
              truncated: false,
            },
          });
          return;
        }
        if (method === 'GET') {
          located(this.shellInfo(record));
          return;
        }
        if (method === 'DELETE') {
          this.killShell(record);
          // The official shell viewer keeps output it already captured, but a removed shell is
          // no longer queryable: list/get/output must all become 404 rather than returning a
          // misleading empty or stale record.
          this.shells.delete(id);
          noContent();
          return;
        }
      }
    }
    if (path === '/api/model' && method === 'GET') {
      // The catalog comes from the agent's config options, so a session that has been adopted but
      // not started yet has none: the answer would be the `acp/default` placeholder while the
      // transcripts already name real models. The client looks each message's model up in this
      // catalog and dereferences the result — `rows.ts` does `previous.model.providerID` on the
      // cached usage of a message whose model is absent — so a placeholder catalog plus a real
      // model in a message is a crash, not just a wrong label. Measured: the client asking `/model`
      // before `/message` produced `TypeError: undefined is not an object (evaluating
      // 'r.message.model.providerID')` on a restored session.
      //
      // Starting the agent here is what makes the two agree. It is the same lazy start the
      // transcript route already does, so it costs nothing when the catalog is already real.
      // ★ The tab in front decides whose models these are. Without this a second tab bound to
      // another agent (see the session map's `agent`) offered dsh's models while the tab was
      // opencode's, and every pick was rejected by the agent. The focus comes from the reads
      // the client makes on a tab switch; see `noteFocus`.
      const focused = this.focusRecord();
      if (this.modelCatalog(focused).models.every((m) => !this.isRealModel(m))) {
        await this.ensureCatalogSession(focused, asked, 'the model catalog');
      }
      const models = this.modelCatalog(focused).models;
      // The catalog is where a real model first becomes knowable, and the client asks for it on
      // every startup and refresh. Replayed transcripts are collected earlier — measured on the
      // restore path: `hist=1 real=none catalog=1` at read time — so a repair that only runs
      // while serving the transcript sees no real model and the card footer keeps `acp/unknown`.
      // Repairing here is idempotent, so a repeat visit costs nothing. It is deliberately *not*
      // inside modelCatalog(): that is a hot internal call, and hooking it disturbed startup.
      this.repairHistoryModels();
      // v2.2.0 added `types` ("chat" | "decision" | "image", one or many) and defaults it to
      // `chat`. Every model an ACP agent offers is a conversation model, so the honest answer
      // to any request that includes `chat` is the whole catalog; a request that asks ONLY for
      // types this bridge cannot offer gets an empty list rather than a wrong one.
      // ★ Observability for the "empty /models" report (owner, 2026-10-28): the TUI asks
      // for the catalog BEFORE it creates the new session, so the answer comes from whichever
      // session is focused — a restored one, whose catalog came from `session/load`, not from
      // `session/new`. This line says which session answered and how much it could offer, so
      // a single reproduction says whether the focused catalog was empty or the wrong one was
      // picked. It costs one log line per read and changes no behaviour.
      const realProviders = [...new Set(models.map((m) => String(m['providerID'] ?? '?')))].filter(
        (id) => id !== PLACEHOLDER_BACKEND,
      );
      this.log(
        `[bridge] /api/model: focused=${focused?.session.id ?? 'none'} ` +
          `models=${models.length} providers=${realProviders.length}` +
          `${realProviders.length ? ` (${realProviders.slice(0, 3).join(', ')}${realProviders.length > 3 ? ', …' : ''})` : models.some((m) => this.isRealModel(m)) ? ' (single provider)' : ' (placeholder only)'}` +
          ` sessions=${this.state.all().length} connected=${this.agents.size}`,
      );
      const types = new URL(req.url ?? '/', 'http://localhost').searchParams.getAll('types').flatMap((value) => value.split(','));
      const wanted = types.map((value) => value.trim()).filter((value) => value.length > 0);
      // ★ The spec says this list is "ordered by release date", and a TUI reads the FIRST row as
      //   the default when it has nothing better — measured: with ACP there is no release date at
      //   all (we send `time.released: 0` for every model, because ACP has no such field), so the
      //   order was whatever the agent advertised, and a dsh session whose own
      //   `configOptions.model` is `codemaker/deepseek-flash` DISPLAYED `deepseek-official/...`
      //   simply because that provider came first.
      //
      //   The agent's current model is the one fact we DO have about "default", so it leads. The
      //   rest keep the agent's order.
      located(wanted.length === 0 || wanted.includes('chat') ? models : []);
      return;
    }
    if (path === '/api/model/default' && method === 'GET') {
      // ★ `data` is ONE `Model.Info` or null (the spec's shape), never a list.
      //
      // Falling through to the catch-all answered `{location, data: []}` — a well-shaped envelope
      // with an EMPTY ARRAY where the schema promises an object — so the TUI got no default at all
      // and fell back to the first entry of `/api/model`. Measured with dsh: the agent's own
      // `configOptions.model` was `codemaker/deepseek-flash` (the session's `model` said so too),
      // while the TUI showed `deepseek-official/DeepSeek-V4.1-Flash` — the list's first row. Every
      // new session therefore STARTED on one model and DISPLAYED another.
      //
      // The answer is the focused session's own model when it has one (a resumed or adopted
      // session carries the agent's real choice), else the catalog's first real entry.
      // ★ This is the FIRST request the TUI makes — before any session exists — so the catalog is
      //   still the `acp/default` placeholder and every lookup below fails. `/api/model` already
      //   starts the agent for exactly this reason; without doing it here the answer is a truthful
      //   `null` that the TUI reads as "no default" and replaces with the LIST'S FIRST ROW.
      const focused = this.focusRecord();
      if (this.modelCatalog(focused).models.every((m) => !this.isRealModel(m))) {
        await this.ensureCatalogSession(focused, asked, 'the default model');
      }
      // Any session that carries a model will do: one bridge drives one agent, so they agree. The
      // order of `state.all()` is not the order sessions were touched, so "the last one" is not a
      // safe way to pick — the first with a real model is.
      const catalog = this.modelCatalog().models;
      const findEntry = (p?: string, m?: string): Record<string, unknown> | undefined =>
        p && m
          ? catalog.find(
              (model) =>
                String(model['providerID'] ?? '') === p &&
                String(model['modelID'] ?? model['id'] ?? '') === m,
            )
          : undefined;
      let entry: Record<string, unknown> | undefined;
      for (const record of this.state.all()) {
        entry = findEntry(record.model?.providerID, record.model?.modelID);
        if (entry) break;
      }
      if (!entry) {
        const fallback = this.defaultModel();
        entry = findEntry(fallback?.providerID, fallback?.modelID);
      }
      located(entry ?? null);
      return;
    }
    if (path === '/api/provider') {
      // ★ The client builds its model picker AND its DEFAULT from THIS route, not from
      //   `/api/model`: each provider carries its own `models[]`, and the first model of the first
      //   provider is what a fresh screen displays. Measured on the real TUI — reordering
      //   `/api/model` changed nothing while the footer kept naming the agent's first provider's
      //   first model (`deepseek-official`/`deepseek-flash`) even though the session's own model
      //   was `codemaker/deepseek-flash`; narrowing this route to one provider was what moved it.
      //
      //   So the same rule as `/api/model` applies here: the agent's current model leads. Its
      //   provider goes first, and inside that provider the current model goes first.
      const focused = this.focusRecord();
      if (this.modelCatalog(focused).models.every((m) => !this.isRealModel(m))) {
        await this.ensureCatalogSession(focused, asked, 'the provider catalog');
      }
      located(this.modelCatalog(focused).providers);
      return;
    }
    if (
      [
        '/api/integration',
        '/api/reference',
      ].includes(path)
    ) {
      located([]);
      return;
    }
    // `GET /api/skill` — the TUI's /skills picker. An always-empty answer made the picker
    // forever empty, so no skill could ever be attached from the TUI (the owner's report:
    // "load a skill via the slash command"). Skills are a *client-filesystem* concept —
    // ACP has no skill method — and the official server scans real directories, so this
    // scans the same roots: config `.config/opencode/skill(s)`, workspace `.opencode/skill(s)`,
    // and cross-agent `.agents/skills` + `.claude/skills` (following directory symlinks).
    // Each skill is a directory with SKILL.md (frontmatter: name, description).
    // `GET /api/command` — the palette's command list. The agent's own slash commands
    // (its ACP `available_commands_update`, dsh's being mostly skill runners) are stored
    // per session as the agent reports them; serve this location's sessions' union. The
    // agent is lazy, so a location whose session exists but has not started yet is
    // started here — the palette opens at startup, before any prompt.
    if (path === '/api/command') {
      const directory = envelopeDirectory;
      const records = this.state
        .all()
        .filter((candidate) => (candidate.directory ?? this.options.directory) === directory);
      if (records.length > 0 && !records.some((candidate) => candidate.commands)) {
        // Only start one session to discover the agent's commands — starting every remembered
        // session in the directory would replay dozens of historical sessions and race `/api/model`.
        const starter =
          records.find((candidate) => this.agents.has(candidate.session.id)) ??
          records.find((candidate) => !candidate.acpSessionId) ??
          records[0]!;
        try {
          await this.ensureAgent(starter);
        } catch (err) {
          this.log(`[bridge] could not start the agent for its commands: ${String(err)}`);
        }
        // The agent sends `available_commands_update` right after `session/new` answers,
        // which can still be in flight when ensureAgent resolves. Give it a moment.
        const deadline = Date.now() + 2000;
        while (Date.now() < deadline && !records.some((candidate) => candidate.commands)) {
          await delay(100);
        }
      }
      json({ location: { directory }, data: this.commandListForDirectory(directory) });
      return;
    }
    if (path === '/api/skill') {
      const directory = envelopeDirectory;
      const skills = discoverSkills(directory).map(({ id, name, description, path: file, content }) => ({
        id,
        name,
        ...(description ? { description } : {}),
        path: file,
        content,
      }));
      this.log(`[bridge] skills: ${skills.length} found under ${directory}`);
      json({ location: { directory }, data: skills });
      return;
    }
    // Persistent PTY list. The bridge runs no PTY, so the honest answer is an
    // empty list — the TUI then clears any stale terminal selection.
    const terminalMatch = /^\/api\/experimental\/session\/([^/]+)\/terminal$/.exec(path);
    if (terminalMatch && method === 'GET') {
      const terminalSessionId = decodeURIComponent(terminalMatch[1]!);
      if (this.state.get(terminalSessionId)) this.promoteForeground(terminalSessionId);
      located([]);
      return;
    }
    // Fork-only `/api/experimental/artifacts` endpoints for Antigravity (`agy`) brain/ & scratch/.
    const artifactNotFound = (artifactID: string): void => {
      json({ error: `artifact not found: ${artifactID}` }, 404);
    };
    if (path === '/api/experimental/artifacts/providers' && method === 'GET') {
      located(this.isAgyArtifactsEnabled() ? AGY_ARTIFACT_PROVIDERS : []);
      return;
    }
    if (path === '/api/experimental/artifacts' && method === 'GET') {
      if (!this.isAgyArtifactsEnabled()) {
        located([]);
        return;
      }
      const filterSessionId = url.searchParams.get('sessionID') ?? undefined;
      const filterProvider = url.searchParams.get('provider') ?? undefined;
      const items = await this.agyArtifactStore().list({
        ...(filterSessionId ? { sessionID: filterSessionId } : {}),
        ...(filterProvider ? { provider: filterProvider } : {}),
      });
      located(items);
      return;
    }
    const rawPathname = (req.url ?? '/').split('?')[0] ?? '/';
    const artifactViewMatch = /^\/api\/experimental\/artifacts\/([^/]+)\/view(?:\/(.*))?$/.exec(rawPathname);
    if (artifactViewMatch && method === 'GET') {
      const artifactID = decodeURIComponent(artifactViewMatch[1]!);
      const rawSubpath = artifactViewMatch[2];
      if (!this.isAgyArtifactsEnabled()) {
        artifactNotFound(artifactID);
        return;
      }
      const store = this.agyArtifactStore();
      if (rawSubpath === undefined) {
        if (!(await store.has(artifactID))) {
          artifactNotFound(artifactID);
          return;
        }
        res.writeHead(308, {
          location: `/api/experimental/artifacts/${encodeURIComponent(artifactID)}/view/${url.search}`,
        });
        res.end();
        return;
      }
      const result = await store.view(artifactID, rawSubpath);
      if (result.status === 'forbidden') {
        json({ error: 'forbidden' }, 403);
        return;
      }
      if (result.status === 'not_found') {
        artifactNotFound(artifactID);
        return;
      }
      res.writeHead(200, {
        'content-type': result.mime,
        'cache-control': 'private, no-cache',
        'content-security-policy': 'sandbox allow-scripts',
        'x-content-type-options': 'nosniff',
      });
      res.end(result.bytes);
      return;
    }
    const artifactGetMatch = /^\/api\/experimental\/artifacts\/([^/]+)$/.exec(path);
    if (artifactGetMatch && method === 'GET') {
      const artifactID = decodeURIComponent(artifactGetMatch[1]!);
      if (!this.isAgyArtifactsEnabled()) {
        artifactNotFound(artifactID);
        return;
      }
      const content = await this.agyArtifactStore().get(artifactID);
      if (!content) {
        artifactNotFound(artifactID);
        return;
      }
      located(content);
      return;
    }
    // v2.1's TUI reads the MCP list during startup (v2.0 used `/mcp`). ACP has no standard
    // agent→client MCP list, so the only truthful sources are agent-specific extensions we
    // know (currently qwen's `qwen/status/workspace/mcp`); otherwise the list is empty — never
    // the user's unrelated opencode config.
    if (path === '/api/mcp') {
      located(await this.mcpServersForDirectory(envelopeDirectory));
      return;
    }

    if (path === '/api/mcp/resource') {
      located({ resources: [], templates: [] });
      return;
    }
    if (path === '/api/config') {
      // ★ An EMPTY array is schema-valid (`Config.Entry[]`) but the desktop's new-session path reads
      // `info.model` and friends out of it, calls `.some(...)` on a field it did not find, and throws
      // `Cannot read properties of undefined (reading 'some')` — the click does nothing and the
      // renderer logs repeat it. Measured against a real `opencode serve`: its `/api/config` answers
      // the user's config DOCUMENT (`{type:"document", path, info:{model, providers, ...}}`), not an
      // empty list.
      const models = this.modelCatalog().models.filter((model) => this.isRealModel(model));
      const first = models[0];
      json([
        {
          type: 'document',
          path: join(opencodeConfigBase(), 'opencode.json'),
          info: {
            $schema: 'https://opencode.ai/config.json',
            ...(first
              ? {
                  model: {
                    providerID: String(first['providerID']),
                    model: String(first['modelID'] ?? first['id']),
                  },
                }
              : {}),
          },
        },
      ]);
      return;
    }
    if (path === '/api/config/shell') {
      // The desktop's Settings page fetches this and treats the body as an **array**
      // (`shells.reduce` / `.findIndex`). It fell through to the unknown-route handler,
      // which answers a well-formed *object* — and an object has no `.reduce`, so the
      // whole Settings screen died with `TypeError: e.shells.reduce is not a function`.
      // An empty array says "no shells discovered", which is true: we do not enumerate
      // the user's shells. Same bare-array shape as its sibling `/api/config`.
      json([]);
      return;
    }
    if (path === '/api/project/current') {
      json({ id: this.location.project.id, directory: this.options.directory });
      return;
    }
    if (path === '/api/project') {
      // ★ The client builds its sidebar from THIS list and only then asks for sessions. Answering
      // `[]` while `/api/session` happily returns sessions meant a client that trusts this route
      // showed no project, never sent `GET /api/session`, and therefore listed no conversation —
      // measured on opencode desktop, which asked for `/api/project`, `/api/location` and
      // `/api/vcs` and then stopped. Derive the list from the sessions we actually hold (plus the
      // launch directory), deduplicated by directory, in the same shape `location.project` uses.
      // ★ Every directory the map remembers, not just the ones with a session in memory.
      // The desktop keeps its own `selection.directory`; if the list it is given does not contain
      // that directory it shows NOTHING — the whole project tree, not only the missing row — even
      // though every request succeeds. Measured: the bridge answered `/api/project` with `charon`
      // alone (the only directory with a live session), the desktop was still remembering
      // `l4_benchmark` from an earlier pick, and the sidebar stayed empty until the project was
      // selected again by hand. The map has rows for every directory this agent has ever run in,
      // so it is the honest list to offer.
      const directories = new Set<string>([this.options.directory]);
      for (const record of this.state.all()) {
        if (record.directory) directories.add(record.directory);
      }
      // ★ Only rows written by THIS agent. The map is shared by every agent on the machine, and a
      // dsh workspace has no business appearing in an opencode tab's project tree — the same reason
      // a restore refuses an entry that names a different agent.
      const binding = this.agentBinding();
      for (const [, entry] of this.sessionMap.entries()) {
        if (!entry.directory) continue;
        if (entry.agent && (entry.agent.command !== binding.command || entry.agent.args.join('\u0000') !== binding.args.join('\u0000'))) {
          continue;
        }
        directories.add(entry.directory);
      }
      // A directory opened with "Add project" may have no session yet. It is remembered per agent
      // under the session-map directory, so it survives a service restart.
      for (const directory of this.rememberedProjectDirectories()) directories.add(directory);
      json(
        [...directories].sort().map((directory) => ({
          id: projectIdFor(directory),
          // ★ The published `Project` schema, and nothing else: `id`, `canonical`, `sandboxes`,
          // `time`. `directory`/`worktree`/`expanded` were added here by `90d3282` for the desktop
          // and the schema has none of them — that work ships on its own branch, so they are gone.
          // If the desktop needs them back, they arrive together with the desktop, and the spec
          // check's ALLOWED table gains an entry that says why.
          canonical: directory,
          // ★ `Project` in the published spec REQUIRES `sandboxes` (`string[]`) and `time`
          // (`{created, updated, active}`); the desktop reads them without a guard. Missing
          // `sandboxes` crashed it on startup with
          //   TypeError: Cannot read properties of undefined (reading 'some')
          //     at [as forDirectory]  — `v().find(e => … || e.sandboxes.some(…)`
          // (renderer bundle `main-*.js`, the `forDirectory` helper), and the click that follows
          // does nothing. The desktop's own type is `Partial<Project> & { worktree: string }`, so
          // TypeScript never warned; only the running app did. An ACP bridge has no sandboxes — a
          // session runs in one directory — so the honest value is an empty list.
          sandboxes: [] as string[],
          time: { created: 0, updated: 0, active: 0 },
        })),
      );
      return;
    }
    if (path === '/api/worktree') {
      if (method === 'GET') {
        // ★ A project's WORKTREES are the managed sandboxes it created; we never create any, so the
        // honest answer is an empty list. This used to answer `[{ directory: this.options.directory }]`
        // — the bridge's own directory — for EVERY project, and the web UI feeds this list into the
        // directories a project's session view covers (`projectSessionDirectories` = worktree +
        // worktrees + sandboxes). Measured on the owner's page: selecting charon-interface-optimizer
        // showed the metabase conversation, because metabase was returned as one of charon's
        // worktrees (and metabase's own view looked clean, since there the duplicate collapsed).
        json([]);
      } else noContent();
      return;
    }
    if (path === '/api/worktree/refresh') {
      noContent();
      return;
    }
    if (path === '/api/experimental/flag' && method === 'GET') {
      // The new Rust CLI probes this at startup. Return the spec's `{location,data}` envelope with
      // the UI flags this bridge actually implements: none. An empty array (the unknown-route
      // fallback) is the wrong shape; listing false is the honest answer and keeps Code Mode /
      // MCP Apps from being advertised until they can be backed by an ACP session.
      located({ full_codemode: false, mcp_apps: false });
      return;
    }
    if (path === '/api/experimental/migration/v1') {
      json({ status: 'completed' });
      return;
    }

    // Unknown: say so clearly. A 404 here is how we discover what a future
    // client build wants; silently inventing a shape would hide the gap.
    // Unknown routes still get a *well-formed* envelope: clients read
    // `.location` off these bodies unconditionally, so a bare 404 crashes them.
    // 200 + an empty payload keeps the UI alive; the log is the real signal.
    // `/api/integration/:id` has to be an **object with `connections`**, not the
    // generic array: the client does `integration.data.connections.filter(...)`, and
    // an array there is a TypeError — which the user sees as "Request failed" when
    // disconnecting a provider. Same empty-list truth, correct shape.
    if (/^\/api\/integration\/[^/]+$/.test(path) && method === 'GET') {
      located({ connections: [] });
      return;
    }
    // ★ `/api/rpc/{rpcID}/{method}` is a REAL route in the published spec ("Call a plugin RPC",
    // and a `/api/rpc` event in the v2 vocabulary) — it was falling through to the empty-array
    // default below, which is the wrong shape. `Rpc.Output` is `{output}`, so a caller that
    // destructures `.output` got `undefined` and asked again; measured: v2.3.2's
    // `opencode.goal/get` on every session switch, 44 requests in one session.
    //
    // The bridge runs no plugins, so the honest answer is "this RPC has no output" — the same
    // truth as the empty lists above, in the shape the schema declares.
    if (/^\/api\/rpc\/[^/]+\/[^/]+$/.test(path)) {
      const rpcSessionId =
        method === 'POST' && body && typeof body === 'object'
          ? (body as { input?: { sessionID?: unknown } }).input?.sessionID
          : undefined;
      if (typeof rpcSessionId === 'string' && this.state.get(rpcSessionId)) {
        this.promoteForeground(rpcSessionId);
      }
      this.log(`[bridge] ${method} ${path}: no plugin RPC is registered here (answering {output: null})`);
      json({ output: null });
      return;
    }
    // A job list is per session (`?sessionID=`), and opening it is a foreground signal for that
    // session. The bridge runs no jobs, so the honest answer is the empty list.
    if (path === '/api/experimental/job' && method === 'GET') {
      const jobSessionId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sessionID');
      if (jobSessionId && this.state.get(jobSessionId)) this.promoteForeground(jobSessionId);
      located([]);
      return;
    }
    // ★ Everything under `/api/` is OURS, always — including the routes we do not implement, which
    // answer the shaped empty envelope the clients expect. The web UI's page and assets are the
    // only things taken from elsewhere, and they live outside `/api/`. See docs/WEB-UI.md.
    // ★ Either half of the web-UI configuration turns the page on: a URL someone named, or a
    //   resolver that will ask the service for one on first use. Checking only the URL made a
    //   daemon answer `404` for the page while its resolver sat unused (measured).
    if (!path.startsWith('/api/') && (this.options.webProxy || this.options.webProxyResolver)) {
      if (path === '/sw.js') {
        // ★ Not gated and not cached. See SELF_DESTRUCT_SW: this is how a stale worker gets replaced
        // by one that unregisters itself, which is the only way a cached shell stops shadowing the
        // bridge (the owner's HAR: 55 requests, zero cookies, zero Set-Cookie, mixed 200/401).
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
        res.end(BridgeServer.SELF_DESTRUCT_SW);
        return;
      }
      await this.serveWebUi(req, res, method, path);
      return;
    }
    this.log(`[bridge] unhandled route: ${method} ${path}`);
    if (path.startsWith('/api/')) {
      located([]);
      return;
    }
    json({ error: `not implemented: ${method} ${path}` }, 404);
  }

  /**
   * Serve the web UI: the page and its assets from the configured helper, everything else from the
   * answers above.
   *
   * ★ The password rule is about WHERE the request came from, not which client it is: the TUI and
   * the desktop connect over loopback and send no credentials, and demanding one of them would
   * break every existing setup. A page on a routable port is a different matter — that is a URL a
   * person bookmarks, and everything behind it can drive the agent.
   *
   * ★ Assets stay public even when the password is required, exactly as on a real `opencode serve`:
   * the page has to paint before it can ask for one, and nothing in an asset is a secret.
   */
  /**
   * A service worker that deletes itself.
   *
   * ★ Measured from the owner's HAR (55 entries): **no request carried a cookie, no response carried
   * `Set-Cookie`, and no request carried `?auth_token=`** — yet some `/api/*` calls answered 200.
   * The only way that happens is the service worker serving a cached shell and cached API answers;
   * the token navigation never reached the bridge, so the session cookie was never minted, and the
   * 401s were the requests the worker does not cache. Re-typing the link cannot fix that, and the
   * worker's own script is behind the same password, so it cannot even update.
   *
   * So the bridge answers `/sw.js` itself, WITHOUT auth and WITHOUT caching, with a worker whose
   * whole job is `unregister()` + `caches.delete()`: the browser's update check fetches it, installs
   * it, it unregisters the registration and clears the caches, and the next navigation goes to the
   * network — where the pairing link works and mints the cookie. Nothing here serves the TUI; the
   * client has no use for a worker of ours.
   */
  private static readonly SELF_DESTRUCT_SW = [
    "self.addEventListener('install', () => { self.skipWaiting() })",
    "self.addEventListener('activate', (event) => {",
    '  event.waitUntil((async () => {',
    '    try { await self.registration.unregister() } catch (error) {}',
    '    try {',
    '      const keys = await caches.keys()',
    '      await Promise.all(keys.map((key) => caches.delete(key)))',
    '    } catch (error) {}',
    '    try {',
    '      const clients = await self.clients.matchAll({ type: "window" })',
    '      await Promise.all(clients.map((client) => client.navigate(client.url)))',
    '    } catch (error) {}',
    '  })())',
    '})',
    '',
  ].join('\n');

  /**
   * Shared machine-local capabilities that may be proxied to the helper when one is active:
   * reference search and websearch. opencode's own config/plugin/MCP state is deliberately NOT
   * proxied — those routes stay the bridge's native/ACP-derived answers.
   */
  private isSandboxConfigRoute(path: string, method: string): boolean {
    if (!process.env['OPENCODE_ACP_CLIENT_HELPER_CONFIG']) return false;
    return (
      (path === '/api/reference' && method === 'GET') ||
      (path === '/api/websearch' && method === 'POST') ||
      (path === '/api/websearch/provider' && method === 'GET')
    );
  }

  /** Paths whose state is the MACHINE, not this bridge's sessions: safe to hand to opencode's server. */
  private static isLocalProxyRoute(path: string): boolean {
    // ★ Only routes this bridge does NOT implement. `fs/list`, `fs/find` and the whole `shell`
    // surface are already ours (the TUI's file picker and `!command` run on them), so proxying them
    // would replace a working, session-aware implementation with opencode's — the regression the
    // unit tests caught immediately.
    return (
      /^\/api\/fs\/(?:read\/|list$|find$)/.test(path) ||
      /^\/api\/experimental\/fs\/(write|watch)$/.test(path) ||
      /^\/api\/(?:pty|experimental\/persistent-pty)(?:\/[^/]+(?:\/(?:connect|connect-token|snapshot))?|\/(?:handoff|shutdown))?$/.test(
        path,
      )
    );
  }

  /** The web-UI helper's base URL, resolved at most once (the page and the local routes share it). */
  private async webProxyBase(): Promise<string | undefined> {
    if (this.resolvedWebProxy === undefined) {
      if (this.options.webProxy) {
        this.resolvedWebProxy = this.options.webProxy;
        return this.resolvedWebProxy;
      }
      const resolvers = [this.options.webProxyResolver, this.options.fsProxyResolver].filter(
        (resolver): resolver is () => Promise<string | undefined> => resolver !== undefined,
      );
      let resolved: string | undefined;
      for (const resolver of resolvers) {
        try {
          resolved = await resolver();
        } catch (error) {
          this.log(`[web] could not start the local helper: ${String(error)}`);
          continue;
        }
        if (resolved) break;
      }
      this.resolvedWebProxy = resolved ?? null;
    }
    return this.resolvedWebProxy === null ? undefined : (this.resolvedWebProxy ?? this.options.webProxy);
  }

  /** Basic auth for a helper URL that carries credentials (`http://opencode:…@host:port`). */
  private static helperAuthorization(target: URL): string | undefined {
    if (!target.username) return undefined;
    const user = decodeURIComponent(target.username);
    const password = decodeURIComponent(target.password);
    return `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
  }

  /**
   * Reverse-proxy one local-machine request to the helper, streaming both ways.
   *
   * The helper is a loopback opencode server; it needs no credentials of ours and must not see the
   * client's (a bridge password is for us, not for it). Origin/Referer are dropped for the same
   * reason: the helper's own cross-site check is not meant to judge our clients.
   */
  private async proxyLocal(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    helper: string,
  ): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const target = new URL(req.url ?? '/', helper);
    const authorization = BridgeServer.helperAuthorization(target);
    target.username = '';
    target.password = '';
    const headers = new Headers();
    const drop = new Set([
      'host',
      'connection',
      'content-length',
      'transfer-encoding',
      'keep-alive',
      // ★ `fetch` decodes the upstream body but leaves `content-encoding` on the headers. Forwarding
      // it makes the TUI/browser try to decode a second time — measured in the `cd` mode: the helper
      // br-compressed `/api/fs/list` for the `/var` spelling, the TUI got plain JSON + `br`, and the
      // popup said "Could not search directories" (a BrotliDecompressionError in the pane).
      'content-encoding',
      'authorization',
      'cookie',
      'origin',
      'referer',
    ]);
    for (const [name, value] of Object.entries(req.headers)) {
      if (drop.has(name) || value === undefined) continue;
      if (Array.isArray(value)) for (const one of value) headers.append(name, one);
      else headers.set(name, value);
    }
    if (authorization) headers.set('authorization', authorization);
    let upstream: Response;
    try {
      upstream = await fetch(target, {
        method,
        headers,
        ...(method === 'GET' || method === 'HEAD'
          ? {}
          : { body: req as unknown as RequestInit['body'], duplex: 'half' } as RequestInit),
      });
    } catch (error) {
      this.log(`[local-proxy] ${method} ${req.url ?? '/'} -> ${String(error)}`);
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { type: 'BadGateway', message: 'the local server is not reachable' } }));
      return;
    }
    this.log(`[local-proxy] ${method} ${new URL(req.url ?? '/', 'http://localhost').pathname} -> ${upstream.status}`);
    if (upstream.status >= 400) {
      const detail = await upstream.clone().text().catch(() => '');
      this.log(`[local-proxy] ${method} ${req.url ?? '/'} answered ${upstream.status}: ${detail.slice(0, 300)}`);
    }
    const out: Record<string, string> = {};
    upstream.headers.forEach((value, name) => {
      if (['connection', 'transfer-encoding', 'content-length', 'keep-alive', 'content-encoding'].includes(name)) return;
      out[name] = value;
    });
    res.writeHead(upstream.status, out);
    if (!upstream.body) {
      res.end();
      return;
    }
    if (out['content-type']?.includes('text/event-stream')) res.flushHeaders();
    const stream = Readable.fromWeb(upstream.body as unknown as Parameters<typeof Readable.fromWeb>[0]);
    res.on('close', () => stream.destroy());
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  /** Proxy a PTY WebSocket upgrade to the helper; everything else is not a tunnel. */
  private async proxyUpgrade(
    req: http.IncomingMessage,
    socket: import('node:stream').Duplex,
    head: Buffer,
  ): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (!/^\/api\/(?:pty|experimental\/persistent-pty)\/[^/]+\/connect$/.test(path)) {
      socket.destroy();
      return;
    }
    if (!isAllowedRequestOrigin(req.headers.origin, req.headers.host, this.options.corsOrigins)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const helper = await this.webProxyBase();
    if (!helper) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const target = new URL(req.url ?? '/', helper);
    const authorization = BridgeServer.helperAuthorization(target);
    target.username = '';
    target.password = '';
    const headers: http.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (['host', 'authorization', 'cookie', 'content-length'].includes(name)) continue;
      headers[name] = value;
    }
    if (authorization) headers['authorization'] = authorization;
    const upstream = http.request({
      hostname: target.hostname,
      port: target.port,
      path: `${target.pathname}${target.search}`,
      method: 'GET',
      headers,
    });
    upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
      this.upgradeSockets.add(socket);
      this.upgradeSockets.add(upstreamSocket);
      const forget = (): void => {
        this.upgradeSockets.delete(socket);
        this.upgradeSockets.delete(upstreamSocket);
      };
      socket.on('close', forget);
      upstreamSocket.on('close', forget);
      const lines = ['HTTP/1.1 101 Switching Protocols'];
      for (const [name, value] of Object.entries(response.headers)) {
        if (value === undefined) continue;
        if (['connection', 'upgrade', 'transfer-encoding', 'content-length'].includes(name)) continue;
        lines.push(`${name}: ${Array.isArray(value) ? value.join(', ') : value}`);
      }
      lines.push('connection: Upgrade', 'upgrade: websocket', '', '');
      socket.write(lines.join('\r\n'));
      if (head.length > 0) upstreamSocket.write(head);
      if (upstreamHead.length > 0) socket.write(upstreamHead);
      upstreamSocket.on('error', () => socket.destroy());
      socket.on('error', () => upstreamSocket.destroy());
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
    });
    upstream.on('response', (response) => {
      socket.write(`HTTP/1.1 ${response.statusCode ?? 502} ${response.statusMessage ?? 'Bad Gateway'}\r\n\r\n`);
      response.pipe(socket);
    });
    upstream.on('error', () => {
      socket.write('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n');
      socket.destroy();
    });
    upstream.end();
  }

  private async serveWebUi(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    path: string,
  ): Promise<void> {
    // Resolve once and remember: a page load is dozens of asset requests, and the local-proxy
    // routes share the same helper. Asking the service each time would be a round trip per file for
    // an answer that only changes when the helper dies.
    const proxy = await this.webProxyBase();
    if (!proxy) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`not implemented: ${method} ${path}`);
      return;
    }
    // Only a GET (or HEAD) can paint a page; anything else is a client mistake, said plainly.
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', allow: 'GET, HEAD' });
      res.end(`${method} is not supported for the web UI\n`);
      return;
    }
    // ★ `/api/*` is answered above and never reaches here — that is enforced by the caller, and
    // re-checked because a proxy that swallows the API would silently serve opencode's sessions
    // instead of the agent's.
    if (path.startsWith('/api/')) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('internal: /api/* must never be proxied\n');
      return;
    }

    // Static assets and the SPA page are public, exactly as on a real opencode server and per
    // docs/WEB-UI.md §4.2: every `/api/*` route is already password-gated above, and a browser
    // must be able to paint its own sign-in screen / recover from a stored pairing token after a
    // reloaded `/server/<server>/session/<id>` URL.
    // Credentials in the helper URL are for `/api/*`; the page's static bytes are public, and a
    // URL with userinfo would make `fetch` reject the request.
    let staticBase = proxy;
    try {
      const stripped = new URL(proxy);
      stripped.username = '';
      stripped.password = '';
      staticBase = stripped.toString().replace(/\/$/, '');
    } catch {
      /* leave it as given */
    }
    const status = await forwardStatic(req, res, { base: staticBase });
    // One line per asset is noise; the page itself and anything that failed is worth seeing.
    if (path === '/' || path === '/index.html' || status >= 400) this.log(`[web] ${status} ${method} ${path}`);
  }

  private async handleSessionRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    method: string,
    sessionId: string,
    rest: string,
    body: unknown,
    json: (data: unknown, status?: number) => void,
    located: (data: unknown) => void,
    noContent: () => void,
  ): Promise<void> {
    let record = this.state.get(sessionId);
    // Only the session itself is adopted, never a subroute: an unknown session's
    // `/message` (or any other read) must keep answering 404, which is the registered
    // behaviour of this surface and what AGENTS.md rule 3 asks for. The client's own
    // sequence works out — it asks for the session first, which adopts it, and by the time
    // it asks for the transcript the session exists.
    // ★ `/message` is allowed to adopt as well, and ONLY for an id we can trust (a map entry, or an
    // agent-native UUID). The web UI asks for a session's history BEFORE its body — measured:
    // `GET …/message → 404`, then `GET …/:id → 200` (which adopted), and the page never re-asked, so
    // the conversation rendered empty. The TUI asks in the other order, which is why this never
    // showed there. Anything untrustworthy still answers 404 for a subroute, as before.
    const subrouteMayAdopt = rest === '/message';
    if (!record && (rest === '' || subrouteMayAdopt)) {
      // The client remembers sessions across runs — that is where a tab for a session from
      // a previous bridge comes from — and asks for it by the id it saw. A fresh bridge
      // holds no such record, and answering 404 makes the client show "Error" and drop the
      // tab. The agent may well know that session: `session/load` is the stable method for
      // exactly this, so adopt the id and let the normal resume path do the work. If the
      // agent does not know it either, the restore path says so loudly and leaves the record
      // UNBOUND (no new conversation is created here — the first prompt is what creates one,
      // which is also what a native `opencode --session <unknown-id>` does).
      if (this.deletedSessions.has(sessionId)) {
        json({ error: 'session was deleted', sessionID: sessionId }, 404);
        return;
      }
      // The map is the whole point of writing a file: the client remembers the id it was
      // shown, and the agent only answers to its own. Where we have learned the pair, use
      // it, so `session/load` can actually find the session and replay its history.
      const known = this.sessionMap.acpIdFor(sessionId);
      // ★ A map MISS is only adoptable when the id could be the AGENT's own: a UUID the
      // user copied from elsewhere (dsh's web UI shows those). Adopting anything else —
      // a bridge-minted `ses_…` whose pairing the map lost, or outright garbage the
      // client remembered ('dummy' from an old probe) — used to fabricate a record whose
      // load could only fail, and the recovery branch then started a BRAND-NEW session
      // under that id: a working, empty tab wearing a real conversation's name.
      // The owner's report — "切过去后也是空的" — is exactly that. A 404 instead is the
      // designed answer for a session nobody has: the client shows the miss and drops
      // the tab instead of pretending to resume it.
      const agentIdShaped = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        sessionId,
      );
      if (!known && !agentIdShaped) {
        this.log(
          `[bridge] refusing to adopt '${sessionId}': no map entry and not an agent-native id; answering 404`,
        );
        json({ error: 'session not found', sessionID: sessionId }, 404);
        return;
      }
      // ★ A remembered session may belong to another agent. ACP does not say so — the id is
      // all `session/resume` takes — so the map records the agent that created it, and the
      // record is bound to THAT command: reopening a tab created by `opencode acp` under a
      // `dsh` bridge spawns opencode for it (measured: handing the id to dsh gave an empty
      // tab, with nothing on screen explaining why).
      const rememberedAgent = this.sessionMap.agentFor(sessionId);
      const ownAgent = this.agentBinding();
      if (known && rememberedAgent === undefined) {
        // ★ An entry from before the `agent` field existed carries no way to know which
        // backend owns it. The first version adopted those with the launching agent, which
        // is a guess: with mixed agents in one map it resumes a dsh id into opencode and the
        // tab simply comes up empty. The owner's call (2026-10-18) is to stop guessing —
        // pre-release, a clean map is cheaper than a wrong one. Say exactly what to do.
        this.log(
          `[bridge] refusing to adopt '${sessionId}': its map entry predates the agent binding, ` +
            `so which agent owns it is unknown. Delete that entry (or the whole map at ${this.sessionMap.path}) ` +
            `or open it with the agent that created it; answering 404`,
        );
        json({ error: 'session not found', sessionID: sessionId }, 404);
        return;
      }
      const foreign =
        rememberedAgent !== undefined &&
        agentBindingKey(rememberedAgent) !== agentBindingKey(ownAgent);
      // ★ One client = one agent (owner, 2026-10-19). The old behaviour spawned the
      // session's OWN agent here, which is how a dsh launch could show an opencode tab
      // and then offer opencode's models to a new dsh session. The TUI's state is now
      // per agent, so such a tab normally never loads; this is the hard boundary for
      // anything that still asks (a `-s`, a stale tab, a hand-written map).
      if (foreign) {
        const owner = agentBindingLabel(rememberedAgent);
        const own = agentBindingLabel(ownAgent);
        this.log(
          `[bridge] refusing '${sessionId}': it belongs to '${owner}', this bridge drives '${own}' — ` +
            `launch the client with that agent instead`,
        );
        json(
          { error: `this session belongs to ${owner}; launch the client with that agent`, sessionID: sessionId },
          404,
        );
        return;
      }
      // ...and the pair's *directory*, not this bridge's launch directory. A restarted
      // bridge starts in whatever directory the user launched from, but a session the user
      // moved with /cd lives where the move put it: the map recorded it, and ignoring it
      // here made the move look temporary — the reopened tab showed (and the agent worked
      // in, via the load's cwd) the launch directory again. Same write-without-reader family
      // as the self-mapping bug: the data was durable; the reader was missing.
      const rememberedDirectory = this.sessionMap.directoryFor(sessionId);
      // ★ Same place, different spelling: the map stores whatever the client sent when it
      // created the session (`/private/var/...` on macOS), while this bridge was launched
      // with the logical one (`/var/...`) and THAT is the workspace the client is showing
      // (it learns it from `/api/project`). Reporting the map's spelling made the client
      // treat the restored session as belonging to another workspace and drop the tab —
      // measured: a restart lost the very tab it had just restored, only when the two
      // spellings differed. A session genuinely moved elsewhere (a `/cd`) resolves to a
      // different place and keeps the map's directory.
      const sessionDirectory =
        rememberedDirectory && canonicalPath(rememberedDirectory) === canonicalPath(this.options.directory)
          ? this.options.directory
          : rememberedDirectory;
      const location: Location = sessionDirectory
        ? {
            directory: sessionDirectory,
            project: {
              id: projectIdFor(sessionDirectory),
              directory: sessionDirectory,
              canonical: sessionDirectory,
            },
          }
        : this.location;
      const rememberedTitle = this.sessionMap.titleFor(sessionId);
      const rememberedTime = resolveSessionTime(undefined, this.sessionMap.timesFor(sessionId));
      record = this.state.createSession(location, rememberedTitle ?? sessionId, sessionId, rememberedTime);
      if (rememberedTitle) this.adoptStoredTitle(record, rememberedTitle);
      this.restoreRememberedSession(record, sessionId);
      if (sessionDirectory) {
        record.directory = sessionDirectory;
        this.log(`[bridge] session map: ${sessionId} lives in ${sessionDirectory}`);
      }
      this.bindAgentSessionId(record, known ?? sessionId);
      if (known) this.log(`[bridge] session map: ${sessionId} is the agent's ${known}`);
      this.log(`[bridge] adopting session ${sessionId} from the client's remembered id`);
    }
    // Still unknown: a subroute of a session nobody has, which answers 404 by design.
    if (!record) {
      json({ error: 'session not found', sessionID: sessionId }, 404);
      return;
    }
    // Track foreground vs background-prefetch reads so sequential background tab
    // prefetches cannot steal focus or block a real tab switch inside FOCUS_GAP_MS.
    this.recordSessionFocus(req.url, method, rest, record.session.id);

    // `POST /api/experimental/session/:id/wait` — the TUI calls this after an interrupt and
    // before staging an undo. The declaration is `successStatus: 204, empty: true`, and the
    // semantic is simply "return once the current turn is over", which this bridge can honour
    // from its own state. The generic unmatched-route fallback answers 200 with an array,
    // which the generated client rejects as `UnexpectedStatus`.
    if (rest === '/wait' && method === 'POST') {
      const deadline = Date.now() + 30_000;
      while (record.busy && Date.now() < deadline) await delay(100);
      noContent();
      return;
    }

    // `POST /api/session/:id/command` — a palette command the user picked (an agent
    // slash command listed by GET /api/command, or one of the built-ins).
    //
    // The ACP slash-commands contract (agentclientprotocol.com/protocol/v1/slash-commands):
    // "Commands are included as regular user messages in prompt requests … The Agent
    // recognizes the command prefix and processes it accordingly." So this is exactly
    // the prompt path with `/<name> <args>` as the text — same turn lifecycle, same
    // events, same transcript — which is also how the agent's own web UI triggers them.
    if (rest === '/command' && method === 'POST') {
      if (record.readOnlyTap) {
        json(
          {
            _tag: 'InvalidRequestError',
            message: 'subagent sessions are read-only; run commands in the parent session',
          },
          400,
        );
        return;
      }
      const body_ = (body ?? {}) as {
        name?: unknown;
        text?: unknown;
        delivery?: unknown;
        files?: unknown;
        agents?: unknown;
        skills?: unknown;
      };
      const name = body_['name'];
      if (typeof name !== 'string' || name.length === 0) {
        json({ _tag: 'InvalidRequestError', message: 'command name is required' }, 400);
        return;
      }
      const args = typeof body_['text'] === 'string' ? (body_['text'] as string) : '';
      const commandText = `/${name}${args ? ` ${args}` : ''}`;
      this.log(`[bridge] command: ${commandText}`);
      // The route declares `successStatus: 204, empty: true` — unlike POST /prompt's
      // 200-with-body. Reusing prompt()'s 200 answer made every command fail in the
      // client with `UnexpectedStatus: 200 / Failed to set up session`, and because the
      // submission "failed" the composer kept its text, which then concatenated onto the
      // next command. Same turn machinery, different success answer.
      await this.prompt(
        record,
        {
          ...((body_ as Record<string, unknown>) ?? {}),
          // The slash text IS the message; the raw `text` field was the arguments.
          text: commandText,
          parts: undefined,
        },
        json,
        located,
        true,
      );
      return;
    }
    // `POST /api/session/:id/move` — the TUI's `/cd`.
    //
    // Official semantics (packages/core/src/session/move.ts): resolve the target against the
    // session's current directory (~ expansion included), refuse anything that is not an
    // existing directory with the official messages, answer 204, and emit `session.moved`.
    // The client does the visible half by itself: its store rewrites the session's
    // location/projectID/subpath (that is what the footer and sidebar read) and inserts the
    // "↳ Moved to <dir>" row, purely from that event.
    //
    // The ACP side is a re-load, not an invention: the stable `session/load` takes `cwd`,
    // and the session id is unchanged. The agent then works out of the new directory —
    // which is the whole point of /cd, because the agent's own tool calls must follow the
    // directory the UI now claims. The re-load replays the conversation we already hold as
    // live rows, so the translator is muted for its duration: without the mute, apply()
    // would run the replay through `ensureMessage` and render the whole history twice.
    if (rest === '/move' && method === 'POST') {
      const raw = (body as { directory?: unknown } | undefined)?.directory;
      if (typeof raw !== 'string' || raw.trim().length === 0) {
        json({ _tag: 'InvalidRequestError', message: 'directory is required' }, 400);
        return;
      }
      // Mirror the official resolution: trim, expand `~`, resolve against the session's
      // current directory — the client sends the raw argument, not an absolute path.
      const value = raw.trim();
      const home = homedir();
      const expanded =
        value === '~' ? home : value.startsWith('~/') ? join(home, value.slice(2)) : value;
      const base = record.directory ?? record.session.location.directory ?? this.options.directory;
      const directory = resolve(base, expanded);
      let stat: { isDirectory: () => boolean } | undefined;
      try {
        const info = statSync(directory);
        stat = { isDirectory: () => info.isDirectory() };
      } catch {
        stat = undefined;
      }
      if (!stat) {
        json({ _tag: 'InvalidRequestError', message: `Directory does not exist: ${directory}` }, 400);
        return;
      }
      if (!stat.isDirectory()) {
        json({ _tag: 'InvalidRequestError', message: `Not a directory: ${directory}` }, 400);
        return;
      }
      // A running turn is mid-conversation with the agent; the official server queues a
      // move and lands it at the next step boundary. Our inbox only holds prompts, so the
      // honest v1 is to wait briefly for the turn to settle and refuse if it does not.
      const busyDeadline = Date.now() + 30_000;
      while (record.busy && Date.now() < busyDeadline) await delay(100);
      if (record.busy) {
        json(
          {
            _tag: 'InvalidRequestError',
            message: 'a turn is still running; wait for it to finish before changing directory',
          },
          400,
        );
        return;
      }
      // Re-establish the ACP session in the new cwd before any bridge state moves: if the
      // agent declines, nothing has changed and the refusal is the agent's own words.
      const agent = this.agents.get(record.session.id);
      if (agent && record.acpSessionId) {
        if (!agent.capabilities.loadSession) {
          json(
            {
              _tag: 'InvalidRequestError',
              message: 'this agent cannot change a session directory (no session/load capability)',
            },
            400,
          );
          return;
        }
        const activeModeBeforeMove = record.session.agent;
        const translator = this.translators.get(record.session.id);
        translator?.mute();
        try {
          await this.withMutedConfigUpdates(record.session.id, async () => {
            await agent.loadSession(record.acpSessionId!, directory);
            await this.reconcileSessionMode(record, agent, record.acpSessionId!, activeModeBeforeMove);
          });
        } catch (err) {
          const text = err instanceof Error ? err.message : String(err);
          this.log(`[bridge] /move refused by the agent: ${text}`);
          json({ _tag: 'InvalidRequestError', message: `the agent refused the move: ${text}` }, 400);
          return;
        } finally {
          translator?.unmute();
        }
      }
      const previous = record.directory ?? this.options.directory;
      record.directory = directory;
      record.session.directory = directory;
      record.session.location = {
        directory,
        workspaceID: record.session.location.workspaceID,
      };
      record.session.projectID = projectIdFor(directory);
      record.session.time = { ...record.session.time, updated: Date.now() };
      // A /cd is live activity: clear the "this time was synthesised at creation" flag so a later
      // `session/list` refresh cannot overwrite the timestamp the user's own action produced.
      // Keep #37's child-session guard: a child SessionRecord is not remembered in the map.
      record.timeSynthesized = false;
      if (!record.session.parentID && record.acpSessionId) {
        // `record.agent`, not the bridge's: a tab created by another agent keeps that agent
        // after a /cd, or the next run would reattach it with the wrong one.
        this.sessionMap.rememberBoth(
          record.session.id,
          record.acpSessionId,
          directory,
          undefined,
          record.agent ?? this.agentBinding(),
        );
        this.sessionMap.flush();
      }
      this.log(`[bridge] session moved: ${previous} -> ${directory}`);
      this.hub.emit({
        type: EVENT.sessionMoved,
        data: {
          sessionID: record.session.id,
          location: { directory },
          projectID: record.session.projectID,
          subpath: '',
        },
        location: this.location,
      });
      noContent();
      return;
    }

    // Session features the TUI offers but ACP has no method for. Each entry answers with a
    // status the route *declares*, so the client shows an ordinary toast instead of throwing
    // `UnexpectedStatus` (or, worse, accepting a 204 that silently did nothing).
    const featureRefusals: Record<
      string,
      {
        status: 400 | 409;
        tag: 'InvalidRequestError' | 'ConflictError';
        message: string;
        extra?: Record<string, unknown>;
      }
    > = {
      'POST /revert/stage': {
        status: 409,
        tag: 'ConflictError',
        message: 'session undo (/undo) is not acp supported',
        extra: { resource: 'session.revert' },
      },
      'DELETE /revert': {
        status: 409,
        tag: 'ConflictError',
        message: 'session redo (/redo) is not acp supported',
        extra: { resource: 'session.revert' },
      },
      'POST /revert/commit': {
        status: 409,
        tag: 'ConflictError',
        message: 'session undo commit (/undo) is not acp supported',
        extra: { resource: 'session.revert' },
      },
      'POST /background': {
        status: 400,
        tag: 'InvalidRequestError',
        message: 'background blocking tools (/background) are not acp supported',
      },
      'POST /synthetic': {
        status: 409,
        tag: 'ConflictError',
        message: 'editor context (/synthetic) is not acp supported',
        extra: { resource: 'session.synthetic' },
      },
      'POST /fork': {
        status: 400,
        tag: 'InvalidRequestError',
        message: 'session forking (/fork) is not acp supported',
      },
    };
    // opencode v2.6's TUI takes back an early-interrupted prompt by calling
    // interrupt({resume:true}) -> wait -> revert.stage({files:false}) -> revert.commit.
    // ACP has no general undo, but at this boundary there is no answer/tool call to
    // preserve, so the bridge can honour the narrow flow locally and emit the revert
    // events the client store already understands. Explicit /undo and file-changing
    // reverts keep the declared 409 refusal below for both v2.5 and v2.6.
    if (rest === '/revert/stage' && method === 'POST') {
      const requested = body as { messageID?: unknown; files?: unknown } | undefined;
      const messageID = typeof requested?.messageID === 'string' ? requested.messageID : undefined;
      const recentInterrupt =
        record.lastInterruptAt !== undefined && Date.now() - record.lastInterruptAt <= 30_000;
      const isEarlyTakeback = requested?.files === false && recentInterrupt && messageID !== undefined;
      if (isEarlyTakeback) {
        const index = record.messages.findIndex((message) => message.id === messageID);
        const lastUser = [...record.messages].reverse().find((message) => message.role === 'user');
        const unanswered =
          index >= 0 && lastUser?.id === messageID &&
          !record.messages.slice(index + 1).some((message) => {
            if (message.role !== 'assistant') return false;
            const parts = record.parts.get(message.id) ?? [];
            return parts.some(
              (part) => part.type === 'tool' || (part.type === 'text' && Boolean((part as { text?: string }).text?.trim())),
            );
          });
        if (unanswered) {
          record.earlyRevertBoundary = { messageID, at: Date.now() };
          this.hub.emit({
            type: EVENT.sessionRevertStaged,
            data: { sessionID: sessionId, revert: { messageID } },
            location: this.location,
          });
          located({ messageID });
          return;
        }
      }
      this.log(`[bridge] POST /revert/stage refused: session undo (/undo) is not acp supported`);
      json(
        {
          _tag: 'ConflictError',
          message: 'session undo (/undo) is not acp supported',
          resource: 'session.revert',
        },
        409,
      );
      return;
    }
    if (rest === '/revert/commit' && method === 'POST') {
      const staged = record.earlyRevertBoundary;
      if (staged) {
        const boundary = staged.messageID;
        const index = record.messages.findIndex((message) => message.id === boundary);
        if (index >= 0) {
          for (const removed of record.messages.slice(index)) {
            record.parts.delete(removed.id);
          }
          record.messages.splice(index);
        }
        record.earlyRevertBoundary = undefined;
        record.lastInterruptAt = undefined;
        this.hub.emit({
          type: EVENT.sessionRevertCommitted,
          data: { sessionID: sessionId, to: boundary },
          location: this.location,
        });
        noContent();
        return;
      }
      this.log(`[bridge] POST /revert/commit refused: session undo commit (/undo) is not acp supported`);
      json(
        {
          _tag: 'ConflictError',
          message: 'session undo commit (/undo) is not acp supported',
          resource: 'session.revert',
        },
        409,
      );
      return;
    }
    if (rest === '/revert' && method === 'DELETE' && record.earlyRevertBoundary) {
      record.earlyRevertBoundary = undefined;
      this.hub.emit({
        type: EVENT.sessionRevertCleared,
        data: { sessionID: sessionId },
        location: this.location,
      });
      noContent();
      return;
    }
    const refusal = featureRefusals[`${method} ${rest}`];
    if (refusal) {
      this.log(`[bridge] ${method} ${rest} refused: ${refusal.message}`);
      json(
        { _tag: refusal.tag, message: refusal.message, ...(refusal.extra ?? {}) },
        refusal.status,
      );
      return;
    }

    if (rest === '' && method === 'GET') {
      // ★ The client hydrates the conversation it is showing with this route, and
      // on v2.0.32 that is the ONLY per-session read a resume makes (measured: 12
      // calls for the active session, none for any other, and no /view at all —
      // the TUI stopped posting it). So it is the exit epilogue's ground truth for
      // "which conversation was on screen", which prompts alone cannot answer:
      // resume a session, type nothing, quit — and the Continue line used to
      // fall back to the TUI's native `opencode -s …`, naming neither this
      // product nor an id the native daemon knows.
      if (!record.session.parentID) this.lastViewedSessionId = sessionId;
      if (this.foregroundSessionId === undefined) this.startupViewedIds.add(sessionId);
      located(record.session);
      return;
    }
    if (rest === '' && method === 'DELETE') {
      // The client's `session.remove` requires 204 (`successStatus: 204` in the
      // generated client) and shows "Failed to delete session" otherwise, keeping the
      // tab — which is what a 404 did. Tear down in the launcher's order: stop the
      // agent, forget the translator, drop the record. No `session.deleted` event
      // exists in this surface, so the list refreshes from `/api/session`.
      const toRemove = this.collectSessionSubtree(record);
      const releases: Array<{ agent: AcpClient; acpId: string }> = [];
      for (const target of toRemove) {
        const released = this.cleanupDeletedSession(target);
        if (released) releases.push(released);
      }
      this.sessionMap.flush();

      // Pooled connections host multiple sessions in one workspace process. Only dispose
      // and evict an AcpClient once zero live sessions in `this.agents` still use it;
      // evict from `this.pools` synchronously so a subsequent session cannot borrow an
      // agent that is about to be disposed while `session/delete` is in flight.
      const liveAgents = new Set(this.agents.values());
      const agentsToDispose = new Set<AcpClient>();
      for (const { agent } of releases) {
        if (!liveAgents.has(agent)) {
          this.evictFromPool(agent);
          agentsToDispose.add(agent);
        }
      }

      // Tell the agent, then dispose — in that order, in one chain. Firing the
      // request and calling dispose() separately raced: dispose won, the client was
      // closed first, and the ACP call died with `client disposed` without the agent
      // ever hearing it. The 204 below has already been sent, so awaiting here costs
      // the client nothing. Best-effort: a failure is logged, never fatal.
      void (async () => {
        for (const { agent, acpId } of releases) {
          try {
            await agent.deleteSession(acpId);
            this.log(`[bridge] agent released session ${acpId}`);
          } catch (err) {
            this.log(`[bridge] agent could not release ${acpId}: ${String(err)}`);
          }
        }
        for (const agent of agentsToDispose) {
          await agent.dispose().catch(() => undefined);
        }
      })();
      this.log(`[bridge] deleted session ${record.session.id}`);
      noContent();
      return;
    }
    // The published spec spells this `PATCH /api/session/:id`, and the current
    // web/desktop client spells it `POST /api/session/:id/rename` with `{title}`,
    // expecting 204. We implement both, for the same reason we serve both
    // `/api/form` and `/api/form/request`: the client that exists decides.
    if ((rest === '' && method === 'PATCH') || (rest === '/rename' && method === 'POST')) {
      // Both spellings land here and do exactly the same thing; there is no
      // spelling-dependent behaviour, so nothing branches on which one it was.
      const title = titleFrom(body);
      if (title) {
        // Local only, and that is the whole feature: ACP has no client-side way to
        // set a session title — the registry (stable and unstable) has no rename or
        // title method, and `session/set_config_option` cannot carry free text.
        // Renaming in the TUI therefore works exactly as before: the record changes
        // and `session.renamed` goes out (the only event its store reads for this).
        record.session.title = title;
        // The title is the user's: the derived fallback must not replace it.
        record.titleFromUser = true;
        // A rename is a title change like any other: the map keeps the latest name, so a
        // restore shows it (the client also persists it in its own tab layout).
        this.persistTitle(record);
      } else {
        // The TUI's `/rename` with no argument means "generate a title": it POSTs an
        // empty string. There is no generator here and no ACP method for one, so say
        // so instead of answering 204 as if something had happened.
        this.log(
          '[bridge] rename: empty title ignored — the client uses this to ask for a generated title, and ACP has no title method; nothing was changed',
        );
      }
      this.hub.emit({
        type: EVENT.sessionUpdated,
        data: { session: record.session },
        location: this.location,
      });
      // `session.updated` is not in the TUI's store; the title only lands with this.
      this.hub.emit({
        type: EVENT.sessionRenamed,
        data: { sessionID: record.session.id, title: record.session.title },
        location: this.location,
      });
      // Both spellings answer 204. The published client's `session.update` (PATCH) declares
      // `successStatus: 204, empty: true`, and the older POST /rename spelling wanted the
      // same; answering 200 with the session JSON here made the very real `/rename` command
      // toast `UnexpectedStatus: 200` after a rename that had, in fact, worked — caught by
      // the first MODE=patrol run, which drove /rename for the first time this bridge ever
      // had.
      noContent();
      return;
    }
    // `!command` in the TUI. It arrives *session-scoped* — `POST /api/session/:id/shell`
    // with `{"command": "ls -la"}`, a plain string, unlike the global `/api/shell`
    // which takes `{command: {command, cwd?, timeout?}}`. We only had the global one, so
    // this fell into the unknown-session-verb handler and answered 204 as a no-op: the
    // transcript row appeared and stayed empty, which is what the owner saw with `!ls`.
    if (rest === '/shell' && method === 'POST') {
      if (record.readOnlyTap) {
        json(
          {
            _tag: 'InvalidRequestError',
            message: 'subagent sessions are read-only; run shell commands in the parent session',
          },
          400,
        );
        return;
      }
      const raw = (body ?? {}) as { id?: unknown; command?: unknown; cwd?: string };
      const command =
        typeof raw.command === 'string'
          ? raw.command
          : typeof (raw.command as { command?: unknown } | undefined)?.command === 'string'
            ? ((raw.command as { command: string }).command)
            : undefined;
      if (!command) {
        json({ error: 'shell command required' }, 400);
        return;
      }
      const shell = this.startShell(
        command,
        raw.cwd ?? record.directory ?? this.options.directory,
        record.session.id,
        typeof raw.id === 'string' ? raw.id : undefined,
      );
      shell.deferEnded = true;
      // ★ This response is the completion signal. The client's own transport says so:
      // "The HTTP response is the completion signal; session.shell resolves after the
      // command settled server-side." We used to answer immediately, while `output` was
      // still empty, and the client rendered nothing — which is exactly what `!ls`
      // looked like. Wait for the command here, with a ceiling so a long one cannot hold
      // the request open forever.
      await this.waitForShell(shell, SHELL_RESPONSE_TIMEOUT_MS);
      // `success: NoContent` in the protocol declaration, and `empty: true` in the
      // generated client: nothing reads this body. Answering 200 made the client reject
      // the call outright — `UnexpectedStatus: 200`, surfaced as "Failed to set up
      // session" — so the output travels by the two `session.shell.*` events and, for the
      // output dialog, by the cursor-paged `GET /api/shell/:id/output`.
      noContent();
      this.emitShellEnded(shell, record.session.id);
      return;
    }
    // `GET /api/experimental/session/:id/export` — `/copy` and `/export`. The client feeds
    // the result to `formatSessionTranscript(data.info, data.messages, …)` and the clipboard
    // or the file writer, so this is the one place that serves the whole transcript as a
    // single object: `SessionTransferData = {info, messages}` (messages chronologically
    // ordered, unlike `/message` which pages newest-first for the client's own reversal).
    if (rest === '/export' && method === 'GET') {
      const projection = {
        agent: record.backendName ?? this.backendName(),
        model: record.model ?? this.defaultModel(),
      };
      const live = record.messages.map((message) =>
        projectMessage(message, this.state.partsOf(record, message.id), projection),
      );
      const realModel = this.defaultModel();
      if (realModel) this.rescoreHistoryModels(record, realModel);
      const seen = new Set<string>();
      const chron: unknown[] = [];
      for (const message of [...(record.history ?? []), ...live]) {
        const id = (message as { id?: string }).id;
        if (id) {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        chron.push(message);
      }
      // The export schema is strict (`additionalProperties: false` at every level and no
      // envelope `location`), unlike the superset the /message list is allowed to carry, so
      // this is the one place the internal session is projected down to the spec's
      // Session.Info: exactly the fields the client's formatter reads.
      const info: Record<string, unknown> = {
        id: record.session.id,
        projectID: record.session.projectID,
        cost: record.session.cost,
        tokens: record.session.tokens,
        time: record.session.time,
        location: record.session.location,
      };
      if (record.session.title !== undefined) info['title'] = record.session.title;
      if (record.session.time.archived !== undefined) info['time'] = record.session.time;
      if (record.session.outcome !== undefined) info['outcome'] = record.session.outcome;
      json({ data: { info, messages: chron } });
      return;
    }
    if (rest === '/message' && method === 'GET') {
      // A session we adopted from the client's memory has an ACP id but no agent yet: the
      // agent is lazy, so its `session/load` replay has not happened and this list would be
      // empty — which is exactly what an adopted tab showed: switchable, continuable, and
      // blank. Load it first, then serve whatever the replay produced.
      //
      // ★ Await `ensureAgent` even when the agent object already exists: the guard that
      // only checked `agents.has()` raced a restore badly. The startup sequence is
      // `agents.set()` (synchronous, inside the first attempt) → initialize →
      // session/load → replay lands in record.history. A second request arriving between
      // the set and the load — exactly what the tab prefetch does in parallel on a
      // reopened client — found the half-built agent, skipped the wait, and served an
      // empty transcript. Measured twice under the full gate and once by hand: the log
      // shows `-> 200 /message` *before* `load answered`.
      //
      // ★ NEVER answer `200 []` for a session that has a transcript but has not loaded yet.
      //
      // The old shape answered an empty list when another tab held the load slot (the
      // "lazy" path), betting that switching tabs would re-read. It does not: the client's
      // `createSync()` treats any HTTP 200 as final, caches `session.message:<id> = true`
      // with whatever came back — `[]` included — and never asks again for the life of the
      // TUI. So every background tab went permanently blank, surviving even a restart
      // because the cache is keyed by session id. Reported upstream and fixed there by
      // serialising instead of answering.
      //
      // Serialising keeps the property the lazy path existed for: `session/load` is still
      // ONE at a time, so a workspace-locking backend (dsh) never sees two concurrent
      // loads. What changes is that a waiting tab now waits its turn and then gets its own
      // real transcript, instead of being handed an empty one.
      //
      // There is no race into a second concurrent load: nothing between being granted
      // the slot (`loadTranscriptWithPriority` returns) and `loadTranscript` claiming it
      // awaits.
      // (the check itself lives on the class now — the loading-notice scheduler needs it too)
      // ★ "Ready" must mean BOUND. An agent can be attached while the record has no agent session
      // (a failed restore unbinds it and leaves the agent cached so the first prompt can create in
      // it), and treating that as ready made `/message` serve an empty transcript forever — the
      // retry on the next read never ran. Unbound always means "attempt the load again" — ONLY when
      // the session actually has a bound or remembered history to load. A brand-new session
      // (`POST /api/session`) has neither, so entering `loadTranscriptWithPriority` while
      // `session/new` is still in flight falsely emitted `"Loading session history…"` and on a
      // lazy new session eagerly triggered `session/new` from a read-only `GET /message`.
      const isSessionReady = () => this.isSessionReady(record.session.id) && record.acpSessionId !== undefined;
      if (this.hasHistoryToLoad(record) && !isSessionReady()) {
        // ★ Serialize transcript loads (single-flight), never answer 200 [] while
        // another tab is loading.
        //
        // opencode v2.4.3's `createSync()` permanently caches `state.set(key, true)`
        // on any HTTP 200 response to `/message` — even `200 []` — and does NOT
        // re-read when the user later switches to that tab. Previously, answering
        // `200 []` ("lazy") during `SessionTabsProvider`'s 300ms tab prefetch
        // poisoned every background tab with an empty transcript for the lifetime
        // of the TUI whenever the visible tab's `session/load` took >300ms.
        // Serializing behind `this.readLoad` preserves strict single-flight
        // `session/load` (protecting workspace-locking backends like dsh) while
        // prioritizing the focused/viewed tab ahead of background prefetches.
        await this.loadTranscriptWithPriority(record, req, res, isSessionReady);
        if (req.destroyed || res.destroyed || res.writableEnded) return;
      }
      // History is whatever the backend replayed on `session/load` - and nothing
      // else. A backend that does not replay simply has none here, which is the
      // agreed trade for not reading its storage: resume works, the transcript
      // starts empty. `record.history` is set to [] by the load branch only.
      // Disk transcript is the prefix, the live record the suffix, both
      // oldest-first; the client asks with `order: "desc"` and calls
      // `.toReversed()` itself, so hand it newest-first. Ids do not collide
      // (history is `hist_*`, live is `msg_*`) but a turn can exist in both once
      // the backend has flushed it, so de-dupe by id.
      // Live rows go through the projector: the client reads `Session.Message.Info`
      // (typed, content inline), not our internal `{id, sessionID, role, time}`.
      // Replayed history is already in that shape (`toSessionMessage`).
      const projection = {
        agent: record.backendName ?? this.backendName(),
        model: record.model ?? this.defaultModel(),
      };
      const live = record.messages.map((message) =>
        projectMessage(message, this.state.partsOf(record, message.id), projection),
      );
      const seen = new Set<string>();
      const merged: unknown[] = [];
      // Name a real model on replayed entries before serving them. A replay is collected as soon
      // as the client asks for the transcript, while the catalog only arrives with `session/new`;
      // entries built in that window fell back to the placeholder and the card footer rendered
      // `acp/unknown`. Repairing here is safe because the catalog is ready by the time anyone
      // reads the transcript, and it is idempotent.
      const realModel = this.defaultModel();
      if (realModel) this.rescoreHistoryModels(record, realModel);
      for (const message of [...(record.history ?? []), ...live].reverse()) {
        const id = (message as { id?: string }).id;
        if (id) {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        merged.push(message);
      }
      // The client asks with `limit` (20 by default, 200 when it wants the lot)
      // and pages with the cursor handed back, so serve a page rather than the
      // whole transcript. A resumed session can hold thousands of messages, and
      // handing them all over at once is what made opening a long one slow.
      // `cursor.next` is always present - the client reads it without a guard -
      // and `null` means there is nothing older left to fetch.
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
      // `type` filters before pagination, so a cursor handed back for a filtered
      // list keeps meaning the same rows. The projection already carries `type`;
      // unknown values (a forward-compatible enum member) simply match nothing.
      const askedType = query.get('type');
      if (askedType) {
        merged.splice(
          0,
          merged.length,
          ...merged.filter((message) => (message as { type?: unknown }).type === askedType),
        );
      }
      const askedLimit = Number.parseInt(query.get('limit') ?? '', 10);
      const limit =
        Number.isFinite(askedLimit) && askedLimit > 0
          ? Math.min(askedLimit, 1000)
          : merged.length;
      const askedCursor = Number.parseInt(query.get('cursor') ?? '', 10);
      const offset = Number.isFinite(askedCursor) && askedCursor > 0 ? askedCursor : 0;
      const page = merged.slice(offset, offset + limit);
      const nextOffset = offset + page.length;
      const next = nextOffset < merged.length ? String(nextOffset) : null;
      // OPENCODE_ACP_CLIENT_MESSAGE_PROBE=1: record what this response carries, so an
      // intermittent client-side drop can be traced to the answer or not.
      // The symptom is "the newest exchange vanishes", so log its ends: how
      // many, the newest id, and whether the newest live message is included.
      if (process.env['OPENCODE_ACP_CLIENT_MESSAGE_PROBE'] === '1') {
        const newest = merged[0] as { id?: unknown } | undefined; // newest-first
        const liveNewest = record.messages[record.messages.length - 1] as
          | { id?: unknown }
          | undefined;
        const isLiveNewest = (m: unknown) =>
          (m as { id?: unknown }).id === liveNewest?.id;
        this.log(
          `[message-probe] session=${record.session.id} total=${merged.length} ` +
            `page=${page.length} offset=${offset} next=${String(next)} ` +
            `newest=${String(newest?.id)} liveNewest=${String(liveNewest?.id)} ` +
            `liveCount=${record.messages.length} histCount=${record.history?.length ?? -1} ` +
            `hasLiveNewest=${merged.some(isLiveNewest)} inPage=${page.some(isLiveNewest)}`,
        );
      }
      // The spec's `SessionMessagesResponse` is `{data, cursor}` with no location
      // sibling — dropped here, and `scripts/e2e-real-tui.sh` is what keeps that
      // honest: if the client needed it, reopening a session would render nothing.
      json({ data: page, cursor: { previous: null, next } });
      return;
    }
    if (rest.startsWith('/message/') && method === 'GET') {
      const messageId = decodeURIComponent(rest.slice('/message/'.length));
      const message = this.state.getMessage(record, messageId);
      if (message) {
        json({
          data: projectMessage(message, this.state.partsOf(record, messageId), {
            agent: record.backendName ?? this.backendName(),
            model: record.model ?? this.defaultModel(),
          }),
        });
        return;
      }
      // A replayed message: already projected when the session was loaded, and its
      // id may arrive with the `msg_` prefix the spec requires.
      const replayed = (record.history ?? []).find((entry) => {
        const id = typeof entry.id === 'string' ? entry.id : '';
        return id === messageId || specMessageId(id) === messageId;
      });
      if (replayed) {
        json({ data: replayed });
        return;
      }
      return json({ error: 'message not found' }, 404);
    }
    if (rest === '/view' && method === 'POST') {
      // The client tells the server which conversation a tab is looking at. This
      // is the exit epilogue's widest (and weakest) signal — ranked last, see
      // `epilogueSessionId` in the launcher.
      this.lastViewedSessionId = sessionId;
      const idle = Number((body as { idle?: unknown } | undefined)?.idle);
      if (!Number.isFinite(idle)) {
        json({ error: 'idle must be a finite timestamp' }, 400);
        return;
      }
      // A tab acknowledges the idle watermark it observed. Never let an older view mark a
      // newer terminal transition as seen: the official TUI derives unread state from this
      // exact comparison and retries this request on failure.
      if (record.session.time.idle === idle) {
        record.session.time = { ...record.session.time, viewed: idle };
        this.hub.emit({
          type: EVENT.sessionViewed,
          data: { sessionID: record.session.id, idle },
          location: this.location,
        });
      }
      noContent();
      return;
    }
    if (rest === '/prompt' && method === 'POST') {
      if (record.readOnlyTap) {
        json(
          {
            _tag: 'ConflictError',
            message: 'subagent sessions are read-only; steer via the parent session',
            resource: 'session.readonly',
          },
          409,
        );
        return;
      }
      await this.prompt(record, body, json, located);
      return;
    }
    // The spec names this `session.interrupt`; the older client called it
    // `/abort`. Both are served, so either spelling cancels.
    if ((rest === '/abort' || rest === '/interrupt') && method === 'POST') {
      const agent = this.agents.get(sessionId);
      // Read before cancelling: this is the spec's `interrupted` — true when a
      // running execution was actually interrupted, false for an idle no-op.
      //
      // ★ Two signals, because they are set by different layers and one can lag the other.
      //
      // `record.busy` is the translator's view: set when it emits the turn's start, cleared when
      // it closes the turns' parts. `promptsInFlight` is the server's own: added the moment the
      // prompt request is accepted, before any ACP frame has come back. A prompt that has been
      // accepted but whose first update has not arrived yet is BUSY, and answering
      // `{interrupted:false}` there tells the client nothing was running — it keeps its spinner
      // and the user sees a cancel that did nothing, although `agent.cancel()` was sent.
      // Line 3171 already consults both for the same reason.
      const interrupted = record.busy || this.promptsInFlight.has(record.session.id);
      const interruptBody = body as { resume?: unknown } | undefined;
      if (interrupted && interruptBody?.resume === true) record.lastInterruptAt = Date.now();
      // Remember the intent: the turn settles later, and by then the agent's stop
      // reason is the only other evidence of what happened. Only flag when a turn is
      // actually in flight; idle /interrupt still cancels pending forms cleanly.
      if (interrupted) record.interruptRequested = true;
      const parentRecord = record.session.parentID ? this.state.get(record.session.parentID) : undefined;
      const parentCancelling = Boolean(parentRecord?.interruptRequested);
      if (!record.readOnlyTap || (interrupted && !parentCancelling)) {
        agent?.cancel(record.acpSessionId ?? sessionId);
      }
      if (interrupted && record.acpSessionId) {
        if (record.readOnlyTap) this.localTap?.markChildInterrupted(record.acpSessionId);
        else if (!record.session.parentID) this.localTap?.markParentCancelled(record.acpSessionId);
      }
      // ACP's cancellation contract, in the order the spec states it: mark the
      // turn's unfinished tool calls cancelled, then answer everything the agent
      // is blocked on. Doing only the notification leaves a permission dialog and
      // a tool spinner waiting for an answer that no longer exists.
      const tools =
        this.translators
          .get(record.session.id)
          ?.closeOpenToolCalls(record, 'cancelled: the turn was aborted before this tool finished') ?? 0;
      const permissions = this.cancelPendingPermissions(sessionId);
      const forms = this.cancelPendingForms(sessionId);
      // NOT the shells. opencode's own server keeps them across an interrupt — its
      // `SessionExecution.interrupt` touches only the session's run fiber, and a running
      // `!command` is stopped by `DELETE /api/shell/:id` (which reports it `killed`)
      // alone. Killing them here looked helpful and was a deviation from the product we
      // adapt to: the client would then have to explain a shell that ended for a reason
      // the user never asked for.
      if (tools || permissions || forms) {
        this.log(
          `[bridge] abort: closed ${tools} tool call(s), ${permissions} permission(s), ${forms} form(s)`,
        );
      }
      if (!this.promptsInFlight.has(record.session.id) && record.busy && agent) {
        this.activeChildTurns.delete(record.session.id);
        this.clearOutOfTurnTimer(record.session.id);
        this.settleOutOfTurn(record, agent, { interrupted: true });
        if (record.session.parentID && record.acpSessionId) {
          const parentRecord = this.state.get(record.session.parentID);
          if (parentRecord) {
            const parentTranslator = this.attachTranslator(parentRecord, agent);
            parentTranslator.applyChildUpdate(
              parentRecord,
              { childSessionId: record.acpSessionId, type: 'status', status: 'interrupted' },
              record.session.id,
            );
          }
        }
      }
      // `session.interrupt` is specified as `200 {interrupted: boolean}`. Answering
      // 204 made the real TUI log an unhandled rejection (`UnexpectedStatus: 204`)
      // on every single cancel, even though the cancel itself worked.
      json({ interrupted });
      return;
    }
    if (rest === '/permission' && method === 'GET') {
      located(
        [...this.pendingPermissions.values()]
          .filter((p) => p.sessionId === sessionId)
          .map((p) => p.info),
      );
      return;
    }
    // `/api/session/:id/agent` — switch the session's active ACP mode (`category: "mode"`)
    // when the agent advertises one, or answer 204 cleanly when it exposes no mode option.
    if (rest === '/agent' && method === 'POST') {
      const wanted = typeof (body as { agent?: unknown } | undefined)?.agent === 'string'
        ? (body as { agent: string }).agent
        : undefined;
      await this.waitForTurnEndFlush(record.session.id);
      const prevMode = this.effectiveModeFor(record);
      if (wanted) this.captureTurnBaseline(record);
      const result = await this.applyRequestedMode(record, wanted, {
        emitSelected: true,
        failOnUnsupported: true,
      });
      if (result.status === 400) {
        json({ _tag: 'InvalidRequestError', message: result.message }, 400);
        return;
      }
      const nextMode = this.effectiveModeFor(record);
      if (nextMode && nextMode !== prevMode && this.hasPriorConversation(record)) {
        record.lastAgentSwitchAt = Date.now();
      }
      noContent();
      return;
    }

    // Inbox: the client admits locally and reconciles from events; these verbs
    // only mutate an already-accepted prompt.
    if (rest === '/inbox' && method === 'GET') {
      located(
        [...this.pendingInbox.values()]
          .filter((e) => e.sessionID === sessionId)
          .map((e) => {
            const created = e.createdAt ?? Date.now();
            return {
              id: e.inboxID,
              sessionID: e.sessionID,
              time: { created },
              timeCreated: created,
              type: 'user' as const,
              payload: { text: e.text },
              delivery: e.delivery,
            };
          }),
      );
      return;
    }
    {
      const inboxMatch = /^\/inbox\/([^/]+)(\/(steer|queue))?$/.exec(rest);
      if (inboxMatch) {
        const inboxID = decodeURIComponent(inboxMatch[1]!);
        const action = inboxMatch[3];
        const entry = this.pendingInbox.get(inboxID);
        if (method === 'DELETE') {
          this.pendingInbox.delete(inboxID);
          this.hub.emit({
            type: EVENT.inboxCancelled,
            data: { sessionID: sessionId, inboxID },
            location: this.location,
          });
          noContent();
          return;
        }
        // 2.0.32 spells the delivery switch `PATCH /inbox/:id {delivery}`; the
        // older clients used `POST /inbox/:id/{steer,queue}`. Both arrive here.
        const requestedDelivery =
          method === 'PATCH' && !action
            ? (body as { delivery?: unknown } | undefined)?.delivery
            : action;
        if (
          method === 'PATCH' &&
          !action &&
          requestedDelivery !== 'steer' &&
          requestedDelivery !== 'queue'
        ) {
          json({ error: 'delivery must be "steer" or "queue"' }, 400);
          return;
        }
        if ((method === 'PATCH' || method === 'POST') && requestedDelivery === 'queue') {
          if (entry) entry.delivery = 'queue';
          this.hub.emit({
            type: EVENT.inboxDeliveryChanged,
            data: { sessionID: sessionId, inboxID, delivery: 'queue' },
            location: this.location,
          });
          noContent();
          return;
        }
        if ((method === 'PATCH' || method === 'POST') && requestedDelivery === 'steer') {
          // ★ ACP cannot inject a message into a RUNNING turn, so "steer" has exactly two honest
          // outcomes: deliver it now (nothing is running) or leave it QUEUED. It used to remove the
          // entry unconditionally and then call `deliverPending`, which is a no-op while a turn is in
          // flight — the message vanished from the queue and was never sent. Measured on the owner's
          // machine: `queued prompt msg_…` → `steer msg_… (0 left)` → no `delivering queued prompt`
          // for that id, and the card sat in the transcript with no reply forever.
          if (record.busy || this.promptsInFlight.has(sessionId)) {
            if (entry) entry.delivery = 'queue';
            this.hub.emit({
              type: EVENT.inboxDeliveryChanged,
              data: { sessionID: sessionId, inboxID, delivery: 'queue' },
              location: this.location,
            });
            this.log(
              `[bridge] steer ${inboxID}: a turn is running and ACP has no mid-turn injection; ` +
                `kept queued (${this.pendingInbox.size} pending) and it will be sent when the turn ends`,
            );
            noContent();
            return;
          }
          let remaining = this.pendingInbox.size;
          if (entry) {
            entry.delivery = 'steer';
            // Keep steered entry in pendingInbox (moved to the front) so deliverPending()
            // retains it across gateAndPrepareTurn() and only dequeues once ready to run.
            const restEntries = [...this.pendingInbox.entries()].filter(([id]) => id !== inboxID);
            this.pendingInbox.clear();
            this.pendingInbox.set(inboxID, entry);
            for (const [id, item] of restEntries) this.pendingInbox.set(id, item);
            remaining = Math.max(0, this.pendingInbox.size - 1);
          }
          this.hub.emit({
            type: EVENT.inboxDeliveryChanged,
            data: { sessionID: sessionId, inboxID, delivery: 'steer' },
            location: this.location,
          });
          if (!record.readOnlyTap) {
            this.promptsInFlight.add(sessionId);
            void this.ensureAgent(record)
              .then(({ agent: ensured }) => this.deliverPending(record, ensured, { lockHeld: true }))
              .catch((err) => {
                this.promptsInFlight.delete(sessionId);
                const reason = err instanceof Error ? err.message : String(err);
                this.log(`[bridge] steer ${inboxID} failed to ensure agent: ${reason}`);
                this.emitSessionNotice(sessionId, `Could not deliver queued prompt: ${reason}`);
              });
          }
          this.log(`[bridge] steer ${inboxID} (${remaining} left)`);
          noContent();
          return;
        }
      }
    }
    // ── forms (an agent's `elicitation/create`, shown by the TUI) ──────────
    // The TUI reads this as `{data: [...]}` (not the location envelope) and
    // answers on `/form/:id/reply`; `/form/:id/cancel` is the dismiss path.
    // Registered before the generic POST fallback below, which would otherwise
    // answer 204 and leave the agent's elicitation pending forever.
    if (rest === '/form' && method === 'GET') {
      json({ data: [...this.pendingForms.values()].filter((f) => f.form.sessionID === sessionId).map((f) => f.form) });
      return;
    }
    {
      const formMatch = /^\/form\/([^/]+)(?:\/(reply|cancel|state))?$/.exec(rest);
      if (formMatch) {
        const formId = decodeURIComponent(formMatch[1]!);
        const action = formMatch[2];
        const pending = this.pendingForms.get(formId);
        if (!pending || pending.form.sessionID !== sessionId) {
          json({ error: 'form not found' }, 404);
          return;
        }
        if (action === 'reply' && method === 'POST') {
          const raw = (body ?? {}) as { answer?: unknown };
          const answer = raw.answer;
          if (!answer || typeof answer !== 'object' || Array.isArray(answer)) {
            json({ error: 'answer must be an object' }, 400);
            return;
          }
          this.settleForm(formId, { status: 'answered', answer: answer as FormAnswer });
          noContent();
          return;
        }
        if (action === 'cancel' && method === 'POST') {
          this.settleForm(formId, { status: 'cancelled' });
          noContent();
          return;
        }
        // The v2.0.28+ client's dismiss path: `DELETE /form/:fid` (spec-declared 204, an
        // optional `message` query nobody consumes). This is what Esc on a form sends —
        // unimplemented, it fell through to the generic 404, the client showed a red
        // "Error", the form never closed, and the agent's elicitation stayed pending
        // forever. The POST /cancel spelling above stays for older clients.
        if (action === undefined && method === 'DELETE') {
          this.settleForm(formId, { status: 'cancelled' });
          noContent();
          return;
        }
        if (action === 'state' && method === 'GET') {
          json({ data: { status: 'pending' } });
          return;
        }
        if (action === undefined && method === 'GET') {
          // `Form.Detail`, not `Form.Info`: the single-form read carries the
          // state, which is what the spec's schema requires here.
          json({ data: { ...pending.form, state: { status: 'pending' } } });
          return;
        }
      }
    }
    if (rest === '/diff' && method === 'GET') {
      located([]);
      return;
    }
    // ★ The client dereferences `.location.directory` on these bodies. A 404
    // (our old behaviour) has no `location`, which crashed it with
    // `undefined is not an object (evaluating 'O().location.directory')`.
    // So every read here answers with a well-formed empty envelope.
    const emptyReads = ['/terminal', '/form', '/diff', '/inbox', '/todo'];
    if (emptyReads.includes(rest) && method === 'GET') {
      located([]);
      return;
    }

    // A model pick in the TUI. the backend exposes its models as one ACP config option
    // (`id: "model"`) whose values are JSON array strings `["provider","model"]`,
    // so the switch has to travel as `session/set_config_option`.
    if (rest === '/model' && method === 'POST') {
      const requested = parseRequestedModel(body);
      // The placeholder `the backend/default` exists so the composer is never empty
      // before ACP is ready. It is not a model the backend knows, so forwarding it
      // fails with "Invalid params" and leaves the session unusable.
      if (requested && !this.isRealModel(requested)) {
        this.log('[bridge] /model: ignoring the pre-ACP placeholder selection');
        noContent();
        return;
      }
      if (!requested) {
        this.log(`[bridge] /model: cannot read a model out of ${JSON.stringify(body)}`);
        noContent();
        return;
      }
      const { providerID, modelID, variant: nextVariant } = requested;
      await this.waitForTurnEndFlush(record.session.id);
      this.captureTurnBaseline(record);
      try {
        const { agent, sessionId: acpSessionId } = await this.ensureAgent(record);
        // ★ A model from another agent must be refused HERE, not by the agent: the catalog
        // the picker showed may have been another tab's (mixed agents), and the agent's own
        // rejection is a bare "Internal error" nobody can act on.
        const own = this.modelCatalog(record).models;
        if (
          own.length > 0 &&
          !own.some((m) => m['providerID'] === providerID && m['modelID'] === modelID)
        ) {
          // A model that another live agent DOES offer is the mixed-agent confusion: the
          // picker was drawn from a restored tab's catalog, and the client re-posts that
          // selection onto this new tab. Refusing it made the TUI abort the session with
          // "Failed to switch model"; ignoring it keeps the session on its own agent's
          // default, which is what the user actually launched.
          const foreign = this.modelCatalog().models.some(
            (m) => m['providerID'] === providerID && m['modelID'] === modelID,
          );
          if (foreign) {
            this.log(
              `[bridge] /model: ${providerID}/${modelID} belongs to another agent's catalog; keeping this session on its own default`,
            );
            noContent();
            return;
          }
          this.log(
            `[bridge] /model: ${providerID}/${modelID} is not offered by this session's agent; refusing`,
          );
          json(
            {
              error:
                `this session's agent does not offer ${providerID}/${modelID}; ` +
                `pick one of its own models (open another tab to use another agent)`,
            },
            400,
          );
          return;
        }
        // A switch to the model the session is already on is not a switch: the TUI re-posts
        // its selection on every mount, so this is the common path, and one agent call per
        // mount that cannot change anything is pure cost. (It was once believed to be a
        // correctness guard — that `set_config_option` broke later turns — but the agent's
        // "Connection error" turned out to be an unavailable provider, not the switch;
        // measured both same- and cross-provider switches, before and after a turn.)
        const previousSessionModel = record.session.model ? { ...record.session.model } : undefined;
        const previousVariant = normalizeVariant(record.model?.variant);
        const nextModel: SessionMapModel = {
          providerID,
          modelID,
          ...(nextVariant ? { variant: nextVariant } : {}),
        };
        await this.waitForTurnEndFlush(record.session.id);
        const busy = this.isSessionBusy(record);
        if (busy) {
          const sessionOptions = agent.configOptionsFor(record.acpSessionId);
          const effortOptions = sessionOptions.length > 0 ? sessionOptions : agent.anyConfigOptions();
          const effortOpt = effortOptions.find(isEffortOption);
          if (nextVariant && effortOpt && !selectChoicesOf(effortOpt).some((c) => c.value === nextVariant)) {
            json(
              {
                _tag: 'InvalidRequestError',
                message: `the agent refused the model switch: variant '${nextVariant}' is not offered`,
              },
              400,
            );
            return;
          }
        }
        let supersededConfirm = false;
        const existingConfirm = this.pendingSwitchConfirms.get(record.session.id);
        if (existingConfirm) {
          const samePending =
            existingConfirm.nextModel.providerID === providerID &&
            existingConfirm.nextModel.modelID === modelID &&
            normalizeVariant(existingConfirm.nextModel.variant) === nextVariant;
          if (samePending) {
            this.log(
              `[bridge] /model: switch-time confirmation ${existingConfirm.formId} already open for ${providerID}/${modelID}`,
            );
            noContent();
            return;
          }
          this.supersedeSwitchConfirm(record.session.id);
          record.lastAgentSwitchAt = undefined;
          supersededConfirm = true;
        }
        const baseline = record.turnBaseline;
        const prevMode = baseline?.mode;
        const nextMode = this.effectiveModeFor(record);
        const prevModel = baseline?.model;
        const isPairedSwitch =
          this.hasPriorConversation(record) &&
          Boolean(prevMode && nextMode && prevMode !== nextMode) &&
          Boolean(prevModel && (prevModel.providerID !== providerID || prevModel.modelID !== modelID)) &&
          record.lastAgentSwitchAt !== undefined &&
          Date.now() - record.lastAgentSwitchAt <=
            (this.options.pairSwitchWindowMs ?? BridgeServer.PAIR_SWITCH_WINDOW_MS);
        if (isPairedSwitch && prevMode && nextMode && prevModel) {
          this.startSwitchConfirm(record, agent, acpSessionId, {
            prevMode,
            nextMode,
            prevModel,
            nextModel,
          });
          noContent();
          return;
        }
        if (busy) {
          this.applyBusyModelSwitch(record, nextModel);
          if (supersededConfirm) this.updateTurnBaseline(record, nextModel);
          noContent();
          return;
        }
        await this.applyIdleModelSwitch(record, agent, acpSessionId, nextModel);
        if (supersededConfirm) this.updateTurnBaseline(record, nextModel);
      } catch (err) {
        // ★ Do not answer 204 when the agent refused the switch. It used to: the TUI then
        // showed the picked model while the session stayed on the old one — measured with
        // dsh, whose "Invalid params" vanished into a log line. The declared 400 carries the
        // agent's own message, and `record.model` is deliberately left untouched.
        const text = err instanceof Error ? err.message : String(err);
        this.log(`[bridge] /model failed: ${text}`);
        json(
          { _tag: 'InvalidRequestError', message: `the agent refused the model switch: ${text}` },
          400,
        );
        return;
      }
      noContent();
      return;
    }

    // `PUT /api/session/:id/environment` — the TUI sets this up when a session gate runs,
    // and its protocol declaration is `success: NoContent`. It was landing in the
    // unknown-verb path, whose status the client rejected as `UnexpectedStatus`, so every
    // first `!command` from a fresh screen died with "Failed to set up session".
    // We hold no per-session environment to replace; 204 is the honest answer, and the
    // declaration asks for exactly that.
    if (rest === '/environment' && method === 'PUT') {
      noContent();
      return;
    }
    // `POST /api/session/:id/compact` — the TUI's `/compact` command.
    //
    // The declaration is `successStatus: 200, empty: false, declaredStatuses: [400,401,404,409]`,
    // so it wants a 200 with a `SessionInboxCompaction` body. We cannot produce one, and we must
    // not fake one: ACP has no "compact this session" method at all. `clientCapabilities.session.
    // compaction` is only a permission for the *agent* to send compaction updates, and we
    // deliberately do not advertise it (rule 1), so no compaction can happen on either side.
    //
    // Answering 204 from the generic verb fallback below is what produced the owner's
    // `UnexpectedStatus: 204` toast: 204 is not in `declaredStatuses`, and the generated client
    // throws for exactly that. The declared 409 IS handled — the client surfaces it as an ordinary
    // error — so this is the honest answer, with a message that says why.
    // `POST /api/session/:id/generate` — the TUI's `/btw` side question.
    //
    // The declaration is `successStatus: 200, empty: false, declaredStatuses: [400,401,404,503]`,
    // and the client shows the returned `{text}` in a one-shot dialog. ACP has no one-shot
    // generation method: `session/prompt` always writes to the agent's conversation, and the
    // unstable `session/fork` — whose own text is exactly this case, "generating summaries
    // without affecting the original session's history" — is not advertised by the agents
    // measured here (dsh exposes list/additionalDirectories/close only). We will not fake an
    // answer by prompting into the real session either, because that would silently add a card
    // and pollute the conversation the user asked a question *about*.
    //
    // The generic 204 fallback below is outside `declaredStatuses`, and the generated client
    // turns that into the owner's `UnexpectedStatus: 204` toast. The declared 503 is handled and
    // surfaces as an ordinary error message, so that is the honest answer.
    if (rest === '/generate' && method === 'POST') {
      this.log('[bridge] /generate refused: ACP has no side-question method that leaves the session untouched');
      // `ServiceUnavailableError` is the declared body for 503: `{_tag, message, service?}`.
      json(
        {
          _tag: 'ServiceUnavailableError',
          message: 'side questions (/btw) are not acp supported',
          service: 'session generation',
        },
        503,
      );
      return;
    }
    if (rest === '/compact' && method === 'POST') {
      this.log('[bridge] /compact refused: ACP has no session compaction method');
      // The declared body for 409 is `ConflictError` (`{_tag, message, resource?}`), not a shape of
      // our own: the conformance probe rejected `{error, detail}` because the spec forbids the extra
      // properties. `resource` names what conflicted.
      json(
        {
          _tag: 'ConflictError',
          message:
            'session compaction (/compact) is not acp supported',
          resource: 'session.compaction',
        },
        409,
      );
      return;
    }
    // Accepted-but-unimplemented session verbs: answer 204 so the client does
    // not treat them as a fatal protocol error.
    if (method === 'POST' || method === 'PUT') {
      this.log(`[bridge] unhandled session verb: ${method} ${rest}`);
      noContent();
      return;
    }
    this.log(`[bridge] unhandled session route: ${method} ${rest}`);
    json({ error: `not implemented: ${method} ${rest}` }, 404);
  }

  // ---------------------------------------------------------------- the turn

  /**
   * Guarantee a session exists. The TUI expects to *find* one rather than
   * create it, so a lazily-created default keeps its composer enabled from the
   * first frame.
   */
  /**
   * The session a fresh client should open.
   *
   * The TUI never creates a session on its own — it looks one up — so a launched
   * client has to be told which id to open. Calling this first
   * guarantees one exists.
   */
  primarySessionId(): string {
    return this.ensureSession().session.id;
  }

  /**
   * Wait until the ACP session has advertised its config options, so
   * `/api/model` answers with the backend's real list from the first request.
   *
   * Without this a launched client connects within milliseconds, reads the
   * placeholder model before `session/new` lands, and submits it as a choice —
   * which the backend then rejects as invalid params, leaving the session pinned to a
   * model that cannot answer.
   */
  async waitForCatalog(timeoutMs = 12_000): Promise<void> {
    const record = this.ensureSession();
    const deadline = Date.now() + timeoutMs;
    const adoptIfReady = (): boolean => {
      if (this.modelCatalog().models.length > 0 && this.agentConfigReady) {
        this.adoptCatalogModels();
        return true;
      }
      return false;
    };
    let lastError: string | undefined;
    let failures = 0;
    while (Date.now() < deadline) {
      if (adoptIfReady()) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        // `ensureAgent` awaits ACP requests whose own timeout is 120s, so the
        // deadline has to be enforced from out here — otherwise a command that
        // is not an ACP agent (it starts, then waits on stdin forever) would
        // hold up the ready line and the TUI for two full minutes.
        // ★ `ensureAgent` resolving means the handshake ANSWERED (`session/new`, or
        // load/resume). ACP puts the complete config state in that response and only reports later
        // changes through `config_option_update`, so once it has answered with no options the
        // catalog is empty for good — waiting out the deadline cannot learn anything more.
        //
        // Measured (fake agent, no config options): handshake done at 601 ms, the warning fired at
        // 12 585 ms and the TUI launched at 12 709 ms — 11.7 s spent polling a settled question, in
        // front of a blank terminal. With this early exit the same run launches at 905 ms. A hung
        // non-ACP command still hits the deadline (12 694 ms), which is what it is for.
        const answered = await Promise.race([
          this.ensureAgent(record).then(() => true),
          delay(remaining).then(() => false),
        ]);
        lastError = undefined;
        failures = 0;
        if (answered && !this.agentConfigReady) {
          // A short grace for an agent that pushes `config_option_update` immediately after its
          // reply — not required by the spec, but cheap to allow, and it keeps a picker that would
          // otherwise appear 300 ms after we gave up.
          await delay(Math.min(250, Math.max(0, deadline - Date.now())));
          if (!this.agentConfigReady) {
            this.log(
              '[bridge] the agent answered session/new with no config options; not waiting for a catalog',
            );
            this.adoptCatalogModels();
            return;
          }
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        failures += 1;
        // `ensureAgent` rebuilds the client from scratch after a failure, so a
        // second failure is the same failure. Sitting out the deadline only
        // delays placeholders the client runs on happily.
        if (failures >= 2) break;
      }
      await delay(100);
    }
    if (adoptIfReady()) return;
    this.log(
      '[bridge] warning: ACP config options did not arrive; serving placeholders' +
        (lastError ? ` (last error: ${lastError})` : ''),
    );
  }

  /**
   * Give sessions created before the agent reported its models a real model.
   *
   * A session created while the catalog was still the `acp/default` placeholder has no model, or
   * (before the guard in the POST /api/session handler) carries the placeholder itself. Either
   * way the assistant card's footer cannot resolve it: the card looks the message's
   * `providerID`/`id` up in the model catalog and falls back to printing them verbatim, so a
   * placeholder renders as `acp/unknown`. Adopting the first *real* catalog entry keeps the
   * footer honest without inventing a model the agent never advertised.
   */
  /**
   * The model to name when a session has none of its own: the first *real* catalog entry,
   * never the `acp/default` placeholder. Handing the placeholder to the projection makes the
   * assistant footer print `acp/unknown`, which looks like a broken model rather than "this
   * backend has not reported one".
   */
  /**
   * The first real model in the catalog, or undefined while it is still the placeholder.
   *
   * Accepts `id` as well as `modelID`. The catalog builds every entry with both (see `add()`), but
   * an agent-supplied entry does not always carry `modelID` — measured against the fixture, whose
   * option value produces `{id: "model-1"}` only. Requiring `modelID` made this return undefined
   * for a perfectly real model, so the replay repair saw "no real model" and the card footer kept
   * printing `acp/unknown`.
   */
  /** The real default of THIS ACP session's catalog; the global one only before it exists. */
  /**
   * Is this catalog row a real model, or the `acp/default` placeholder?
   *
   * ★ Identified by the ROW, not by the provider. "providerID !== 'acp'" looked right while
   * every agent put its models under its own provider id — but an agent that advertises no
   * provider grouping (codex-acp) has all 32 of its models under `acp` too, so that test
   * called every one of them a placeholder: `defaultModel()` fell back to nothing, a new
   * session got no model, the TUI submitted the placeholder, and the run reported
   * "Failed to switch model: Internal error" against an agent that had answered perfectly.
   */
  /**
   * Mirror the internal model onto the session object clients read.
   *
   * `Session.Info` in the published schema does not require `model`, but a real `opencode serve`
   * sends `{id, providerID, variant}`, and the desktop's session schema decodes it — with the field
   * absent, sending a prompt made the renderer log `Uncaught SchemaError` and show its crash screen
   * while the bridge had already answered 200 and stored the turn. Called from every place that
   * learns which model a session is on.
   */
  private syncSessionModel(record: SessionRecord): void {
    const model = record.model;
    record.session.model = model
      ? {
          id: model.modelID,
          providerID: model.providerID,
          ...(model.variant ? { variant: model.variant } : {}),
        }
      : undefined;
  }

  private setSessionModel(
    record: SessionRecord,
    model: { providerID: string; modelID: string; variant?: string } | undefined,
    options?: { persist?: boolean },
  ): void {
    const variant = model ? normalizeVariant(model.variant) : undefined;
    record.model = model
      ? {
          providerID: model.providerID,
          modelID: model.modelID,
          ...(variant ? { variant } : {}),
        }
      : undefined;
    this.syncSessionModel(record);
    if (options?.persist !== false && record.model && !record.session.parentID) {
      this.sessionMap.rememberModel(record.session.id, record.model);
      this.sessionMap.flush();
    }
  }

  private modelEventPayload(record: SessionRecord, model: SessionMapModel): Record<string, unknown> {
    const known = this.modelCatalog(record).models.find(
      (entry) =>
        entry['providerID'] === model.providerID &&
        (entry['modelID'] === model.modelID || entry['id'] === model.modelID),
    );
    const normalized = normalizeVariant(model.variant);
    return {
      ...(known ?? {}),
      id: model.modelID,
      providerID: model.providerID,
      ...(normalized ? { variant: normalized } : {}),
    };
  }

  private emitModelSelected(
    record: SessionRecord,
    model: SessionMapModel,
    previous: Record<string, unknown> | undefined,
  ): void {
    this.hub.emit({
      type: EVENT.modelSelected,
      data: {
        sessionID: record.session.id,
        model: this.modelEventPayload(record, model),
        ...(previous ? { previous } : {}),
      },
      location: this.location,
    });
  }

  private canAcceptRequestedModel(
    record: SessionRecord,
    model: { providerID: string; modelID: string },
  ): boolean {
    if (!this.isRealModel(model)) return false;
    const own = this.modelCatalog(record).models;
    return (
      own.length === 0 ||
      own.some((m) => m['providerID'] === model.providerID && m['modelID'] === model.modelID)
    );
  }

  private modelSupportsVariant(
    record: SessionRecord,
    providerID: string,
    modelID: string,
    variant: string | undefined,
  ): boolean {
    if (!variant) return false;
    const entry = this.modelCatalog(record).models.find(
      (m) => m['providerID'] === providerID && (m['modelID'] === modelID || m['id'] === modelID),
    ) as { variants?: Array<{ id?: unknown }> } | undefined;
    return Array.isArray(entry?.variants) && entry.variants.some((v) => v.id === variant);
  }

  private restoreRememberedSession(record: SessionRecord, sessionId: string): void {
    const rememberedMode = this.sessionMap.modeFor(sessionId);
    if (rememberedMode && !record.session.agent) record.session.agent = rememberedMode;
    const rememberedModel = this.sessionMap.modelFor(sessionId);
    if (rememberedModel && !record.model) {
      this.setSessionModel(record, rememberedModel, { persist: false });
      if (rememberedModel.variant) record.pendingVariant = rememberedModel.variant;
    }
  }

  private isRealModel(model: { providerID?: unknown; modelID?: unknown; id?: unknown }): boolean {
    return isRealModelRef(model);
  }
  /**
   * The model the agent's own config state names, if it advertises one.
   *
   * `configOptionsFor` is what `session/new`, `session/load` and every
   * `config_option_update` keep current, so it is the agent's answer to "what are you on" —
   * unlike the catalog, whose order says nothing.
   */
  private reportedModelFor(record: SessionRecord): { providerID: string; modelID: string } | undefined {
    const agent = this.agents.get(record.session.id);
    const options = agent?.configOptionsFor(record.acpSessionId);
    const fromOptions = options ? modelFromConfigOptions(options) : undefined;
    if (fromOptions) return fromOptions;
    // ★ An agent that reports models the ACP-STANDARD way has no `model` config option to read:
    // `copilot --acp` puts everything in `models: {currentModelId, availableModels}` and a single
    // `mode` config option. Falling through to the catalog's first entry therefore started every
    // session on `auto` (Copilot Fusion) even though `currentModelId` said `deepseek-flash` — on
    // macOS and Linux the catalog was ordered by `currentModelId` and hid it, on Windows the
    // ordering did not apply and the cell reported `model acp/auto`. The standard field is the
    // agent's own answer and belongs first.
    const standard = record.acpSessionId ? agent?.standardModelsFor(record.acpSessionId) : undefined;
    const current = standard?.currentModelId;
    if (typeof current !== 'string' || current.length === 0) return undefined;
    const entry = this.modelCatalog(record).models.find(
      (model) => String(model['modelID'] ?? model['id']) === current,
    );
    if (entry) {
      return { providerID: String(entry['providerID']), modelID: String(entry['modelID'] ?? entry['id']) };
    }
    // Not in the catalog yet (a `models` list that arrived without `configOptions`): still honour
    // the agent rather than inventing `acp/default`.
    return { providerID: PLACEHOLDER_BACKEND, modelID: current };
  }

  private defaultModelFor(record?: SessionRecord): { providerID: string; modelID: string } | undefined {
    // ★ What the AGENT says it is on wins over "the first real entry in the list".
    //
    // The catalog is a menu, and its order is the agent's own — it is not a statement about
    // which entry is running. Measured with `opencode acp` behind a custom provider: the list
    // began with the agent's own free models while `session/new` reported a `currentValue`
    // from the configured provider, so every assistant message was stamped with a model that
    // never answered (the reply was correct and the recorded model was wrong). A user reading
    // the footer, or a transcript reloaded later, was told the wrong thing.
    const reported = record ? this.reportedModelFor(record) : undefined;
    if (reported) return reported;
    const entry = (record ? this.modelCatalog(record).models : this.modelCatalog().models).find((model) =>
      this.isRealModel(model),
    );
    if (!entry) return undefined;
    const providerID = String(entry['providerID']);
    const modelID = String(entry['modelID'] ?? entry['id']);
    return { providerID, modelID };
  }



  private defaultModel(): { providerID: string; modelID: string } | undefined {
    const entry = this.modelCatalog().models.find((model) => this.isRealModel(model));
    if (!entry) return undefined;
    const providerID = String(entry['providerID']);
    const modelID = String(entry['modelID'] ?? entry['id']);
    return { providerID, modelID };
  }

  private adoptCatalogModels(): void {
    for (const record of this.state.all()) {
      const current = record.model;
      if (current && this.isRealModel({ ...current })) continue;
      // The session's own ACP catalog wins; the global catalog is the same agent's
      // other sessions and is only the pre-spawn fallback (one process, one agent).
      const real = this.defaultModelFor(record) ?? this.defaultModel();
      if (!real) continue;
      const previous = current;
      const variant = normalizeVariant(
        record.pendingVariant ?? this.sessionMap.modelFor(record.session.id)?.variant,
      );
      const nextModel: SessionMapModel = {
        providerID: real.providerID,
        modelID: real.modelID,
        ...(variant ? { variant } : {}),
      };
      this.setSessionModel(record, nextModel);
      this.log(`[bridge] session ${record.session.id} adopted model ${real.providerID}/${real.modelID}`);
      this.emitModelSelected(record, nextModel, previous);
      // Replayed history is rebuilt before the catalog arrives — an adopted session's replay
      // starts as soon as the client asks for it, while the model list comes from `session/new`.
      // Any entry built in that window fell back to the placeholder and rendered as
      // `acp/unknown` on the card. Rebuild them now that a real model is known.
      this.rescoreHistoryModels(record, real);
    }
  }

  private applyLoadedModel(
    record: SessionRecord,
    model: { providerID: string; modelID: string } | undefined,
  ): void {
    if (!model) return;
    const variant = normalizeVariant(
      record.model?.variant ?? record.pendingVariant ?? this.sessionMap.modelFor(record.session.id)?.variant,
    );
    this.setSessionModel(
      record,
      { providerID: model.providerID, modelID: model.modelID, ...(variant ? { variant } : {}) },
      { persist: false },
    );
  }

  /** Re-derive the model named by already-replayed history entries once a real one exists. */
  /** Repair every session's replayed history once a real model is known. Idempotent. */
  private repairHistoryModels(): void {
    const real = this.defaultModel();
    if (!real) return;
    for (const record of this.state.all()) this.rescoreHistoryModels(record, real);
  }

  private rescoreHistoryModels(record: SessionRecord, real: { providerID: string; modelID: string }): void {
    if (!record.history || record.history.length === 0) return;
    let changed = 0;
    for (const entry of record.history) {
      // Match on `role` as well as `type`. A stored transcript entry is the projected
      // `Session.Message.Info` (which carries `type`), but an entry can also be a raw
      // `HistoryEntry` from the replay collector, and that shape has only `role`. Reading just
      // `type` here matched nothing, so this repair silently did nothing at all.
      const isAssistant = entry['type'] === 'assistant' || (entry['type'] === undefined && entry['role'] === 'assistant');
      if (!isAssistant) continue;
      const model = entry['model'] as { providerID?: string; id?: string } | undefined;
      if (model && this.isRealModel({ ...model })) continue;
      entry['model'] = { id: real.modelID, providerID: real.providerID };
      changed += 1;
    }
    if (changed > 0) {
      this.log(`[bridge] session ${record.session.id}: named a real model on ${changed} replayed message(s)`);
    }
  }

  /**
   * Follow the backend's title for this session and tell the client when it moves.
   *
   * A rename can arrive two ways: the TUI's PATCH (handled where it lands) or,
   * more interestingly, from anywhere else - the `/session-title` skill writes a
   * request, a backend-side plugin renames it inside the backend, and the bridge would never
   * know. Polling the projection store is what makes the sidebar follow along,
   * and it is the same shape as the SSE keepalive: cheap, idempotent, no events
   * to subscribe to.
   */

  /**
   * A skill id → its inlined text block (the official toModelOutput envelope), or
   * undefined when no skill by that name is installed. Uses the exact same
   * `discoverSkills` scan as `/api/skill` so picker entries and prompt attachments
   * never disagree.
   */
  private skillBlock(id: string, workspace = this.location.directory): { type: 'text'; text: string } | undefined {
    const match = discoverSkills(workspace).find((skill) => skill.id === id);
    if (match) return formatSkillBlock(match);
    this.log(`[bridge] prompt mentions an unknown skill: ${id}`);
    return undefined;
  }

  /**
   * The session the user actually PROMPTED this run, for the launcher's exit
   * epilogue — read from memory, not over HTTP.
   *
   * Measured: fetching it over HTTP at child-exit raced the shutdown (the
   * handler logs "the TUI exited, shutting down" before the request arrives,
   * the server closes under it, and the answer is null) — so the owner's
   * Continue line fell back to the native one intermittently, exactly when the
   * shutdown was quick. The launcher holds the server object, so it can just
   * ask the memory the prompt path wrote.
   */
  /**
   * The two ids the exit epilogue ranks, as plain data.
   *
   * ★ Needed because in SERVICE mode the launcher's own `BridgeServer` never sees a request: the
   * TUI talks to the bridge inside the service, so `promptedSessionId()` there stayed `undefined`
   * and the epilogue fell through to the native `opencode -s …` line — the one thing that line
   * exists to prevent. `/api/info` carries them (a registered superset), and the launcher reads
   * them from the URL it is attached to.
   */
  epilogueIds(): { prompted?: string; viewed?: string } {
    return {
      ...(this.lastPromptedSessionId ? { prompted: this.lastPromptedSessionId } : {}),
      ...(this.lastViewedSessionId ? { viewed: this.lastViewedSessionId } : {}),
    };
  }

  promptedSessionId(): string | undefined {
    return this.lastPromptedSessionId;
  }

  /**
   * Give an unnamed session the first words of its first prompt.
   *
   * Only once, and only over our own defaults: an agent title, a user rename, or a
   * previously derived title all outrank it (see `SessionRecord.titleFrom*`).
   * Persisted to the session map once the pairing is known, so a restored tab shows
   * the name the conversation got from its first prompt instead of the directory
   * basename (owner's call, 2026-10-18): a plain-ACP agent provides no titles at all,
   * so without this every restore fell back to the directory. The map stores titles
   * already; a derived title is a title, not conversation text.
   */
  /**
   * A title that came back from the map: keep it, and remember that it is not a
   * default, so the first prompt cannot overwrite it. A title carrying a resume
   * marker (`[new conversation] …`) is the exception: the fresh conversation may
   * still be named by its first message.
   */
  private adoptStoredTitle(record: SessionRecord, title: string | undefined): void {
    if (!title) return;
    record.session.title = title;
    if (stripTitleMarkers(title) === title) record.titleRestored = true;
  }

  private deriveTitle(record: SessionRecord, text: string): void {
    if (record.titleFromAgent || record.titleFromUser || record.titleDerived || record.titleRestored) return;
    const title = derivedTitle(text);
    if (!title) return;
    record.titleDerived = true;
    record.session.title = title;
    // The pairing may already be known (an adopted session being prompted); when it is
    // not, the pairing write that follows in `ensureAgent` carries the title instead.
    this.persistTitle(record);
    this.log(`[bridge] title from the first message: ${title}`);
    this.hub.emit({
      type: EVENT.sessionUpdated,
      data: { session: record.session },
      location: this.location,
    });
    // The TUI's store has no case for `session.updated`; this is the frame that moves
    // the tab's title.
    this.hub.emit({
      type: EVENT.sessionRenamed,
      data: { sessionID: record.session.id, title },
      location: this.location,
    });
  }

  /**
   * Persist a session's current title into the map.
   *
   * The title is **bidirectional**: we derive one from the first prompt, the agent
   * pushes one (`session_info_update`), `session/list` carries one, and the user can
   * rename. Whichever wins in memory, the map must hold the LATEST title — otherwise a
   * restore shows a stale one (measured: a plain-ACP session whose agent provides no
   * titles fell back to the directory basename on every reopen). The map's `title` field
   * therefore means "the conversation's last known name", not "the agent's title"; the
   * in-memory ranking (`titleFromAgent` > `titleFromUser` > derived) is unchanged.
   *
   * Markers (`[no history] …`) are display decoration added at restore time and are
   * never persisted.
   */
  /**
   * Apply the TUI's `/thinking` pick (`model.variant`) to the agent's effort option.
   *
   * Sent as `session/set_config_option` on the option `isEffortOption` finds, with the
   * variant id as the value — the same values the picker was given. Skipped when the agent
   * already reports that value, and when there is no effort option at all (an agent without
   * one cannot have offered the variant). A refusal is thrown to the caller, which answers
   * 400 with the agent's own message rather than a 204 that would let the TUI claim a level
   * the session is not on.
   */
  private defaultResetEffort(
    choices: readonly SessionConfigSelectOption[],
    agent: AcpClient,
    acpSessionId: string,
  ): string | undefined {
    if (choices.some((choice) => choice.value === 'default')) return 'default';
    const baseline = agent.defaultEffortFor(acpSessionId);
    if (baseline && choices.some((choice) => choice.value === baseline)) return baseline;
    return undefined;
  }

  private async applyVariant(
    record: SessionRecord,
    agent: AcpClient,
    acpSessionId: string,
    variant: string | undefined,
    previousVariant?: string,
  ): Promise<void> {
    const targetVariant = normalizeVariant(variant);
    const sessionOptions = agent.configOptionsFor(record.acpSessionId);
    const effortOptions = sessionOptions.length > 0 ? sessionOptions : agent.anyConfigOptions();
    const option = effortOptions.find(isEffortOption);
    if (!targetVariant) {
      // ★ An omitted variant is "the caller has no opinion", NOT "go back to default" — only an
      // EXPLICIT clear reaches this method with `undefined`, and that one resets the backend effort.
      // (Measured: the client re-posts agent + model before every prompt, and coercing that re-post
      // to `default` produced `Switched variant to high → default → high` around the first prompt.)
      if (!previousVariant || !option) return;
      const choices = selectChoicesOf(option);
      const resetValue = this.defaultResetEffort(choices, agent, acpSessionId);
      if (resetValue && option.currentValue !== resetValue) {
        const configId = String(option.id ?? option.configId);
        await this.withMutedConfigUpdates(record.session.id, () =>
          agent.setConfig(acpSessionId, configId, resetValue),
        );
        this.log(`[bridge] ${configId} -> ${resetValue}`);
      }
      return;
    }
    if (!option) {
      this.log(`[bridge] /model: variant '${targetVariant}' asked for, but this agent has no effort option`);
      return;
    }
    const configId = String(option.id ?? option.configId);
    if (option.currentValue === targetVariant) {
      this.log(`[bridge] /model: ${configId} is already '${targetVariant}'`);
      return;
    }
    await this.withMutedConfigUpdates(record.session.id, () =>
      agent.setConfig(acpSessionId, configId, targetVariant),
    );
    this.log(`[bridge] ${configId} -> ${targetVariant}`);
  }

  private async reconcileSessionModel(
    record: SessionRecord,
    agent: AcpClient,
    acpSessionId: string,
  ): Promise<void> {
    const desired = record.pendingModel ?? record.model;
    record.pendingModel = undefined;
    if (!desired || !this.isRealModel(desired)) {
      return;
    }
    const reported = this.reportedModelFor(record);
    if (reported && reported.providerID === desired.providerID && reported.modelID === desired.modelID) {
      return;
    }
    const sessionOptions = agent.configOptionsFor(acpSessionId);
    const switchOptions = sessionOptions.length > 0 ? sessionOptions : agent.anyConfigOptions();
    const hasModelSwitch =
      switchOptions.some(isModelOption) || Boolean(agent.standardModelsFor(acpSessionId));
    const revertToReported = (): void => {
      if (reported && this.isRealModel(reported)) {
        this.setSessionModel(record, reported, { persist: false });
      }
    };
    if (!hasModelSwitch) {
      revertToReported();
      return;
    }
    const wanted =
      resolveAdvertisedModelValue(switchOptions, desired.providerID, desired.modelID) ??
      `${desired.providerID}/${desired.modelID}`;
    await this.withMutedConfigUpdates(record.session.id, async () => {
      try {
        await agent.setConfig(acpSessionId, 'model', wanted);
        this.clearContextWindowAndNotify(record);
        this.log(`[bridge] reconciled model -> ${desired.providerID}/${desired.modelID}`);
      } catch (err) {
        revertToReported();
        this.log(
          `[bridge] could not reconcile model '${desired.providerID}/${desired.modelID}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }

  private clearContextWindowAndNotify(record: SessionRecord): void {
    this.translators.get(record.session.id)?.clearContextWindow(record.session.id);
    this.emitModelUpdated(record);
  }

  private async applyEffortConfig(
    record: SessionRecord,
    agent: AcpClient,
    acpSessionId: string,
    option: SessionConfigOption,
    value: string,
    logContext: string,
  ): Promise<void> {
    await this.withMutedConfigUpdates(record.session.id, async () => {
      try {
        await agent.setConfig(acpSessionId, String(option.id ?? option.configId), value);
        this.log(`[bridge] ${logContext} -> ${value}`);
      } catch (err) {
        this.log(
          `[bridge] could not ${logContext} '${value}': ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    });
  }

  private async reconcileSessionVariant(
    record: SessionRecord,
    agent: AcpClient,
    acpSessionId: string,
  ): Promise<void> {
    const rawDesired = record.pendingVariant;
    record.pendingVariant = undefined;
    const option = agent.configOptionsFor(acpSessionId).find(isEffortOption);
    if (!option) return;
    const choices = selectChoicesOf(option);
    if (rawDesired === 'default') {
      const resetValue = this.defaultResetEffort(choices, agent, acpSessionId);
      if (resetValue && option.currentValue !== resetValue) {
        await this.applyEffortConfig(record, agent, acpSessionId, option, resetValue, 'reset sticky variant');
      }
      return;
    }
    const desired =
      rawDesired ??
      this.sessionMap.modelFor(record.session.id)?.variant ??
      normalizeVariant(record.model?.variant);
    if (!desired) return;
    if (!choices.some((choice) => choice.value === desired) || option.currentValue === desired) return;
    await this.applyEffortConfig(record, agent, acpSessionId, option, desired, 'restore sticky variant');
  }

  private persistTitle(record: SessionRecord): void {
    if (record.session.parentID) return;
    const title = record.session.title;
    if (!title || !record.acpSessionId) return;
    this.sessionMap.rememberBoth(
      record.session.id,
      record.acpSessionId,
      record.directory ?? this.options.directory,
      title,
      record.agent ?? this.agentBinding(),
    );
    this.sessionMap.flush();
  }

  /**
   * Append a non-conversation notice to a session's transcript.
   *
   * Projected as the client's `Session.Message.System`, which the TUI renders as a
   * `◈ Notice` row — the same surface the official client uses for "Instructions
   * updated". The bridge uses it to say WHY a restored tab is empty: the session
   * resumed, but the agent has no `session/load`, so the earlier conversation is
   * not replayed. A notice is not a user or assistant turn, so it never counts as
   * conversation content and does not affect the turn lifecycle.
   */
  private appendNotice(record: SessionRecord, text: string, description: string = text): void {
    this.state.addMessage(record, {
      id: this.state.newId('msg'),
      sessionID: record.session.id,
      role: 'assistant',
      time: { created: Date.now() },
      // ★ `description` is what the TUI DRAWS (`◈ <description>`); `text` is the
      // model-facing copy. Omitting it is not "no description" on screen — the client
      // falls back to "Instructions updated", which reads like an unrelated system
      // event (measured in the real TUI before this line existed).
      notice: { text, description },
    });
  }

  viewedSessionId(): string | undefined {
    return this.lastViewedSessionId;
  }


  /**
   * The last session the client read or focused, for the exit epilogue's
   * fallback tier. Kept separate from `promptedSessionId()` so the ranking lives
   * in one readable place (`epilogueSessionId` in the launcher) instead of
   * hiding inside an accessor.
   */


  private ensureSession(requestedDirectory?: string | null): SessionRecord {
    const existing = this.state.all()[0];
    if (existing) return existing;
    // Title after the directory. Every bridge session defaulting to "default"
    // leaves the client (which remembers sessions across runs) showing a row of
    // indistinguishable tabs.
    const fallbackName =
      this.options.directory.split(/[\\/]/).filter(Boolean).pop() ?? this.options.directory;
    // The backend's own title arrives as `session_info_update`; until it does,
    // the directory basename keeps the client's tab row readable.
    const name = fallbackName;
    // When resuming, the record is keyed by the id the CLIENT was launched with
    // (`resumeVisibleSessionId`), while the agent-side id lives in
    // `record.acpSessionId` (set at load time from `resumeSession`). Keying the
    // record by the agent's UUID once made the TUI's `--session ses_…` miss it,
    // adopt, and double-load the backend session — which a one-writer-per-session
    // backend then refused, leaving an empty "resumed" conversation.
    const resumeId = this.options.resumeVisibleSessionId ?? this.options.resumeSession;
    const rememberedTime =
      resumeId !== undefined ? resolveSessionTime(undefined, this.sessionMap.timesFor(resumeId)) : undefined;
    const record = this.state.createSession(
      this.location,
      name,
      resumeId,
      rememberedTime,
    );
    // Decision (owner, 2026-10-14): a session belongs to the workspace the client named,
    // and only then. `cwd` is a required `session/new` field in ACP, so per-session
    // directories are the protocol's own model; setting one unconditionally is what broke
    // the TUI, which checks that a session's location matches the directory it works in.
    if (requestedDirectory) record.directory = requestedDirectory;
    // ★ `-s` pre-creates the record before any agent work, and the prompt path derives
    // its title BEFORE `ensureAgent` runs. Adopt the map's title here, at creation, so
    // the first prompt already sees a restored title and cannot replace it (reported
    // 2026-10-20: the tab and sidebar were renamed by the first prompt).
    if (this.options.resumeVisibleSessionId !== undefined) {
      const remembered = this.sessionMap.titleFor(record.session.id);
      if (remembered) this.adoptStoredTitle(record, remembered);
    }
    if (resumeId !== undefined) {
      this.restoreRememberedSession(record, record.session.id);
    }
    // Not a conversation yet: `POST /api/session` adopts it (see `rekeySession`).
    if (this.options.resumeSession === undefined && this.options.resumeVisibleSessionId === undefined) {
      record.precreated = true;
    }
    // `-s <id>` / `-c` name a session directly, bypassing the adoption branch — so a session
    // another agent created has to be bound here too, or `session/resume` would be sent to
    // the wrong backend (measured: an empty tab, no explanation).
    const resumedForeign =
      this.options.resumeSession !== undefined || this.options.resumeVisibleSessionId !== undefined
        ? this.sessionMap.agentFor(record.session.id)
        : undefined;
    if (resumedForeign && agentBindingLabel(resumedForeign) !== agentBindingLabel(this.agentBinding())) {
      const message =
        `session ${record.session.id} belongs to '${agentBindingLabel(resumedForeign)}', ` +
        `not '${agentBindingLabel(this.agentBinding())}' — one client drives one agent; ` +
        `launch with the owning agent instead`;
      this.log(`[bridge] ${message}`);
      throw new Error(message);
    }
    // A resumed session never goes through POST /api/session, which is where the
    // catalogue default is normally applied; without it `step.started` reports no
    // model and the sidebar's context meter gives up.
    const first = this.modelCatalog().models[0] as { providerID?: string; modelID?: string } | undefined;
    if (!record.model && first?.providerID && first.modelID) {
      this.setSessionModel(record, { providerID: first.providerID, modelID: first.modelID }, { persist: false });
    }
    this.log(`[bridge] pre-created session ${record.session.id}`);
    // Eagerly open the ACP session. the backend only advertises its model list on
    // `session/new`, and the client's composer stays silently locked until
    // `/api/model` and `/api/agent` are non-empty, so waiting for the first
    // prompt would deadlock the UI. Fire and forget: the prompt path awaits
    // the same in-flight promise via `ensureAgent`.
    //
    // ★ Except in continue-mode: there, the conversation the user wants is the
    // imported one, and the eager spawn here measured as a SECOND agent process
    // on the same workspace whose presence made the adopted conversation's
    // session/load fail (dsh, one writer per workspace). The empty record is
    // navigated away from immediately; its catalog arrives with the adopted
    // session's replayed config.
    if (this.options.continueMode) {
      // `-c` was asked for but nothing could be resolved (no `session/list`, or the
      // agent listed nothing for this directory). The record the client's own `-c`
      // lands on is therefore a NEW conversation; say so in the only place the user
      // can see it, instead of leaving the directory name looking like a
      // continuation that silently lost its history.
      record.session.title = markTitle(record.session.title, name, '[new conversation]');
      const reason = this.options.continueModeReason;
      this.appendNotice(
        record,
        reason === 'no-list'
          ? 'Cannot continue: this agent has no sessionCapabilities.list capability, so a new conversation was started here'
          : reason === 'nothing'
            ? 'Nothing to continue in this directory, so a new conversation was started here'
            : reason === 'failed'
              ? "Could not list this agent's sessions, so a new conversation was started here"
              : 'Could not continue the previous conversation, so a new conversation was started here',
      );
      this.log(
        '[bridge] continue-mode: nothing to continue, so this is a NEW conversation (pre-created session stays lazy)',
      );
      return record;
    }
    void this.ensureAgent(record).catch((err) => {
      this.log(`[bridge] eager session/new failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    // Announce it so a client that attached first still learns about it.
    setTimeout(() => {
      this.hub.emit({
        type: EVENT.sessionCreated,
        data: { sessionID: record.session.id, session: record.session },
        location: this.location,
      });
    }, 0);
    return record;
  }

  private async prompt(
    record: SessionRecord,
    body: unknown,
    json: (data: unknown, status?: number) => void,
    located: (data: unknown) => void,
    /** Answer 204 instead of 200+body on success: POST /command declares `empty: true`. */
    answer204 = false,
  ): Promise<void> {
    const payload = (body ?? {}) as PromptBody;
    // ★ The prompt IS the activity signal: record it for the exit epilogue, and
    // record it FIRST — the idempotent-replay branch below (the TUI re-sending a
    // prompt id it already sent) returns before any turn work, and with the
    // assignment further down the owner's Continue line fell back to the native
    // one whenever that replay was the last request of the run (measured).
    // Guessing (the session map's newest entry) once printed the WRONG id
    // instead, because any touch updates `updatedAt`, not only prompts.
    if (!record.session.parentID) this.lastPromptedSessionId = record.session.id;
    // The success answer differs per route (200+placeholder vs 204-empty); the errors
    // below stay json() so every declared failure status keeps its spec body.
    const answer = answer204 ? () => json(undefined, 204) : located;
    // Before anything else: refuse rather than pretend. A dropped attachment is a
    // silent lie to the person who attached it.
    const unsupported = unsupportedAttachments(payload);
    if (unsupported.length > 0) {
      this.log(`[bridge] prompt attachments have no ACP route: ${unsupported.join(', ')}`);
      json(
        {
          error: `attachment not supported: ${unsupported.join(', ')}`,
          detail: 'this client can forward image attachments and file:// resource links only — it announces no fs/* or terminal/* capability',
        },
        400,
      );
      return;
    }
    // Skills are inlined as text, the way the official server does it (core/skill.ts
    // toModelOutput → runner/to-llm-message.ts puts the skill before the user text).
    // The first version sent an ACP resource_link instead — spec-legal ("all agents
    // MUST support resource links") but measured toothless: the agent treats a link as a
    // reference and never applies the skill; a caveman-attached prompt came back as a
    // fourteen-section essay. Inline text is what makes the skill actually execute, on
    // any agent, because that is the shape the official server sends.
    const skillBlocks = (payload.skills ?? [])
      .map((skill) => (skill.id ? this.skillBlock(skill.id, record.directory ?? this.location.directory) : undefined))
      .filter((block): block is { type: 'text'; text: string } => block !== undefined);
    if (skillBlocks.length > 0 || (payload.agents?.length ?? 0) > 0) {
      this.log(
        `[bridge] prompt mentions: skills forwarded ${skillBlocks.length}, agents logged (not forwarded) ${(payload.agents?.length ?? 0)}`,
      );
    }
    // Skill text FIRST, user text second — the official order (runner/to-llm-message.ts:
    // skills' text blocks precede the message text). Reversed, the model reads the
    // skill as a trailing afterthought and the user's phrasing ("讲清楚每一个细节")
    // wins the style contest; measured: caveman attached last produced a full essay.
    const blocks = [...skillBlocks, ...promptParts(payload)];
    if (blocks.length === 0) {
      json({ error: 'prompt has no parts' }, 400);
      return;
    }

    // Echo the user's message immediately: the client renders it optimistically
    // and the TUI has nothing to show until the agent streams otherwise.
    const userId = payload.id ?? payload.messageID ?? this.state.newId('msg');
    const promptText = promptParts(payload)
      .filter((b) => b.type === 'text' && typeof b.text === 'string')
      .map((b) => String(b.text))
      .join('');
    const { files: storedFiles, promotedPaths } = resolveUserAttachments(payload);
    const displayPromptText = stripPromotedAttachmentLines(promptText, promotedPaths);
    const userMetadata = normalizeUserMetadata(payload.metadata, promotedPaths);
    // Name the session after what the user actually asked. The agent's own title
    // wins if it ever arrives; a rename in the client wins immediately.
    this.deriveTitle(record, displayPromptText || promptText);
    const requested = payload.delivery === 'queue' ? 'queue' : 'steer';
    // ACP has no "steer into the running turn": the only truthful reading of a
    // follow-up sent mid-turn is "after this one". The TUI sends `delivery: "steer"`
    // for exactly that gesture, so a busy session queues it rather than forwarding a
    // second `session/prompt` — which the agent rejects ("Session already has an
    // active ACP prompt") and whose error used to end the running turn's progress
    // indicator, while the turn itself kept streaming (measured).
    const busy = record.busy || this.promptsInFlight.has(record.session.id);
    const delivery = busy ? 'queue' : requested;
    const inboxPayload = {
      text: displayPromptText,
      ...(storedFiles.length > 0 ? { files: storedFiles } : {}),
      ...(payload.agents && payload.agents.length > 0 ? { agents: payload.agents } : {}),
      ...(payload.skills && payload.skills.length > 0 ? { skills: payload.skills } : {}),
      ...(userMetadata !== undefined ? { metadata: userMetadata } : {}),
    };
    const inboxUser = (created: number) => ({
      id: userId,
      sessionID: record.session.id,
      // opencode <=2.0 spells the timestamp timeCreated; 2.1-2.6 use time.created.
      time: { created },
      timeCreated: created,
      type: 'user' as const,
      payload: inboxPayload,
      delivery,
    });
    // The client admits a row optimistically under this id and reconciles from
    // `session.inbox.enqueued`, so the echo must carry the id it sent.
    this.hub.emit({
      type: EVENT.inboxEnqueued,
      data: {
        sessionID: record.session.id,
        inboxID: userId,
        item: { type: 'user', payload: inboxPayload, delivery },
      },
      location: this.location,
    });
    // The client may retry a durable prompt after reconnecting. Its id is the id of the
    // optimistic user row, so accepting it twice must not add a second row or start a second
    // agent turn; the official TUI data suite relies on this deduplication.
    const existingUser = this.state.getMessage(record, userId);
    if (existingUser) {
      answer(inboxUser((existingUser as { time?: { created?: number } }).time?.created ?? Date.now()));
      return;
    }
    const userMessage = {
      id: userId,
      sessionID: record.session.id,
      role: 'user' as const,
      ...(storedFiles.length > 0 ? { files: storedFiles } : {}),
      ...(userMetadata !== undefined ? { metadata: userMetadata } : {}),
      time: { created: Date.now(), completed: Date.now() },
    };
    this.state.addMessage(record, userMessage);
    this.hub.emit({
      type: EVENT.messageUpdated,
      data: { sessionID: record.session.id, messageID: userId, role: 'user' },
      location: this.location,
    });
    for (const block of blocks) {
      if (block.type !== 'text' || typeof block.text !== 'string') continue;
      const part: TextPart = {
        id: this.state.newId('prt'),
        sessionID: record.session.id,
        messageID: userId,
        type: 'text',
        text: stripPromotedAttachmentLines(block.text, promotedPaths),
        time: { start: Date.now(), end: Date.now() },
      };
      // Store it as well as stream it. A client reading the transcript gets no
      // events, and `Session.Message.User.text` is built from these parts — with
      // them missing, a reopened session showed the user's turn as an empty row
      // (the real TUI rendered the reply and nothing else).
      this.state.upsertPart(record, userId, part);
      this.hub.emit({
        type: EVENT.messagePartUpdated,
        data: {
          sessionID: record.session.id,
          messageID: userId,
          time: Date.now(),
          part,
        },
        location: this.location,
      });
    }

    if (busy) {
      // Held until the running turn finishes; see deliverPending().
      this.pendingInbox.set(userId, {
        sessionID: record.session.id,
        inboxID: userId,
        text: promptText,
        ...(payload.files && payload.files.length > 0 ? { files: payload.files } : {}),
        delivery,
        createdAt: userMessage.time.created,
      });
      this.log(
        `[bridge] queued prompt ${userId} (${this.pendingInbox.size} pending; requested ${requested}, ACP cannot steer)`,
      );
      answer(inboxUser(userMessage.time.created));
      return;
    }
    this.hub.emit({
      type: EVENT.inboxDelivered,
      data: { sessionID: record.session.id, inboxID: userId },
      location: this.location,
    });

    // A prompt the bridge accepted IS "the conversation the user is working in" — the only
    // thing `-c` may rank by. Metadata writes (session/list imports, `/cd`, restored
    // titles) must not move this stamp, or one import re-dates every row in the directory
    // and `-c` resumes whichever the walk hit first (measured 2026-10-27).
    this.noteUsed(record);
    // Serialize the agent's prompts: ACP allows one active prompt per session, and
    // two requests can both pass the `busy` check while the first waits on
    // `ensureAgent` (that await yields).
    this.clearOutOfTurnTimer(record.session.id);
    this.promptsInFlight.add(record.session.id);
    let started: { agent: AcpClient; sessionId: string };
    try {
      started = await this.ensureAgent(record, { create: true });
      // ★ THE first prompt is what creates the agent session for a record whose restore
      // FAILED. `abandonRestore` left it remembered but unbound (`acpSessionId` cleared), so
      // a further `ensureAgent` runs the "no acpSessionId" branch — `session/new`, the pairing
      // written, the catalog adopted — and the turn proceeds. Two calls can be needed because
      // this prompt may have joined the in-flight failed load (the eager `-s` startup
      // attempt): that attempt resolves without a session by design, and only a prompt may
      // create one. Bounded: three attempts cannot loop forever on a broken agent.
      for (let retry = 0; retry < 2 && record.acpSessionId === undefined; retry += 1) {
        started = await this.ensureAgent(record, { create: true });
      }
    } catch (err) {
      this.promptsInFlight.delete(record.session.id);
      // ★ A turn that cannot BEGIN used to fail on the wire only: the request
      // rejected, nothing reached the transcript, and the screen kept the optimistic
      // user row with nothing after it — no spinner, no error, no end. That is the
      // "silently stuck" shape the repo already documented as path ② of silent
      // failure; the honest answer is to say it where the user is looking.
      const reason = err instanceof Error ? err.message : String(err);
      this.log(`[bridge] could not start the agent for '${record.session.id}': ${reason}`);
      // A turn that could not start still renders a row: name it after the launch command,
      // which is all we know when the agent never got to say who it is.
      const failedTranslator = this.translatorFor(record, this.launchName());
      const failedId = failedTranslator.beginTurn(record);
      failedTranslator.endTurn(record, { error: `could not start the agent: ${reason}` });
      answer(inboxUser(userMessage.time.created));
      return;
    }
    const { agent, sessionId: acpSessionId } = started;
    // The new session may have been created before its agent advertised the catalog;
    // adopt the real default now, and tell the client, so the composer/footer stop
    // showing `default acp` before the first token.
    this.adoptCatalogModels();
    const translator = this.translators.get(record.session.id) ?? this.attachTranslator(record, agent);

    const caps = agent.capabilities;
    const { kept, dropped } = filterPromptBlocks(blocks as Array<{ type: string }>, caps);
    if (dropped.length > 0) {
      this.log(`[bridge] dropped unsupported prompt blocks: ${dropped.join(', ')}`);
      // Say it in the transcript too: an attachment that silently disappears reads as
      // "the bridge lost my image", when the truth is the AGENT did not advertise the
      // capability. One notice per kind, naming the capability.
      const explained = new Set<string>();
      for (const kind of dropped) {
        const line =
          kind === 'image' || kind === 'audio'
            ? `${kind === 'image' ? 'Image' : 'Audio'} attachment dropped: this agent has no promptCapabilities.${kind} capability`
            : kind === 'resource'
              ? 'Embedded context dropped: this agent has no promptCapabilities.embeddedContext capability'
              : `Attachment dropped (${kind}): this agent does not advertise that prompt capability`;
        if (explained.has(line)) continue;
        explained.add(line);
        this.appendNotice(record, line);
      }
    }

    const hadPriorConversation = this.hasPriorConversation(record);
    const assistant = translator.beginTurn(record);
    answer(inboxUser(userMessage.time.created));

    // Run the turn in the background: the HTTP response is the placeholder, the
    // rest arrives on /api/event. Awaiting here would block the request for the
    // whole turn and the client would time out.
    let cancelled = false;
    void (async () => {
      try {
        if (!(await this.gateAndPrepareTurn(record, agent, acpSessionId, translator, hadPriorConversation))) {
          cancelled = true;
          return;
        }
        // Snapshot the model actually in effect after switch confirmation and pending config
        // reconciliation complete, right before sending the prompt to the agent.
        translator.snapshotTurnModel(record, assistant);
        const result = await this.runPrompt(agent, acpSessionId, kept);
        this.log(`[bridge] prompt settled stopReason=${JSON.stringify((result as { stopReason?: string } | undefined)?.stopReason)}`);
        this.finishAgentTurn(record, acpSessionId, translator, result);
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        if (text.includes('agent exited')) {
          translator.endTurn(record, { error: text });
        } else if (text.includes('timed out')) {
          translator.endTurn(record, { error: text });
        } else {
          translator.endTurn(record, { error: text });
        }
      }
    })().finally(() => {
      this.promptsInFlight.delete(record.session.id);
      if (!cancelled) void this.deliverPending(record, agent);
      else void this.flushPendingConfigOnTurnEnd(record, agent);
    });
  }

  /**
   * `agent.prompt` with one recovery step for a stale "active prompt".
   *
   * This is the desync the mid-turn steer used to cause: our record says idle, the
   * agent still has a prompt registered, and it answers `Session already has an
   * active ACP prompt` — which used to surface as a red line at the end of the new
   * reply. A cancel clears the agent's stale prompt; then the prompt runs once.
   */
  private finishAgentTurn(
    record: SessionRecord,
    acpSessionId: string,
    translator: AcpTranslator,
    result: Awaited<ReturnType<AcpClient['prompt']>>,
  ): void {
    translator.recordPromptUsage(record, (result as { usage?: unknown } | undefined)?.usage);
    const outcome = turnOutcome(result, record);
    translator.endTurn(record, outcome);
    if (outcome.interrupted && !record.session.parentID) {
      this.localTap?.markParentCancelled(acpSessionId);
    }
  }

  private async runPrompt(
    agent: AcpClient,
    acpSessionId: string,
    blocks: Parameters<AcpClient['prompt']>[1],
  ): Promise<Awaited<ReturnType<AcpClient['prompt']>>> {
    try {
      return await agent.prompt(acpSessionId, blocks);
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      if (!/already has an active ACP prompt/i.test(text)) throw err;
      this.log(
        `[bridge] the agent still reports an active prompt for ${acpSessionId}; cancelling the stale turn and retrying once`,
      );
      agent.cancel(acpSessionId);
      await new Promise((resolve) =>
        setTimeout(resolve, this.options.stalePromptRetryDelayMs ?? BridgeServer.STALE_PROMPT_RETRY_DELAY_MS),
      );
      return await agent.prompt(acpSessionId, blocks);
    }
  }

  /**
   * Run the next queued prompt for this session. The client only ever sees the
   * hand-off (`session.inbox.delivered`); the turn itself is identical to a
   * steer, so it reuses the same translator.
   */
  private async deliverPending(
    record: SessionRecord,
    agent: AcpClient,
    opts?: { lockHeld?: boolean },
  ): Promise<void> {
    if (record.readOnlyTap) {
      if (opts?.lockHeld) this.promptsInFlight.delete(record.session.id);
      return;
    }
    if (!opts?.lockHeld && this.isSessionBusy(record)) return;
    this.promptsInFlight.add(record.session.id);
    let cancelled = false;
    let ranTurn = false;
    try {
      const next = [...this.pendingInbox.values()].find((entry) => entry.sessionID === record.session.id);
      if (!next) {
        this.promptsInFlight.delete(record.session.id);
        await this.flushPendingConfigOnTurnEnd(record, agent);
        return;
      }
      const translator = this.translators.get(record.session.id);
      if (!translator) return;
      this.clearOutOfTurnTimer(record.session.id);
      const acpSessionId = record.acpSessionId ?? record.session.id;
      const hadPriorConversation = this.hasPriorConversation(record);
      let startedTurn = false;
      try {
        const gateResult = await this.gateAndPrepareTurn(
          record,
          agent,
          acpSessionId,
          translator,
          hadPriorConversation,
          { endTurnOnCancel: false },
        );
        if (!gateResult) {
          cancelled = true;
          record.interruptRequested = false;
          const hasQueued = [...this.pendingInbox.values()].some(
            (entry) => entry.sessionID === record.session.id,
          );
          if (hasQueued) {
            this.emitSessionNotice(
              record.session.id,
              'Model switch cancelled; queued prompt kept in inbox',
            );
          }
          return;
        }
        // Re-check pendingInbox after awaiting confirmation: the user may have cancelled or
        // re-ordered queued items while the dialog was open.
        const ready =
          this.pendingInbox.get(next.inboxID) ??
          [...this.pendingInbox.values()].find((entry) => entry.sessionID === record.session.id);
        if (!ready) return;
        this.pendingInbox.delete(ready.inboxID);
        this.log(`[bridge] delivering queued prompt ${ready.inboxID} (${this.pendingInbox.size} left)`);
        this.hub.emit({
          type: EVENT.inboxDelivered,
          data: { sessionID: record.session.id, inboxID: ready.inboxID },
          location: this.location,
        });
        translator.beginTurn(record);
        startedTurn = true;
        ranTurn = true;
        const queuedBlocks = [
          ...promptParts({ text: ready.text, ...(ready.files && ready.files.length > 0 ? { files: ready.files } : {}) }),
        ];
        const result = await this.runPrompt(agent, acpSessionId, queuedBlocks);
        this.finishAgentTurn(record, acpSessionId, translator, result);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (startedTurn) {
          translator.endTurn(record, { error: reason });
        } else {
          this.log(`[bridge] queued prompt ${next.inboxID} failed before starting: ${reason}`);
          this.emitSessionNotice(record.session.id, `Queued prompt could not start: ${reason}`);
        }
      }
    } finally {
      this.promptsInFlight.delete(record.session.id);
      if (cancelled) {
        await this.flushPendingConfigOnTurnEnd(record, agent);
      }
    }
    if (!cancelled && ranTurn) await this.deliverPending(record, agent);
  }

  /**
   * A valid `SessionStatsInfo` with no activity. The bridge keeps no usage
   * ledger, but the shape must be complete: `/stats` reads `stats.range.from`
   * and `stats.tokens` unguarded.
   */
  private emptyStats(): Record<string, unknown> {
    const now = Date.now();
    const day = 24 * 60 * 60 * 1000;
    return {
      range: { from: now - 30 * day, to: now },
      sessions: this.state.all().length,
      subagents: 0,
      prompts: 0,
      steps: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      cost: 0,
      tools: { mode: 'none' },
      activeDays: 0,
      streak: 0,
      activity: [],
      models: [],
    };
  }

  // ---------------------------------------------------------------- shells

  private startShell(command: string, cwd?: string, sessionId?: string, clientId?: string): ShellRun {
    // The client chooses this id itself (the SDK sends `{id, command}` and expects 204),
    // then matches the `session.shell.started` / `.ended` events against the row it
    // created. Generating our own id made every event land on an id the client had never
    // seen: the row appeared and stayed empty, which is what `!ls` looked like.
    const id = clientId ?? this.state.newId('sh');
    const workdir = cwd ?? this.options.directory;
    const child = spawn(command, {
      cwd: workdir,
      shell: true,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group. `shell: true` means the direct child is a shell,
      // so killing the pid alone leaves whatever it spawned (`!sleep 300`)
      // running with no parent — an orphan when the bridge exits.
      //
      // ★ POSIX only. On Windows `detached` puts the child in a new process group AND
      // detaches it from the console, and the pipes then deliver NOTHING: measured on a
      // Windows 11 VM, `spawn(cmd, {shell: true, detached: true})` exits 0 with an empty
      // stdout while the same call with `detached: false` returns the output. The whole
      // `!command` surface was blank there for that reason. `windowsKillArgs` already
      // handles the tree with `taskkill /T`, so this flag buys nothing on Windows anyway.
      detached: process.platform !== 'win32',
    });
    const record: ShellRun = {
      sessionID: sessionId,
      directory: workdir,
      id,
      command,
      cwd: workdir,
      // `background: true` is what the official session shell records
      // (`packages/core/src/session/shell.ts`), and it is the honest label for a `!command`: the
      // user started it, it is not the agent's foreground work.
      metadata: { background: true },
      shell: process.env.SHELL ?? '/bin/sh',
      file: '',
      status: 'running',
      output: '',
      truncated: false,
      time: { started: Date.now() },
      child,
      pid: child.pid,
    };
    this.shells.set(id, record);

    // ★ A CAP, because the output is held in memory.
    //
    // The official server writes a shell's output to a FILE and pages it by cursor, capping a read
    // at 1 MiB (`packages/core/src/session/shell.ts`: `shell.output(id, { limit: 1024 * 1024 })`).
    // This bridge keeps it in a string, so `!yes` or `!cat huge.log` grew the process until it was
    // killed — and a bridge that dies takes every session with it. Same ceiling as the official
    // read, and the row says it was cut instead of pretending the output ended there.
    const append = (chunk: Buffer): void => {
      if (record.truncated) return;
      record.output += chunk.toString('utf8');
      if (record.output.length > SHELL_OUTPUT_LIMIT) {
        record.output = record.output.slice(0, SHELL_OUTPUT_LIMIT);
        record.truncated = true;
      }
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.on('error', (err) => {
      record.output += `${err.message}\n`;
      this.finishShell(record, 'exited');
    });
    child.on('close', (code) => {
      record.exit = code ?? undefined;
      this.finishShell(record, 'exited');
    });

    // Only for the session that asked: the first-session fallback this replaces put the
    // row in whichever session happened to be first, and the session-scoped route emits
    // for itself, so guessing here also produced two rows.
    if (sessionId) {
      this.emitShellTool(sessionId, record.id, command, workdir, { status: 'running' });
      this.hub.emit({
        type: EVENT.shellStarted,
        id: this.eventIdForShell(record.id),
        data: { sessionID: sessionId, shell: this.shellInfo(record) },
        // The client's store reads `event.metadata` (top level) for non-background
        // shells and hangs it on the message it inserts.
        metadata: {},
        location: this.location,
      });
    }
    return record;
  }

  /**
   * Stop a shell and everything it started.
   *
   * The direct child is a shell (`shell: true`), so a plain `child.kill()`
   * leaves the real command running. Signalling the whole process group is what
   * makes `!sleep 300` actually stop.
   */
  private killShell(record: ShellRun): void {
    const pid = record.child.pid;
    if (pid !== undefined) {
      try {
        process.kill(-pid, 'SIGTERM');
      } catch {
        // Group already gone, or never detached; fall through to the child.
        try {
          record.child.kill('SIGTERM');
        } catch {
          /* already gone */
        }
      }
    }
    if (record.status === 'running') this.finishShell(record, 'killed');
  }

  /**
   * The envelope id a shell event must carry, matched to the shipped client.
   *
   * Read from v2.0.28, not guessed: the transport derives
   *   eventIDFromMessage(id) = id.replace(/^msg_/, 'evt_')
   * and the store derives the inverse, `evt_` -> `msg_`. So the request arrives with
   * `id: msg_abc`, the wait binds by comparing its `eventID` (`evt_abc`) with the event's
   * id, and the store turns that same id back into `msg_abc` to find the row it inserted.
   * Sending the raw `msg_abc` as the envelope id satisfied neither.
   */
  /**
   * The event id for a shell's own events.
   *
   * Both v2 client generations derive the shell MESSAGE id from the event id with
   * `event.id.replace(/^evt_/, "msg_")` (`SessionMessage.ID.fromEvent` in the store, and
   * the same replace in the TUI's rows). Returning the bare `sh_…` id therefore produced
   * a row that pointed at `sh_…` while the store's message is `msg_sh_…`: v2.1's rows
   * appended the row anyway, but v2.2 resolves `props.message(row.messageID)` before
   * rendering it and dropped the row entirely — a `!command` showed nothing at all.
   */
  private eventIdForShell(shellId: string): string {
    if (shellId.startsWith('evt_')) return shellId;
    // The client chooses the shell's message id (`msg_…`) and derives the event id it
    // waits for as `id.replace(/^msg_/, "evt_")`. Mirror that exactly: a bare `sh_…`
    // id has nothing to strip, and blindly prefixing produced `evt_msg_…` where the
    // client expects `evt_…` — either way its wait never resolved.
    const bare = shellId.startsWith('msg_') ? shellId.slice(4) : shellId;
    return `evt_${bare}`;
  }

  /**
   * Record a `!command` as the client's own shell message, keyed by shell id.
   *
   * The published schema gives a shell its **own top-level message type**
   * (`Session.Message.Shell`: `{type:"shell", shellID, command, status, exit?, output?}`), and
   * the TUI matches on `message.type === "shell"` to render it. This is what a reopened
   * transcript is rebuilt from, so a shell stored any other way — a `tool` part, say — came
   * back as a generic tool card without its shell context. Updating in place keeps one row for
   * the whole run, which is also what the client does with `session.shell.ended`.
   */
  private rememberShell(
    record: SessionRecord,
    shell: {
      id: string;
      sessionID: string;
      shellID: string;
      command: string;
      cwd?: string;
      status: 'running' | 'exited' | 'failed';
      exit?: number;
      output?: string;
      created: number;
      completed?: number;
    },
  ): void {
    const existing = this.state.getMessage(record, shell.id);
    const payload: NonNullable<Message['shell']> = {
      shellID: shell.shellID,
      command: shell.command,
      ...(shell.cwd === undefined ? {} : { cwd: shell.cwd }),
      status: shell.status,
      ...(shell.exit === undefined ? {} : { exit: shell.exit }),
      ...(shell.output === undefined ? {} : { output: shell.output }),
    };
    if (existing) {
      existing.shell = payload;
      if (shell.completed !== undefined) {
        existing.time = { created: existing.time.created, completed: shell.completed };
      }
      record.session.time.updated = Date.now();
      record.timeSynthesized = false;
      return;
    }
    this.state.addMessage(record, {
      id: shell.id,
      sessionID: shell.sessionID,
      role: 'assistant',
      time:
        shell.completed === undefined
          ? { created: shell.created }
          : { created: shell.created, completed: shell.completed },
      shell: payload,
    });
  }

  /**
   * The tool row the transcript expands a `!command` in.
   *
   * Read from the shipped source: `packages/tui/src/routes/session/rows.ts` creates a
   * message from `session.shell.started` using `event.id.replace(/^evt_/, "msg_")`, and
   * `packages/tui/src/routes/session/index.tsx` renders that message's tool part with
   * `Shell(props: ToolProps)`, reading `props.metadata.shellID`, `props.input.command`,
   * `props.input.workdir` and `props.part.state.status`, then fetching the text from
   * `/api/shell/:id/output` itself. Emitting only `session.shell.*` created no such part, so
   * there was nothing to expand — the shapes below are copied from our own tool events,
   * which the real-TUI acceptance already proves render.
   */
  private emitShellTool(
    sessionId: string,
    shellId: string,
    command: string,
    workdir: string,
    outcome: { status: 'running' } | { status: 'completed'; output: string } | { status: 'failed'; output: string },
  ): void {
    const assistantMessageID = `msg_${shellId.replace(/^sh_/, 'sh_')}`;
    const id = `part_${shellId}`;
    // Store the row as a real tool part, not just an event. The transcript a client reads after
    // a restart is rebuilt from stored parts (`projectMessage`), so a row that only ever existed
    // in the event stream disappeared from history — which is exactly what `!ls` did: present
    // while live, absent after reopening the session.
    const record = this.state.all().find((candidate) => candidate.session.id === sessionId);
    const started = Date.now();
    if (record) {
      this.rememberShell(record, {
        id: `msg_${shellId}`,
        sessionID: sessionId,
        shellID: shellId,
        command,
        cwd: workdir,
        status: 'running',
        created: started,
      });
    }
    if (outcome.status === 'running') {
      this.hub.emit({
        type: EVENT.toolInputStarted,
        // `evt_` + the shell id, so the client derives `msg_<shellId>` for the row — the
        // same message the `session.shell.started` event lands in.
        id: `evt_${shellId}`,
        data: { sessionID: sessionId, assistantMessageID, id, name: 'shell' },
        location: this.location,
      });
      this.hub.emit({
        type: EVENT.toolInputEnded,
        data: { sessionID: sessionId, assistantMessageID, id, text: JSON.stringify({ command }) },
        location: this.location,
      });
      this.hub.emit({
        type: EVENT.toolCalled,
        data: {
          sessionID: sessionId,
          assistantMessageID,
          id,
          input: { command, workdir },
          executed: true,
          state: undefined,
        },
        location: this.location,
      });
      return;
    }
    if (record) {
      this.rememberShell(record, {
        id: `msg_${shellId}`,
        sessionID: sessionId,
        shellID: shellId,
        command,
        cwd: workdir,
        status: outcome.status === 'completed' ? 'exited' : 'failed',
        exit: outcome.status === 'completed' ? 0 : 1,
        output: outcome.output,
        created: started,
        completed: Date.now(),
      });
    }
    this.hub.emit({
      type: outcome.status === 'completed' ? EVENT.toolSuccess : EVENT.toolFailed,
      data: {
        sessionID: sessionId,
        assistantMessageID,
        id,
        executed: true,
        // The shell's id, which is what `Shell` reads to find its entry and its output.
        metadata: { shellID: shellId },
        // ★ Never `[]`: the spec's `NonEmptyArray`, and opencode v2.3's client throws on an empty
        // tool content (`[r(n[0]), …]` reads `n[0].type`), which also swallows the events after
        // it. A `!command` that printed nothing still gets one empty text entry.
        content: [{ type: 'text', text: outcome.output ?? '' }],
        resultState: undefined,
      },
      location: this.location,
    });
  }

  /** The `session.shell.ended` payload, emitted from one place for both routes. */
  private emitShellEnded(record: ShellRun, sessionId: string | undefined): void {
    // Tell the client this shell is no longer running, without deleting the record.
    //
    // The client's shell row computes `backgroundRunning = Boolean(id && data.shell.get(id))`
    // against its live table, and that table drops ids on the ephemeral `shell.exited` event
    // (packages/schema/src/shell.ts declares Created/Exited/Deleted, with Exited carrying
    // `{id, exit?, status}`). We never emitted it, so a finished `!command` kept a spinner on
    // its card forever — including after the session was reopened. Keeping the record in
    // `/api/shell` matters too: the official viewer's final read after exit comes from
    // `/api/shell/:id/output`, which must still answer.
    this.hub.emit({
      type: EVENT.shellExited,
      id: this.eventIdForShell(record.id),
      data: {
        id: record.id,
        ...(typeof record.exit === 'number' ? { exit: record.exit } : {}),
        status: record.status === 'exited' ? 'exited' : 'killed',
      },
      metadata: {},
      location: this.location,
    });
    if (!sessionId) return;
    this.emitShellTool(sessionId, record.id, record.command, record.cwd, {
      status: record.status === 'exited' ? 'completed' : 'failed',
      output: record.output,
    });
    this.hub.emit({
      type: EVENT.shellEnded,
      id: this.eventIdForShell(record.id),
      data: {
        sessionID: sessionId,
        shell: this.shellInfo(record),
        // Shell.Ended is an opencode v2 event, not the older local-string shape.
        // The shipped v2.0.28 client schema requires a cursor-paged Shell.Output object;
        // `stream-v2.transport.ts` passes it to shellTerminal(), which reads
        // `.output/.cursor/.size/.truncated`. A plain string made all of those undefined
        // and left the single-entry TUI with an empty card even though the command ran.
        output: {
          output: record.output,
          cursor: Buffer.byteLength(record.output, 'utf8'),
          size: Buffer.byteLength(record.output, 'utf8'),
          truncated: false,
        },
      },
      metadata: {},
      location: this.location,
    });
  }

  /**
   * Resolve when the shell settles, or when `ms` is up — whichever first. The session
   * shell route answers only after this, because its response is the client's
   * "the command finished" signal.
   */
  private waitForShell(record: ShellRun, ms: number): Promise<void> {
    if (record.status !== 'running') return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done(): void {
        clearTimeout(timer);
        record.child.removeListener('close', done);
        resolve();
      }
      record.child.once('close', done);
    });
  }

  private finishShell(record: ShellRun, status: ShellRecord['status']): void {
    if (record.status !== 'running') return;
    record.status = status;
    record.time.completed = Date.now();
    if (record.deferEnded) return;
    // One place owns this payload; the session route emits the same thing after it has
    // answered, which is why that route sets `deferEnded`.
    this.emitShellEnded(record, this.state.all()[0]?.session.id);
  }

  /** `ShellInfo`: `child` and the raw transcript stay server-side. */
  private shellInfo(record: ShellRun): ShellRecord {
    return {
      id: record.id,
      command: record.command,
      cwd: record.cwd,
      shell: record.shell,
      file: record.file,
      pid: record.pid,
      exit: record.exit,
      status: record.status,
      // The TUI scopes shells to a session through `metadata.sessionID` — its
      // `data.shell.listBySession()` is what draws the card in a session's transcript —
      // and it opens the output dialog with `entry.location`. Read off the client's own
      // fixture (packages/tui/test/cli/tui/data.test.tsx at v2.0.28), not guessed.
      metadata: record.sessionID ? { sessionID: record.sessionID } : {},
      location: {
        directory: record.directory ?? this.options.directory,
        project: {
          id: projectIdFor(record.directory ?? this.options.directory),
          directory: record.directory ?? this.options.directory,
        },
      },
      // NO `output` here, deliberately. The TUI renders a `!command` as a tool row whose
      // component fetches the text itself from `/api/shell/:id/output` — unless the row's
      // part already carries an `output`, in which case it skips the fetch and yet renders
      // `undefined` for a shell row (packages/tui/src/routes/session/index.tsx: the
      // `Shell`/`ShellDisplay` pair). Sending it here put a value into that part and left
      // the card permanently empty. The output travels by `data.output` on the
      // `session.shell.ended` event and by the cursor-paged `/output` route.
      time: { ...record.time },
    };
  }

  // ---------------------------------------------------------------- agents

  private readonly translators = new Map<string, AcpTranslator>();
  private readonly pendingAgents = new Map<string, Promise<{ agent: AcpClient; sessionId: string }>>();
  /** Ref-counted sessions where bridge-initiated `setConfig` / boot / reload mutes echoed switch side-effects. */
  private readonly mutedConfigUpdateDepth = new Map<string, number>();

  private isConfigUpdateMuted(sessionId: string): boolean {
    return (this.mutedConfigUpdateDepth.get(sessionId) ?? 0) > 0;
  }

  private async withMutedConfigUpdates<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    this.mutedConfigUpdateDepth.set(sessionId, (this.mutedConfigUpdateDepth.get(sessionId) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      const next = (this.mutedConfigUpdateDepth.get(sessionId) ?? 1) - 1;
      if (next <= 0) this.mutedConfigUpdateDepth.delete(sessionId);
      else this.mutedConfigUpdateDepth.set(sessionId, next);
    }
  }
  /** True once any agent has advertised `session/new` config options. */
  private get agentConfigReady(): boolean {
    for (const agent of this.agents.values()) {
      if (agent.hasCatalog()) return true;
    }
    return false;
  }
  /** Live `!` shell commands, keyed by the id handed back to the client. */
  private readonly shells = new Map<string, ShellRun>();
  /** The ids a client remembers, and the agent's id behind each (the one file we write). */
  private readonly sessionMap: SessionMap;
  /** Per-agent directory registry for projects that have no session yet (Add project in the web UI). */
  private readonly projectRegistryPath: string;
  private projectRegistryDirectories: Set<string> | undefined;
  /**
   * Session ids the user deleted. The client keeps its own list across runs and asks for
   * ids this process never created, which we adopt so a remembered tab works — but a tab
   * the user deleted must stay gone, or deleting looks like it failed.
   */
  private readonly deletedSessions = new Set<string>();
  /** Prompts accepted while a turn is running, in arrival order. */
  private readonly pendingInbox = new Map<string, InboxEntry>();
  /**
   * Sessions with an `agent.prompt` in flight (including the gap while
   * `ensureAgent` runs). ACP allows one active prompt per session; a second
   * request queues behind this one.
   */
  private readonly promptsInFlight = new Set<string>();

  /**
   * The backend's title for this session, from the standard `session/list`.
   *
   * That is where ACP carries titles - `session/list` entries are
   * `{sessionId, cwd, title, updatedAt}` - and it replaces reading a backend's
   * own store, which is what used to supply this. Best effort: an agent without
   * `session/list`, or without a title on the entry, leaves the directory
   * basename in place.
   */
  private async applyBackendTitle(record: SessionRecord, agent: AcpClient): Promise<void> {
    try {
      // The session's own directory: after a /cd (or when the map stores the
      // physical path) the launch directory is the wrong bucket, and the lookup
      // silently misses — the same mistake the replayed-config event above fixes.
      const sessions = await agent.listSessions(record.directory ?? this.options.directory);
      const hit = sessions.find((session) => session.sessionId === record.acpSessionId);
      const title = hit?.title;
      if (!title) return;
      // A user rename is an explicit choice and must not be reverted by the agent's
      // session/list snapshot on a later restore or refresh.
      if (record.titleFromUser) return;
      // The agent's own name is authoritative for the derive fallback: even when it
      // equals the current title (a restored/derived name), the first prompt must
      // not replace it with its own text.
      record.titleFromAgent = true;
      if (title === record.session.title) return;
      record.session.title = title;
      this.persistTitle(record);
      this.log(`[bridge] title from the backend: ${title}`);
      this.hub.emit({
        type: EVENT.sessionRenamed,
        data: { sessionID: record.session.id, title },
        location: this.location,
      });
    } catch {
      /* no session/list, or no title: the directory basename stays */
    }
  }

  /** The backend's own name, once it has introduced itself. */
  private backendName(): string {
    for (const agent of this.agents.values()) {
      const name = agent.capabilities.agentName;
      if (name && name !== 'unknown') return name;
    }
    return this.launchName();
  }

  /**
   * What to call the agent when it never introduced itself.
   *
   * ACP makes `agentInfo` a SHOULD, so plenty of agents say nothing. The launch command
   * is then the one piece of identity that is always true and reproducible — it is what
   * the user typed — and it beats the `acp` placeholder, which tells them nothing. It is
   * shown as a single line: secrets in named flags are masked, long commands truncated.
   *
   * ★ It must be the command the USER TYPED, never the executable it resolved to. Building it
   * from `options.command` read the resolved binary path — `dsh fish` became
   * `…/@deepseek-ai/dsh/lib/bin.js fish`, and because `displayAgentCommand` keeps only the
   * basename, the footer/`/api/agent`/message rows said `bin.js fish` (measured on the owner's
   * host: a restored endpoint registered by binary path produced exactly that label). Identity and
   * executable are two different strings; `agentBinding()` is the one that speaks identity, so the
   * map, the "this session belongs to …" guard and this name all compare the same spelling.
   */
  private launchName(): string {
    const binding = this.agentBinding();
    const command = [binding.command, ...binding.args].filter(Boolean).join(' ');
    return displayAgentCommand(command) || PLACEHOLDER_BACKEND;
  }

  /**
   * The agent changed its own session configuration: a model fallback under rate
   * limits, a mode switch after planning, options adjusted from what it learned
   * mid-turn.
   *
   * ACP sends the **complete** config state with the update, so ours is replaced
   * rather than merged. The UI then has to be moved with the event its store
   * actually reads for this — `session.model.selected`, which writes
   * `session.info[id].model` (the composer and the context meter read that).
   */
  private commandListForDirectory(directory: string): Array<{ name: string; description?: string }> {
    const records = this.state
      .all()
      .filter((candidate) => (candidate.directory ?? this.options.directory) === directory);
    const seen = new Set<string>();
    const commands: Array<{ name: string; description?: string }> = [];
    for (const candidate of records) {
      for (const command of candidate.commands ?? []) {
        if (seen.has(command.name)) continue;
        seen.add(command.name);
        commands.push({
          name: command.name,
          ...(command.description !== undefined ? { description: command.description } : {}),
        });
      }
    }
    return commands;
  }

  private modelCatalogFingerprint(record: SessionRecord): string {
    const { models } = this.modelCatalog(record);
    // Sort stably so per-session currentModelId move-to-front doesn't trigger catalog refetches.
    const normalized = models
      .map((model) => ({
        providerID: String(model['providerID'] ?? ''),
        modelID: String(model['modelID'] ?? model['id'] ?? ''),
        name: String(model['name'] ?? ''),
        variants: model['variants'] ?? [],
        limit: model['limit'] ?? {},
      }))
      .sort((a, b) =>
        `${a.providerID}\0${a.modelID}\0${a.name}`.localeCompare(
          `${b.providerID}\0${b.modelID}\0${b.name}`,
        ),
      );
    return JSON.stringify(normalized);
  }

  private agentCatalogFingerprint(record: SessionRecord): string {
    const entries = this.agentCatalog(record).map((entry) => ({
      id: entry['id'],
      ...(entry['value'] !== undefined ? { value: entry['value'] } : {}),
      name: entry['name'],
      ...(entry['description'] !== undefined ? { description: entry['description'] } : {}),
    }));
    return JSON.stringify(entries);
  }

  private locationForDirectory(directory: string): Location {
    return {
      directory,
      project: {
        id: projectIdFor(directory),
        directory,
        canonical: directory,
      },
    };
  }

  private emitIfFingerprintChanged(
    cache: Map<string, string>,
    directory: string,
    fingerprint: string,
    type: string,
    location: Location,
  ): boolean {
    if (cache.get(directory) === fingerprint) return false;
    cache.set(directory, fingerprint);
    this.hub.emit({ type, data: {}, location });
    return true;
  }

  private emitModelUpdated(record: SessionRecord): void {
    const directory = record.directory ?? this.location.directory;
    // The session's own directory, not the bridge's launch one: the client
    // keys the catalog by this event's location, and `local.model.available()`
    // looks the selection up under the SESSION's directory. The two differ
    // after a /cd or when the map stores the physical path (on macOS
    // /private/var vs /var) — with the launch location here, the refreshed
    // catalog landed under a key nothing reads and the composer stayed locked.
    this.emitIfFingerprintChanged(
      this.lastModelFingerprints,
      directory,
      this.modelCatalogFingerprint(record),
      EVENT.modelUpdated,
      this.locationForDirectory(directory),
    );
  }

  private emitAgentUpdated(record: SessionRecord): void {
    const directory = record.directory ?? this.location.directory;
    this.emitIfFingerprintChanged(
      this.lastAgentFingerprints,
      directory,
      this.agentCatalogFingerprint(record),
      EVENT.agentUpdated,
      this.locationForDirectory(directory),
    );
  }

  private emitAgentSelected(record: SessionRecord, agent: string, previous?: string): void {
    this.hub.emit({
      type: EVENT.agentSelected,
      data: {
        sessionID: record.session.id,
        agent,
        ...(previous ? { previous } : {}),
      },
      location: this.location,
    });
  }

  private applyAgentModeUpdate(record: SessionRecord, nextMode: string | undefined): void {
    // ★ The id is stored and reported in its SHORT form, the same one `agentCatalog` shows and
    // `applyRequestedMode` accepts. `copilot --acp` announces its modes as documentation URLs
    // (`…/session-modes#agent`), so comparing the raw id against the shortened `session.agent`
    // never matched: every `current_mode_update` looked like a switch, and the transcript grew a
    // `Switched agent from Agent to Https://…` line under every user message — alternating, because
    // the next raw report then read as a switch back. The URL is only ever needed when SENDING it
    // back to the agent, which `applyRequestedMode` does by translating from the short form.
    const mode = nextMode ? readableModeId(nextMode) : undefined;
    if (!mode || mode === record.session.agent || this.isConfigUpdateMuted(record.session.id)) {
      return;
    }
    const previousMode = record.session.agent;
    record.session.agent = mode;
    this.log(`[bridge] agent switched the mode -> ${mode}`);
    this.emitAgentSelected(record, mode, previousMode);
  }
  private applyConfigOptionUpdate(record: SessionRecord, agent: AcpClient, update: SessionUpdate): void {
    const options = Array.isArray(update['configOptions'])
      ? (update['configOptions'] as SessionConfigOption[])
      : undefined;
    if (!options) {
      this.log('[bridge] config_option_update without a configOptions array; ignoring');
      return;
    }
    const prevOptions = agent.configOptionsFor(record.acpSessionId);
    const prevModeOpt = prevOptions.find(isModeOption);
    const prevModel = modelFromConfigOptions(prevOptions);
    {
      // One line per update: which option changed and to what. Without it "the variant flickered
      // three times" has no evidence to look at — the TUI's `Switched variant to X` lines come from
      // `emitModelUpdated` below, and WHICH update produced each one is invisible from outside.
      const effort = options.find(isEffortOption);
      const model = options.find((o) => o.category === 'model' || (o.id ?? o.configId) === 'model');
      this.log(
        `[bridge] config_option_update: model=${String(model?.currentValue ?? '?')} ` +
          `effort=${String(effort?.currentValue ?? '(none)')} (${options.length} option(s))`,
      );
    }
    const prevModeChoiceIds = prevModeOpt
      ? selectChoicesOf(prevModeOpt).map((c) => c.value).join('\u0000')
      : '';
    const prevEffort = variantFromConfigOptions(prevOptions);
    agent.applyConfigOptions(record.acpSessionId ?? record.session.id, options);
    const updatedModel = modelFromConfigOptions(options);
    if (
      prevModel &&
      updatedModel &&
      (prevModel.providerID !== updatedModel.providerID || prevModel.modelID !== updatedModel.modelID)
    ) {
      this.translators.get(record.session.id)?.clearContextWindow(record.session.id);
    }
    if (
      options.some(
        (option) =>
          option.category === 'model' || (option.id ?? option.configId) === 'model' || isEffortOption(option),
      )
    ) {
      this.emitModelUpdated(record);
    }

    const nextModeOpt = options.find(isModeOption);
    if (nextModeOpt) {
      const nextChoiceIds = selectChoicesOf(nextModeOpt).map((c) => c.value).join('\u0000');
      if (nextChoiceIds && nextChoiceIds !== prevModeChoiceIds) {
        this.emitAgentUpdated(record);
      }
      this.applyAgentModeUpdate(record, modeFromConfigOptions(options));
    }
    if (this.isConfigUpdateMuted(record.session.id)) {
      return;
    }

    const model = modelFromConfigOptions(options);
    // What the session was using a moment ago. A session created before the agent reported its
    // models has `record.model` unset (the `acp/default` placeholder is deliberately not stored
    // — storing it is what made the assistant footer print `acp/unknown`). The model it *was*
    // effectively on is then the placeholder, and the client needs that in `previous` to render
    // "switched from X"; falling back to it keeps that honest without re-poisoning `record.model`.
    const previousModel = record.model ?? { providerID: PLACEHOLDER_BACKEND, modelID: 'default' };
    const previousRef: Record<string, unknown> = {
      id: previousModel.modelID,
      modelID: previousModel.modelID,
      providerID: previousModel.providerID,
      ...(previousModel.variant ? { variant: previousModel.variant } : {}),
    };
    if (!model || (model.providerID === previousModel.providerID && model.modelID === previousModel.modelID)) {
      const agentEffort = variantFromConfigOptions(options);
      const currentVariant = normalizeVariant(record.model?.variant);
      if (
        record.model &&
        record.pendingVariant === undefined &&
        agentEffort !== prevEffort &&
        agentEffort !== currentVariant &&
        !(currentVariant === undefined && agentEffort === 'off')
      ) {
        const nextModel: SessionMapModel = {
          providerID: record.model.providerID,
          modelID: record.model.modelID,
          ...(agentEffort ? { variant: agentEffort } : {}),
        };
        this.setSessionModel(record, nextModel);
        this.emitModelSelected(record, nextModel, previousRef);
      }
      this.log(`[bridge] agent updated ${options.length} config option(s); model unchanged`);
      return;
    }

    // The client renders "switched to <name>" from this event, and the reference we
    // track is only `{providerID, modelID}` — so the line said "已切换到 undefined".
    // Merge in the catalog entry, which is where the human name lives.
    const candidateVariant = normalizeVariant(record.model?.variant ?? record.pendingVariant);
    const variant =
      candidateVariant && this.modelSupportsVariant(record, model.providerID, model.modelID, candidateVariant)
        ? candidateVariant
        : undefined;
    const nextModel: SessionMapModel = { ...model, ...(variant ? { variant } : {}) };
    this.setSessionModel(record, nextModel);
    this.log(`[bridge] agent switched the model -> ${model.providerID}/${model.modelID}`);
    this.emitModelSelected(record, nextModel, previousRef);
  }

  /**
   * The record's translator, created on demand and NOT wired to an agent.
   *
   * Split out of `attachTranslator` for exactly one case: a turn that cannot start
   * at all (the agent process fails to spawn, initialize, or answer `session/new`).
   * The user's message is already on screen by then, and without a translator there
   * was nothing that could put the failure next to it — the request rejected, the
   * transcript stayed empty, and the screen kept a user row followed by nothing
   * forever (AGENTS.md §5.1's second silent-failure path). With this the prompt path
   * can open a turn and close it with the error, the same shape a rejected
   * `session/prompt` produces.
   */
  private translatorFor(record: SessionRecord, agentName: string | undefined): AcpTranslator {
    const existing = this.translators.get(record.session.id);
    if (existing) {
      // A translator created for a failed start carries the placeholder name; the
      // real one arrives with the agent that eventually starts (a retry).
      existing.setAgentName(agentName);
      return existing;
    }
    const translator = new AcpTranslator(
      this.state,
      this.hub,
      this.location,
      this.log,
      agentName || PLACEHOLDER_BACKEND,
      // The agent's `session_info_update` title must reach the map too: whichever source
      // wins in memory, the map keeps the latest name for a restore.
      (rec) => this.persistTitle(rec),
      // Lazily arm `--bridge-local-tap` only once a root session actually triggers or wakes a subagent.
      (rec, hintChildId) => {
        const agent = this.agents.get(rec.session.id);
        if (agent) this.maybeRegisterLocalTapParent(rec, agent, hintChildId);
      },
      (_rootRecord, childSessionId, cardTitle) => {
        const childRecord = this.recordForAgentSession(childSessionId);
        if (childRecord) this.maybeAdoptChildCardTitle(childRecord, cardTitle);
      },
      (rec, info) => {
        this.maybeEmitArtifactUpdated(rec, info);
      },
    );
    this.translators.set(record.session.id, translator);
    return translator;
  }

  private formatAcpLog(line: string): string {
    return line.startsWith('[acp] ') ? line : `[acp] ${line}`;
  }

  private wireAgentLogging(agent: AcpClient): void {
    if (this.loggedAgents.has(agent)) return;
    this.loggedAgents.add(agent);
    if (agent.listenerCount('log') === 0) {
      agent.on('log', (line) => this.log(this.formatAcpLog(line)));
    }
    agent.on('exit', ({ code }) => {
      this.log(`[acp] agent exited code=${code}`);
      this.evictFromPool(agent);
    });
  }

  /** Remove `agent` from `this.pools` by identity so a disposed/exited client is never reused. */
  private evictFromPool(agent: AcpClient): void {
    for (const [key, pooled] of this.pools) {
      if (pooled === agent) {
        this.pools.delete(key);
        this.poolReady.delete(key);
      }
    }
  }

  /** Abort in-flight agent setup if `record` was deleted concurrently, avoiding ghost refs/pools. */
  private async abortIfDeleted(
    record: SessionRecord,
    agent: AcpClient,
    unregisteredAcpSessionId?: string,
  ): Promise<void> {
    if (!this.deletedSessions.has(record.session.id)) return;
    if (unregisteredAcpSessionId) {
      try {
        await agent.deleteSession(unregisteredAcpSessionId);
        this.log(`[bridge] agent released session ${unregisteredAcpSessionId}`);
      } catch (err) {
        this.log(`[bridge] agent could not release ${unregisteredAcpSessionId}: ${String(err)}`);
      }
    }
    if (![...this.agents.values()].includes(agent)) {
      this.evictFromPool(agent);
      await agent.dispose().catch(() => undefined);
    }
    throw new Error(`session ${record.session.id} was deleted`);
  }

  /** Collect `root` and any `parentID` descendants in post-order (children first, `root` last). */
  private collectSessionSubtree(root: SessionRecord): SessionRecord[] {
    const allRecords = this.state.all();
    const collected: SessionRecord[] = [];
    const visited = new Set<string>();
    const visit = (node: SessionRecord): void => {
      if (visited.has(node.session.id)) return;
      visited.add(node.session.id);
      for (const candidate of allRecords) {
        if (candidate.session.parentID === node.session.id) {
          visit(candidate);
        }
      }
      collected.push(node);
    };
    visit(root);
    return collected;
  }

  /** Remove all per-session bridge state for `target`, returning its agent release info if attached. */
  private cleanupDeletedSession(target: SessionRecord): { agent: AcpClient; acpId: string } | undefined {
    const id = target.session.id;
    const agent = this.agents.get(id);
    // Same fallback the resume path uses: the ACP id, or ours if the agent never
    // told us one. Fall back to SessionMap when a pre-created resumed tab or failed restore
    // has not bound `target.acpSessionId` in memory yet.
    const mappedAcpId = target.acpSessionId ?? this.sessionMap.acpIdFor(id);
    const acpId = mappedAcpId ?? id;
    // Remember that this one is gone. The client keeps its own list, and the adopt path
    // would otherwise hand the tab straight back, which makes deleting look broken.
    this.deletedSessions.add(id);
    if (mappedAcpId) this.deletedSessions.add(mappedAcpId);
    if (target.session.parentID === undefined && target.acpSessionId) {
      this.localTap?.unregisterParent(target.acpSessionId);
    }
    // And forget the pair (plus its scoped `session sync` alias), so neither the map nor
    // `oc-acp-client session sync` can resurrect the deleted session on a later run without
    // poisoning other agents or directories that happen to share the same raw ACP id.
    const deletedDir =
      target.directory ||
      this.sessionMap.directoryFor(id) ||
      target.session.directory ||
      this.options.directory;
    const deletedAgent = target.agent ?? this.sessionMap.agentFor(id) ?? this.agentBinding();
    const scopedAlias =
      mappedAcpId && deletedDir ? importedVisibleId(deletedAgent, deletedDir, mappedAcpId) : undefined;
    this.sessionMap.forget(
      id,
      ...(mappedAcpId ? [mappedAcpId] : []),
      ...(scopedAlias ? [scopedAlias] : []),
    );
    this.agents.delete(id);
    this.translators.delete(id);
    if (target.acpSessionId) this.acpRecords.delete(target.acpSessionId);
    const prevWired = this.wiredTranslators.get(id);
    this.wiredTranslators.delete(id);
    if (prevWired) this.detachUnusedAgentRouter(prevWired);
    if (agent && agent !== prevWired) this.detachUnusedAgentRouter(agent);
    this.clearOutOfTurnTimer(id);
    this.activeChildTurns.delete(id);
    this.clearLoadingNotice(id);
    this.supersedeSwitchConfirm(id);
    this.cancelPendingPermissions(id);
    this.cancelPendingForms(id);
    for (const [inboxId, entry] of [...this.pendingInbox]) {
      if (entry.sessionID === id) this.pendingInbox.delete(inboxId);
    }
    this.startupViewedIds.delete(id);
    if (this.focus?.id === id) this.focus = undefined;
    if (this.lastViewedSessionId === id) this.lastViewedSessionId = undefined;
    if (this.foregroundSessionId === id) this.foregroundSessionId = undefined;
    if (this.lastPromptedSessionId === id) this.lastPromptedSessionId = undefined;
    this.state.removeSession(id);
    return agent && acpId ? { agent, acpId } : undefined;
  }

  private detachAgentRouter(agent: AcpClient): void {
    const router = this.agentRouters.get(agent);
    if (!router) return;
    agent.off('update', router.onUpdate);
    agent.off('child', router.onChild);
    this.agentRouters.delete(agent);
  }

  private detachUnusedAgentRouter(agent: AcpClient): void {
    for (const active of this.agents.values()) {
      if (active === agent) return;
    }
    this.detachAgentRouter(agent);
  }

  private wireAgentRouter(agent: AcpClient): void {
    if (this.agentRouters.has(agent)) return;
    const onUpdate = (acpSessionId: string, update: SessionUpdate): void => {
      const target = this.recordForAgentSession(acpSessionId);
      if (!target || this.agents.get(target.session.id) !== agent) {
        // "never degrade silently": with one connection per agent program, a frame whose ACP
        // session no record owns is the shape the unbound-tab leak used to take. One line per
        // session id, because a replay is thousands of frames.
        this.noteUnroutedSession(acpSessionId);
        return;
      }
      const translator = this.attachTranslator(target, agent);
      this.applyAgentUpdate(target, agent, translator, update);
    };
    const onChild = (rootSessionId: string, event: ChildSessionEvent): void => {
      this.handleChildUpdate(rootSessionId, agent, event);
    };
    this.agentRouters.set(agent, { onUpdate, onChild });
    agent.on('child', onChild);
    agent.on('update', onUpdate);
    this.wireAgentLogging(agent);
  }

  /**
   * Does one frame from the (shared) agent connection belong to THIS record?
   *
   * ★ Not "is there a binding?". `AcpClient` is pooled per agent program, so one connection
   * carries several records' sessions and a listener must decide per frame. The old test —
   * `if (record.acpSessionId && sessionId !== record.acpSessionId) return;` — accepted EVERYTHING
   * for a record with no binding. Measured on the owner's host after `cbc8976`: the unbound tab
   * (a failed restore) took the loaded conversation's whole `session/load` replay, rendered it as its own
   * transcript (3179 updates) and spun forever, because the first chunk called `beginTurn` and no
   * prompt would ever call `endTurn`.
   *
   * The one legitimate window for an unbound record is its own `session/new` (notifications for
   * the fresh id arrive before the response names it). `bindingNewSession` is exactly that window,
   * and even inside it a session another record already owns is not ours.
   */
  private ownsAgentSession(record: SessionRecord, agentSessionId: string): boolean {
    if (record.acpSessionId !== undefined) return agentSessionId === record.acpSessionId;
    if (record.bindingNewSession !== true) return false;
    const owner = this.bridgeIdForAgentSession(agentSessionId);
    return owner === undefined || owner === record.session.id;
  }

  /** Report the FIRST foreign frame of a `record × agent session` pair; a replay has thousands. */
  private noteForeignUpdate(record: SessionRecord, agentSessionId: string): void {
    const key = `${record.session.id}\u0000${agentSessionId}`;
    if (this.foreignUpdatesReported.has(key)) return;
    this.foreignUpdatesReported.add(key);
    this.log(
      `[bridge] ignoring updates for '${agentSessionId}' on '${record.session.id}': this tab has no ` +
        `agent session yet, and one agent connection carries every tab`,
    );
  }

  /** Report a frame whose ACP session no record on this connection owns; once per session id. */
  private noteUnroutedSession(agentSessionId: string): void {
    const key = `\u0000${agentSessionId}`;
    if (this.foreignUpdatesReported.has(key)) return;
    this.foreignUpdatesReported.add(key);
    this.log(
      `[bridge] ignoring updates for '${agentSessionId}': no tab on this connection owns it ` +
        `(one agent connection carries every tab)`,
    );
  }


  /** Handle one `opencode/session/child_update` (or synthetic local tap event) for `rootAcpSessionId`. */
  private handleChildUpdate(
    rootAcpSessionId: string,
    agent: AcpClient,
    event: ChildSessionEvent,
    options?: { readOnlyTap?: boolean },
  ): void {
    const rootRecord = this.recordForAgentSession(rootAcpSessionId);
    if (!rootRecord || this.agents.get(rootRecord.session.id) !== agent) return;
    const childAcpId =
      typeof event.childSessionId === 'string' && event.childSessionId.length > 0
        ? event.childSessionId
        : undefined;
    if (!childAcpId || this.deletedSessions.has(childAcpId)) return;

    const parentCandidate =
      typeof event.parentSessionId === 'string' && event.parentSessionId.length > 0
        ? this.recordForAgentSession(event.parentSessionId)
        : undefined;
    const parentRecord = parentCandidate ?? rootRecord;

    let childRecord = this.recordForAgentSession(childAcpId);
    if (!childRecord) {
      const directory = parentRecord.directory ?? parentRecord.session.directory ?? this.options.directory;
      const location: Location = {
        directory,
        project: { id: projectIdFor(directory), directory, canonical: directory },
      };
      const initialTitle =
        typeof event.title === 'string' && event.title.trim().length > 0 ? event.title.trim() : 'Subagent';
      childRecord = this.state.createSession(location, initialTitle);
      childRecord.session.parentID = parentRecord.session.id;
      this.bindAgentSessionId(childRecord, childAcpId);
      childRecord.directory = directory;
      childRecord.agent = parentRecord.agent;
      childRecord.backendName = parentRecord.backendName;
      if (parentRecord.model && this.isRealModel(parentRecord.model)) {
        this.setSessionModel(childRecord, parentRecord.model, { persist: false });
      }
      if (typeof event.title === 'string' && event.title.trim().length > 0) {
        childRecord.titleFromAgent = true;
      }
      if (options?.readOnlyTap) childRecord.readOnlyTap = true;

      this.agents.set(childRecord.session.id, agent);
      this.attachTranslator(childRecord, agent);

      // Emit session.created BEFORE any child turn/part events so OpenCode's createData
      // store attaches live parts cleanly without suppressing hydration.
      this.hub.emit({
        type: EVENT.sessionCreated,
        data: { sessionID: childRecord.session.id, session: childRecord.session },
        location: this.location,
      });
    } else {
      if (options?.readOnlyTap) childRecord.readOnlyTap = true;
      const nextTitle = typeof event.title === 'string' ? event.title.trim() : '';
      if (nextTitle && nextTitle !== childRecord.session.title && !childRecord.titleFromUser) {
        childRecord.session.title = nextTitle;
        childRecord.titleFromAgent = true;
        this.hub.emit({
          type: EVENT.sessionRenamed,
          data: { sessionID: childRecord.session.id, title: nextTitle },
          location: this.location,
        });
      }
    }

    const childTranslator = this.attachTranslator(childRecord, agent);

    if (event.type === 'status') {
      if (event.status === 'created' || event.status === 'running') {
        this.activeChildTurns.add(childRecord.session.id);
        if (!childRecord.busy) childTranslator.beginTurn(childRecord);
      } else if (
        event.status === 'completed' ||
        event.status === 'failed' ||
        event.status === 'interrupted'
      ) {
        this.activeChildTurns.delete(childRecord.session.id);
        if (!this.promptsInFlight.has(childRecord.session.id)) {
          if (event.status === 'failed' && !childRecord.busy && childRecord.messages.length === 0) {
            childTranslator.beginTurn(childRecord);
          }
          // Call recordPromptUsage BEFORE usage_update so session.tokens transitions
          // straight to exact billing totals instead of flashing a provisional context snapshot.
          if (event.turnUsage) {
            childTranslator.recordPromptUsage(childRecord, event.turnUsage);
          }
          if (typeof event.lastContextTokens === 'number' && Number.isFinite(event.lastContextTokens) && event.lastContextTokens > 0) {
            childTranslator.apply(childRecord, {
              sessionUpdate: 'usage_update',
              used: event.lastContextTokens,
            });
          }
          if (childRecord.busy) {
            if (event.status === 'interrupted') childRecord.interruptRequested = true;
            childTranslator.endTurn(
              childRecord,
              event.status === 'failed'
                ? { error: event.error?.message ?? 'subagent failed' }
                : event.status === 'interrupted'
                  ? { interrupted: true }
                  : {},
            );
            void this.deliverPending(childRecord, agent);
          }
        }
      }
    } else if (event.type === 'update' && event.update) {
      this.activeChildTurns.add(childRecord.session.id);
      if (!childRecord.busy) childTranslator.beginTurn(childRecord);
      this.applyAgentUpdate(childRecord, agent, childTranslator, event.update as SessionUpdate, {
        skipOutOfTurnSettle: true,
      });
    }

    const parentTranslator = this.attachTranslator(parentRecord, agent);
    if (options?.readOnlyTap) parentTranslator.setChildSessionUpdates(true);
    const matchedCardTitle = parentTranslator.applyChildUpdate(parentRecord, event, childRecord.session.id);
    if (matchedCardTitle) {
      this.maybeAdoptChildCardTitle(childRecord, matchedCardTitle);
    }
  }

  private maybeAdoptChildCardTitle(childRecord: SessionRecord, matchedCardTitle: string): void {
    if (
      matchedCardTitle &&
      childRecord.session.title === 'Subagent' &&
      !childRecord.titleFromAgent &&
      !childRecord.titleFromUser
    ) {
      childRecord.session.title = matchedCardTitle;
      childRecord.titleFromAgent = true;
      this.hub.emit({
        type: EVENT.sessionRenamed,
        data: { sessionID: childRecord.session.id, title: matchedCardTitle },
        location: this.location,
      });
    }
  }

  private hasAgyAgentIdentity(): boolean {
    for (const agent of this.agents.values()) {
      if (isAgyAgentName(agent.capabilities.agentName)) return true;
    }
    return false;
  }

  private isAgyArtifactsEnabled(): boolean {
    return (
      Boolean(this.options.agyArtifactsDir) ||
      isAgyAgentCommand(this.options.command, this.options.typedCommand) ||
      this.hasAgyAgentIdentity()
    );
  }

  private agyArtifactsAppDataDir(): string {
    return (
      this.options.agyArtifactsDir ??
      this.options.localSubagentTapDir ??
      resolveAgyAppDataDir(this.options.args ?? [])
    );
  }

  private agyArtifactStore(): AgyArtifactStore {
    const bindings: AgySessionBinding[] = [];
    for (const record of this.state.all()) {
      if (record.acpSessionId) {
        bindings.push({ sessionID: record.session.id, acpSessionId: record.acpSessionId });
      }
    }
    return createAgyArtifactStore(this.agyArtifactsAppDataDir(), bindings);
  }

  private maybeEmitArtifactUpdated(
    record: SessionRecord,
    info: {
      toolName: string;
      reportedName?: string;
      input: unknown;
      locations?: unknown;
      metadata?: Record<string, unknown>;
    },
  ): void {
    if (!this.isAgyArtifactsEnabled() || !record.acpSessionId) return;
    if (!isArtifactWriteTool(info.toolName, info.reportedName)) return;
    const appDataDir = this.agyArtifactsAppDataDir();
    const baseDir = record.directory ?? this.options.directory;
    const emittedRelPaths = new Set<string>();
    for (const candidate of extractArtifactCandidatePaths(info.input, info.locations, info.metadata)) {
      const relPath = resolveBrainArtifactRelPath(appDataDir, record.acpSessionId, candidate, baseDir);
      if (!relPath || emittedRelPaths.has(relPath)) continue;
      emittedRelPaths.add(relPath);
      this.hub.emit({
        type: EVENT.artifactUpdated,
        data: {},
        location: this.location,
      });
      this.hub.emit({
        type: EVENT.tuiToastShow,
        data: {
          message: `Artifact updated: ${relPath} — /artifact to review`,
          variant: 'info',
        },
        location: this.location,
      });
    }
  }

  enableLocalSubagentTap(): void {
    if (this.localSubagentTapEnabled) return;
    this.localSubagentTapEnabled = true;
    for (const [sessionId, translator] of this.translators) {
      const record = this.state.get(sessionId);
      const agent = this.agents.get(sessionId);
      translator.setChildSessionUpdates(
        Boolean(agent?.capabilities.childSessionUpdates) || Boolean(record?.readOnlyTap) || true,
      );
    }
  }

  private ensureLocalTap(): LocalSubagentTap | undefined {
    if (!this.localSubagentTapEnabled || this.closing) return undefined;
    if (!this.localTap) {
      const appDataDir =
        this.options.localSubagentTapDir ?? resolveAgyAppDataDir(this.options.args ?? []);
      this.log(`[bridge] local tap activated (appDataDir=${appDataDir})`);
      this.localTap = new LocalSubagentTap({
        appDataDir,
        startedAtMs: this.startedAtMs,
        ...(this.options.localSubagentTapPollMs !== undefined
          ? { pollIntervalMs: this.options.localSubagentTapPollMs }
          : {}),
        onChildEvent: (rootAcpSessionId, event) => {
          const rootRecord = this.recordForAgentSession(rootAcpSessionId);
          const agent = rootRecord ? this.agents.get(rootRecord.session.id) : undefined;
          if (!rootRecord || !agent) return;
          this.handleChildUpdate(rootAcpSessionId, agent, event, { readOnlyTap: true });
        },
        onLog: (line) => this.log(line),
      });
    }
    return this.localTap;
  }

  private maybeRegisterLocalTapParent(
    record: SessionRecord,
    agent: AcpClient,
    hintChildUuid?: string,
  ): void {
    if (
      !this.localSubagentTapEnabled ||
      record.session.parentID !== undefined ||
      !record.acpSessionId ||
      agent.capabilities.childSessionUpdates
    ) {
      return;
    }
    this.ensureLocalTap()?.registerParent(record.acpSessionId, hintChildUuid);
  }

  private attachTranslator(record: SessionRecord, agent: AcpClient): AcpTranslator {
    const translator = this.translatorFor(
      record,
      agent.capabilities.agentName === 'unknown' ? this.launchName() : agent.capabilities.agentName,
    );
    translator.setChildSessionUpdates(
      agent.capabilities.childSessionUpdates ||
        Boolean(record.readOnlyTap) ||
        this.localSubagentTapEnabled,
    );
    const prevAgent = this.wiredTranslators.get(record.session.id);
    if (prevAgent === agent && this.agentRouters.has(agent)) return translator;
    this.wiredTranslators.set(record.session.id, agent);
    if (prevAgent && prevAgent !== agent) {
      this.detachUnusedAgentRouter(prevAgent);
    }
    this.wireAgentRouter(agent);
    return translator;
  }

  /** Apply one `session/update` routed to `record` (live or drained from pre-bind buffer). */
  private applyAgentUpdate(
    record: SessionRecord,
    agent: AcpClient,
    translator: AcpTranslator,
    update: SessionUpdate,
    options?: { skipOutOfTurnSettle?: boolean },
  ): void {
    // The agent changed its own configuration. That is session state, not
    // transcript, so it must not reach the translator (which would log it as
    // an unknown update and drop it).
    if (update.sessionUpdate === UPDATE.configOptionUpdate) {
      this.applyConfigOptionUpdate(record, agent, update);
      return;
    }
    if (update.sessionUpdate === UPDATE.currentModeUpdate) {
      const nextMode = typeof update['currentModeId'] === 'string' ? update['currentModeId'] : undefined;
      if (nextMode && record.acpSessionId) {
        agent.applyCurrentMode(record.acpSessionId, nextMode);
        this.applyAgentModeUpdate(record, nextMode);
      }
      return;
    }
    // The agent's slash commands (dsh advertises ~45, most of them skill runners).
    // Store them per session and tell the client to re-read `GET /api/command`: its
    // store has a dedicated `command.updated` case that invalidates and re-syncs
    // exactly that route, which is how these reach the palette — previously they were
    // logged and dropped, so the agent's own commands (its skill runners) could never be triggered from
    // this TUI while the same agent's own web UI runs them fine.
    if (update.sessionUpdate === UPDATE.availableCommandsUpdate) {
      const raw = update['availableCommands'] as
        | Array<{ name?: unknown; description?: unknown; input?: { hint?: unknown } }>
        | undefined;
      const commands = (raw ?? [])
        .filter((cmd): cmd is { name: string; description?: string; input?: { hint?: string } } =>
          typeof cmd?.name === 'string' && cmd.name.length > 0)
        .map((cmd) => ({
          name: cmd.name,
          ...(typeof cmd.description === 'string' ? { description: cmd.description } : {}),
          ...(typeof cmd.input?.hint === 'string' ? { input: { hint: cmd.input.hint } } : {}),
        }));
      record.commands = commands;
      const directory = record.directory ?? this.options.directory;
      const fingerprint = JSON.stringify(this.commandListForDirectory(directory));
      if (
        this.emitIfFingerprintChanged(
          this.lastCommandFingerprints,
          directory,
          fingerprint,
          EVENT.commandUpdated,
          this.location,
        )
      ) {
        this.log(`[bridge] agent offers ${commands.length} slash command(s)`);
      }
      return;
    }
    const prevContextWindow = translator.contextWindowFor(record.session.id);
    translator.apply(record, update);
    if (translator.contextWindowFor(record.session.id) !== prevContextWindow) {
      this.emitModelUpdated(record);
    }
    if (!options?.skipOutOfTurnSettle && !this.promptsInFlight.has(record.session.id) && record.busy) {
      this.scheduleOutOfTurnSettle(record, agent);
    }
  }

  private clearOutOfTurnTimer(sessionId: string): void {
    const existing = this.outOfTurnTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      this.outOfTurnTimers.delete(sessionId);
    }
  }

  private hasPendingSessionInteraction(sessionId: string): boolean {
    for (const perm of this.pendingPermissions.values()) {
      if (perm.sessionId === sessionId) return true;
    }
    for (const form of this.pendingForms.values()) {
      if (form.form.sessionID === sessionId) return true;
    }
    return false;
  }

  private canSettleOutOfTurn(sessionId: string, record: SessionRecord): boolean {
    if (this.closing || this.promptsInFlight.has(sessionId) || this.activeChildTurns.has(sessionId) || !record.busy) {
      return false;
    }
    if (this.hasPendingSessionInteraction(sessionId)) return false;
    if (this.translators.get(sessionId)?.hasOpenToolCalls(record)) return false;
    return true;
  }

  private scheduleOutOfTurnSettle(record: SessionRecord, agent: AcpClient): void {
    const sessionId = record.session.id;
    this.clearOutOfTurnTimer(sessionId);
    if (!this.canSettleOutOfTurn(sessionId, record)) return;
    const delayMs = this.options.outOfTurnIdleMs ?? BridgeServer.OUT_OF_TURN_IDLE_MS;
    const timer = setTimeout(() => {
      this.outOfTurnTimers.delete(sessionId);
      this.settleOutOfTurn(record, agent);
    }, delayMs);
    timer.unref?.();
    this.outOfTurnTimers.set(sessionId, timer);
  }

  private settleOutOfTurn(record: SessionRecord, agent: AcpClient, opts?: { interrupted?: boolean }): void {
    const sessionId = record.session.id;
    if (opts?.interrupted) {
      if (this.closing || this.promptsInFlight.has(sessionId) || !record.busy) return;
    } else if (!this.canSettleOutOfTurn(sessionId, record)) {
      return;
    }
    const translator = this.translators.get(sessionId);
    if (!translator) return;
    translator.endTurn(record, opts?.interrupted || record.interruptRequested ? { interrupted: true } : {});
    void this.deliverPending(record, agent);
  }

  private maybeResumeOutOfTurnSettle(sessionId: string): void {
    if (this.promptsInFlight.has(sessionId)) return;
    const record = this.state.get(sessionId);
    const agent = this.agents.get(sessionId);
    if (record?.busy && agent) this.scheduleOutOfTurnSettle(record, agent);
  }

  /**
   * A single primary agent mirroring the ACP session. ACP exposes no agent
   * list, and the client's composer silently refuses to submit while
   * `local.agent.current()` is empty.
   */
  private primaryAgent(): Record<string, unknown> {
    return {
      id: this.backendName(),
      // Display name, kept short: a full plugin name crowds the composer line, and
      // the model is what belongs there anyway.
      name: this.backendName().replace(/^deepseek-harness-/, ''),
      mode: 'primary',
      hidden: false,
      // `Provider.Request` requires all three; `permissions` is a ruleset (an
      // array), and ACP has no equivalent to publish here.
      request: { settings: {}, headers: {}, body: {} },
      permissions: [],
    };
  }

  private liveAgentSessions(only?: SessionRecord): Array<{ record: SessionRecord; agent: AcpClient }> {
    // One connection can host several sessions, and each session has its own catalog.
    // Iterate SESSIONS (with their agent), not connections, or the union would only see
    // whichever session touched its connection last.
    if (!only) {
      return this.state
        .all()
        .map((record) => ({ record, agent: this.agents.get(record.session.id) }))
        .filter((entry): entry is { record: SessionRecord; agent: AcpClient } => entry.agent !== undefined);
    }
    const sameAgent = (candidate: SessionRecord): boolean =>
      agentBindingLabel(candidate.agent ?? this.agentBinding()) ===
      agentBindingLabel(only.agent ?? this.agentBinding());
    const ordered: Array<{ record: SessionRecord; agent: AcpClient }> = [];
    const onlyAgent = this.agents.get(only.session.id);
    if (onlyAgent) ordered.push({ record: only, agent: onlyAgent });
    for (const candidate of this.state.all()) {
      if (candidate.session.id === only.session.id || !sameAgent(candidate)) continue;
      const candidateAgent = this.agents.get(candidate.session.id);
      if (candidateAgent) ordered.push({ record: candidate, agent: candidateAgent });
    }
    return ordered;
  }

  /**
   * Ensure at least one ACP session has started (or join an in-flight startup) so
   * catalog routes (`/api/agent`, `/api/model`) return real ACP modes/models even on
   * a cold `--no-tui` bridge before any prompt or `GET /api/session` has arrived.
   */
  private async ensureCatalogSession(
    focused: SessionRecord | undefined,
    askedDirectory: string | null | undefined,
    reason: string,
  ): Promise<void> {
    const needsStart = (candidate: SessionRecord): boolean =>
      !this.agents.has(candidate.session.id) || this.pendingAgents.has(candidate.session.id);
    const requestedDirectory =
      askedDirectory && existsSync(askedDirectory) ? askedDirectory : undefined;
    const pending =
      focused && needsStart(focused)
        ? focused
        : this.state.all().find(needsStart) ??
          (this.state.all().length === 0 ? this.ensureSession(requestedDirectory) : undefined);
    if (!pending) return;
    try {
      await this.ensureAgent(pending);
    } catch (err) {
      this.log(`[bridge] could not resolve ${reason}: ${String(err)}`);
    }
  }

  /**
   * The opencode `/api/mcp` list. ACP has no standard query — only agent-specific extensions
   * do, so this is a compatibility layer, never a fallback to the user's opencode config.
   * Currently supported: qwen-code's `qwen/status/workspace/mcp`.
   */
  private async mcpServersForDirectory(directory: string): Promise<McpServerLike[]> {
    const records = this.state
      .all()
      .filter((candidate) => (candidate.directory ?? this.options.directory) === directory);
    let entry: { record: SessionRecord; agent: AcpClient } | undefined;
    for (const record of records) {
      const agent = this.agents.get(record.session.id);
      if (agent) {
        entry = { record, agent };
        break;
      }
    }
    if (!entry) {
      // Match `/api/command`: a location whose session exists but has not started yet would
      // otherwise show an empty MCP panel forever. Start ONE session, never every remembered tab.
      const starter = records.find((candidate) => !candidate.acpSessionId) ?? records[0];
      if (starter) {
        try {
          const started = await this.ensureAgent(starter);
          entry = { record: starter, agent: started.agent };
        } catch (error) {
          this.log(`[bridge] could not start the agent for its MCP list: ${String(error)}`);
        }
      }
    }
    if (!entry || !entry.agent.capabilities.qwenMcpStatus) return [];

    const cacheKey = `${directory}\u0000${agentBindingKey(entry.record.agent ?? this.agentBinding())}`;
    const cached = this.mcpStatusCache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return cached.value;
    try {
      const status = await entry.agent.qwenWorkspaceMcpStatus(directory);
      const value = mapQwenMcpStatus(status);
      this.mcpStatusCache.set(cacheKey, { expires: Date.now() + 5_000, value });
      return value;
    } catch (error) {
      this.log(`[bridge] MCP status probe failed (${entry.agent.capabilities.agentName}): ${String(error)}`);
      return [];
    }
  }

  private modeOptionFor(only?: SessionRecord): SessionConfigOption | undefined {
    for (const { record, agent } of this.liveAgentSessions(only)) {
      for (const option of agent.configOptionsFor(record.acpSessionId)) {
        if (isModeOption(option) && selectChoicesOf(option).length > 0) return option;
      }
    }
    return undefined;
  }

  private isSessionBusy(record: SessionRecord): boolean {
    return record.busy || this.promptsInFlight.has(record.session.id);
  }

  private effectiveModeFor(record: SessionRecord): string | undefined {
    return record.pendingMode ? readableModeId(record.pendingMode) : record.session.agent;
  }

  private needsModeModelConfirm(
    record: SessionRecord,
    baseline: SessionRecord['turnBaseline'] = record.turnBaseline,
  ): boolean {
    const prevMode = baseline?.mode;
    const nextMode = this.effectiveModeFor(record);
    const prevModel = baseline?.model;
    const nextModel = record.model;
    if (!prevMode || !nextMode || prevMode === nextMode) return false;
    if (!prevModel || !nextModel) return false;
    return prevModel.providerID !== nextModel.providerID || prevModel.modelID !== nextModel.modelID;
  }

  private async waitForTurnEndFlush(sessionId: string): Promise<void> {
    while (true) {
      const inflight = this.pendingTurnEndFlush.get(sessionId);
      if (!inflight) return;
      await inflight.catch(() => undefined);
    }
  }

  private async flushPendingConfigOnTurnEnd(record: SessionRecord, agent: AcpClient): Promise<void> {
    const sessionId = record.session.id;
    if (this.closing || record.readOnlyTap) return;
    const existing = this.pendingTurnEndFlush.get(sessionId);
    if (existing) {
      await existing;
      return;
    }
    if (
      this.isSessionBusy(record) ||
      !record.acpSessionId ||
      this.pendingSwitchConfirms.has(sessionId) ||
      (this.hasPriorConversation(record) && this.needsModeModelConfirm(record))
    ) {
      return;
    }
    record.turnBaseline = undefined;
    record.lastAgentSwitchAt = undefined;
    if (
      record.pendingMode === undefined &&
      record.pendingModel === undefined &&
      record.pendingVariant === undefined
    ) {
      return;
    }
    let run!: Promise<void>;
    run = (async () => {
      try {
        await this.reconcileSessionConfig(record, agent, record.acpSessionId!, {
          pendingOnly: true,
          emitSelected: true,
        });
      } finally {
        if (this.pendingTurnEndFlush.get(sessionId) === run) {
          this.pendingTurnEndFlush.delete(sessionId);
        }
      }
    })();
    this.pendingTurnEndFlush.set(sessionId, run);
    await run;
  }

  private async reconcileSessionConfig(
    record: SessionRecord,
    agent: AcpClient,
    acpSessionId: string,
    options?: { pendingOnly?: boolean; emitSelected?: boolean },
  ): Promise<void> {
    const pendingOnly = options?.pendingOnly === true;
    if (!pendingOnly || record.pendingModel !== undefined) {
      await this.reconcileSessionModel(record, agent, acpSessionId);
    }
    if (!pendingOnly || record.pendingMode !== undefined) {
      await this.reconcileSessionMode(record, agent, acpSessionId, undefined, {
        emitSelected: options?.emitSelected,
      });
    }
    if (!pendingOnly || record.pendingVariant !== undefined) {
      await this.reconcileSessionVariant(record, agent, acpSessionId);
    }
  }

  private async applyRequestedMode(
    record: SessionRecord,
    wanted: string | undefined,
    options: { emitSelected: boolean; failOnUnsupported: boolean },
  ): Promise<{ status: 204 } | { status: 400; message: string }> {
    if (!wanted) {
      return options.failOnUnsupported
        ? { status: 400, message: 'agent is required' }
        : { status: 204 };
    }
    await this.waitForTurnEndFlush(record.session.id);
    const prevActualBeforeEnsure = record.session.agent;
    const prevTargetBeforeEnsure = this.effectiveModeFor(record);
    let setStartupPending = false;
    if (!this.isSessionBusy(record)) {
      record.pendingMode = wanted;
      setStartupPending = true;
    }
    let deferred = false;
    try {
      const { agent, sessionId: acpSessionId } = await this.ensureAgent(record);
      const sessionOptions = agent.configOptionsFor(acpSessionId);
      const switchOptions = sessionOptions.length > 0 ? sessionOptions : agent.anyConfigOptions();
      const option = switchOptions.find(isModeOption);
      if (!option) return { status: 204 };
      const choices = selectChoicesOf(option);
      if (choices.length === 0) return { status: 204 };
      // ★ The client sends back the `id` we showed it, which is the shortened form for an agent
      // whose mode values are URLs (`copilot --acp`). Translate back to the value the agent expects
      // before validating, or every switch on such an agent would be refused as unknown.
      const wantedValue = wanted
        ? (choices.find((choice) => choice.value === wanted)?.value ??
           choices.find((choice) => readableModeId(choice.value) === wanted)?.value ??
           wanted)
        : wanted;
      if (!choices.some((choice) => choice.value === wantedValue)) {
        if (
          wanted === this.backendName() ||
          wanted === PLACEHOLDER_BACKEND ||
          !options.failOnUnsupported
        ) {
          this.log(`[bridge] /agent: ignoring non-mode selection '${wanted}'`);
          return { status: 204 };
        }
        this.log(`[bridge] /agent: '${wanted}' is not offered by this session's agent; refusing`);
        return { status: 400, message: `this session's agent does not offer mode '${wanted}'` };
      }
      const current = modeFromConfigOptions(switchOptions);
      const previous = prevActualBeforeEnsure ?? (current ? readableModeId(current) : undefined);
      if (readableModeId(String(wantedValue)) !== prevTargetBeforeEnsure) {
        this.supersedeSwitchConfirm(record.session.id);
      }
      if (current !== wantedValue) {
        try {
          await this.withMutedConfigUpdates(record.session.id, () =>
            agent.setConfig(acpSessionId, String(option.id ?? option.configId ?? 'mode'), wantedValue),
          );
          record.pendingMode = undefined;
          this.log(`[bridge] mode -> ${wantedValue}`);
        } catch (err) {
          if (!this.isSessionBusy(record)) throw err;
          const text = err instanceof Error ? err.message : String(err);
          record.pendingMode = wantedValue;
          deferred = true;
          this.log(
            `[bridge] /agent: agent rejected mid-turn mode '${wantedValue}' (${text}); deferring until current turn finishes`,
          );
          const wantedShort = readableModeId(String(wantedValue));
          const actualMode = current ? readableModeId(String(current)) : prevActualBeforeEnsure;
          if (actualMode) record.session.agent = actualMode;
          if (options.emitSelected && actualMode && actualMode !== wantedShort) {
            // Reconcile TUI/Web pendingSelectionCommits (which expect <wantedShort>) before snapping back to <actualMode>.
            this.emitAgentSelected(record, wantedShort, actualMode);
            this.emitAgentSelected(record, actualMode, wantedShort);
          }
          this.emitSessionNotice(
            record.session.id,
            `Mode switch to ${wantedShort} queued until current turn finishes`,
          );
          return { status: 204 };
        }
      } else {
        record.pendingMode = undefined;
        this.log(`[bridge] /agent: ${wantedValue} is already selected; not calling the agent`);
      }
      // The session keeps the SHORT form, so the footer never renders a URL.
      record.session.agent = readableModeId(String(wantedValue));
      if (!record.session.parentID && (record.acpSessionId || this.sessionMap.acpIdFor(record.session.id))) {
        this.sessionMap.rememberMode(record.session.id, wanted);
        this.sessionMap.flush();
      }
      if (options.emitSelected && previous !== wanted) {
        this.emitAgentSelected(record, wanted, previous);
      }
      return { status: 204 };
    } catch (err) {
      const text = err instanceof Error ? err.message : String(err);
      this.log(`[bridge] /agent failed: ${text}`);
      return options.failOnUnsupported
        ? { status: 400, message: `the agent refused the mode switch: ${text}` }
        : { status: 204 };
    } finally {
      if (setStartupPending && !deferred) record.pendingMode = undefined;
    }
  }

  private defaultModeFor(record?: SessionRecord): string | undefined {
    const option = this.modeOptionFor(record);
    if (!option) return undefined;
    const choices = selectChoicesOf(option);
    if (choices.length === 0) return undefined;
    if (
      typeof option.currentValue === 'string' &&
      choices.some((choice) => choice.value === option.currentValue)
    ) {
      return option.currentValue;
    }
    return choices[0]?.value;
  }

  private async reconcileSessionMode(
    record: SessionRecord,
    agent: AcpClient,
    acpSessionId: string,
    overrideMode?: string,
    options?: { emitSelected?: boolean },
  ): Promise<void> {
    const option = agent.configOptionsFor(acpSessionId).find(isModeOption);
    if (!option) return;
    const choices = selectChoicesOf(option);
    if (choices.length === 0) return;
    const prevMode = record.session.agent;
    const hadPendingMode = record.pendingMode !== undefined;
    const desired =
      record.pendingMode ??
      overrideMode ??
      this.sessionMap.modeFor(record.session.id);
    const desiredValue = desired
      ? (choices.find((choice) => choice.value === desired)?.value ??
         choices.find((choice) => readableModeId(choice.value) === desired)?.value)
      : undefined;
    let appliedMode = false;
    if (desiredValue && option.currentValue !== desiredValue) {
      await this.withMutedConfigUpdates(record.session.id, async () => {
        try {
          await agent.setConfig(acpSessionId, String(option.id ?? option.configId ?? 'mode'), desiredValue);
          appliedMode = true;
          this.log(`[bridge] restored sticky mode -> ${desiredValue}`);
        } catch (err) {
          this.log(
            `[bridge] could not restore sticky mode '${desiredValue}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      });
    }
    record.pendingMode = undefined;
    const rawFinalMode = modeFromConfigOptions(agent.configOptionsFor(acpSessionId)) ?? option.currentValue;
    const finalMode = rawFinalMode ? readableModeId(String(rawFinalMode)) : undefined;
    if (finalMode) record.session.agent = finalMode;
    if (
      (appliedMode || (hadPendingMode && desiredValue && finalMode === readableModeId(desiredValue))) &&
      finalMode &&
      !record.session.parentID &&
      (record.acpSessionId || this.sessionMap.acpIdFor(record.session.id))
    ) {
      this.sessionMap.rememberMode(record.session.id, finalMode);
      this.sessionMap.flush();
    }
    if (options?.emitSelected && hadPendingMode && finalMode && finalMode !== prevMode) {
      this.emitAgentSelected(record, finalMode, prevMode);
    }
    this.emitAgentUpdated(record);
  }

  private agentCatalog(only?: SessionRecord): Array<Record<string, unknown>> {
    const option = this.modeOptionFor(only);
    if (!option) return [this.primaryAgent()];
    const choices = selectChoicesOf(option);
    if (choices.length === 0) return [this.primaryAgent()];
    // ★ The mode the agent says it is IN comes first. opencode v2 has no "default agent" field to
    // read here, so its composer takes the first entry of this list as the current one — and the
    // agent's own `options` array is only its menu order. Measured with `qwen --acp`: qwen
    // reports `modes.currentModeId: "auto"` and `configOptions[mode].currentValue: "auto"`, while
    // its `options` begin with `plan`; the TUI therefore created sessions in plan mode
    // ("Analyzes only, does not modify files or execute commands") and every tool call asked for
    // permission. Ordering by `currentValue` makes the first entry agree with the agent.
    const current = option.currentValue;
    const ordered =
      typeof current === 'string' && choices.some((choice) => choice.value === current)
        ? [...choices].sort((a, b) => (a.value === current ? -1 : b.value === current ? 1 : 0))
        : choices;
    // Omit `model` and explicit colors: opencode resolves per-agent slots (`newSessionModelByLocationAgent`)
    // before `Agent.Info.model`, so mirroring the active model here wouldn't unify `Shift+Tab` slots
    // and would churn `agent.updated` across tabs. Explicit colors are omitted so the TUI uses theme colors.
    return ordered.map((choice) => ({
      // ★ The `id` is what the client SHOWS, so an agent that puts a URL in its mode value makes the
      // footer read `Https://Agentclientprotocol.Com/Protocol/Session-Modes#Agent`. Measured with
      // `copilot --acp`, whose `configOptions[mode].options[].value` are documentation links
      // (`https://agentclientprotocol.com/protocol/session-modes#agent`) while `name` is the real
      // label ("Agent"). The value is still what we must send back as the mode, so it is kept as a
      // separate field rather than replaced.
      id: readableModeId(choice.value),
      ...(choice.value !== readableModeId(choice.value) ? { value: choice.value } : {}),
      name: choice.name || readableModeId(choice.value),
      ...(typeof choice.description === 'string' && choice.description.trim()
        ? { description: choice.description }
        : {}),
      mode: 'primary',
      hidden: false,
      request: { settings: {}, headers: {}, body: {} },
      permissions: [],
    }));
  }

  /**
   * Project ACP's `session/new` config options into opencode's model/provider
   * catalogue. the backend advertises models through one option (category `model`)
   * whose choices are grouped by provider, each value a JSON array string like
   * `["acme","some-model"]`.
   */
  /**
   * The catalog to serve. With `only`, just that session's agent — the tab in front. Without
   * it, every live agent (the old union), which is what startup and a fresh client get.
   */
  private modelCatalog(only?: SessionRecord): {
    models: Array<Record<string, unknown>>;
    providers: Array<Record<string, unknown>>;
  } {
    const live = this.liveAgentSessions(only);
    const models: Array<Record<string, unknown>> = [];
    const providers = new Map<string, Record<string, unknown>>();

    // the backend publishes reasoning effort as a `thought_level` config option. The
    // client models exactly this as model `variants`, and dereferences
    // `info.variants.some(...)` without optional chaining, so it must be an
    // array even when empty.
    const variants: Array<Record<string, unknown>> = [];
    for (const { record, agent } of live) {
      for (const option of agent.configOptionsFor(record.acpSessionId)) {
        const optionId = option.id ?? option.configId;
        // ★ The option's NAME is the agent's to choose; its CATEGORY is the spec's.
        //
        // Matching only `thought_level` / `reasoning_effort` made an agent that calls the same
        // idea `effort` invisible: one third-party dsh ACP profile offers `effort = off | high |
        // max`, none of it reached the picker, and there was no way to switch thinking on from
        // the TUI at all. The agent stayed on `off`, so its `agent_thought_chunk` updates —
        // which dsh-acp does emit for a `reasoning` block — never had anything to carry, and
        // the session showed no thoughts. `category` is the spec's stable vocabulary, so that
        // is what this matches on; the id checks stay for agents that only set a name.
        if (!isEffortOption(option)) continue;
        for (const entry of option.options ?? []) {
          const isGroup = Array.isArray((entry as SessionConfigSelectGroup).options);
          const choices = isGroup ? ((entry as SessionConfigSelectGroup).options ?? []) : [entry];
          for (const choice of choices as SessionConfigSelectOption[]) {
            // The empty opaque value is the backend's provider-default marker.
            if (!choice.value) continue;
            // v2.1's Model.Variant is `{ id }` + overlays; `name` is gone (the TUI
            // labels variants by id). Sending it made the client's model decode fail.
            variants.push({ id: choice.value });
          }
        }
      }
      if (variants.length > 0) break;
    }

    const add = (providerID: string, modelID: string, name: string, contextWindow?: number): void => {
      // `ModelInfo.id` is the *bare* model id, not `provider/model`: the client
      // builds its selection with `modelID: model.id`, and the sidebar's context
      // meter matches `ModelRef.id` against `ModelInfo.id` to find the context
      // limit. A qualified id silently costs the percentage.
      const id = modelID;
      // The full `ModelInfo` the TUI reads. Every field below is required by the
      // client's type, and two of them are dereferenced without a guard:
      // `model.cost.length` in the model dialog's `free()` (crash: "undefined is
      // not an object (evaluating 'G().length')") and `model.time.released` when
      // building the option list.
      models.push({
        id,
        modelID,
        providerID,
        name,
        // v2.2.0 added `Model.Type` (`chat` | `decision` | `image`) and made `GET /api/model`
        // list `chat` by default, the only type sessions offer. An ACP agent's models are
        // conversation models, so say so instead of leaving the client to infer it.
        type: 'chat',
        capabilities: { tools: true, input: ['text'], output: ['text'] },
        variants,
        time: { released: 0 },
        // the backend exposes no pricing, so this is honestly empty rather than guessed:
        // the dialog treats "no cost entries" as "not free".
        cost: [],
        status: 'active',
        enabled: true,
        limit: { context: contextWindow ?? CONTEXT_WINDOW_FALLBACK, output: 0 },
      });
      const provider = (providers.get(providerID) ?? {
        id: providerID,
        name: providerID,
        // Required by `Provider.Info`. ACP says nothing about activation or
        // packaging, so these are the honest neutral values.
        activation: 'enabled',
        package: 'acp',
        models: [] as Array<Record<string, unknown>>,
      }) as Record<string, unknown>;
      (provider.models as Array<Record<string, unknown>>).push({ id, modelID, name });
      providers.set(providerID, provider);
    };

    const activeModelOf = (
      record: SessionRecord,
      agent: AcpClient,
    ): { providerID?: string; modelID: string } | undefined => {
      const fromOptions = modelFromConfigOptions(agent.configOptionsFor(record.acpSessionId));
      if (fromOptions) return fromOptions;
      const standardId = record.acpSessionId
        ? agent.standardModelsFor(record.acpSessionId)?.currentModelId
        : undefined;
      return typeof standardId === 'string' && standardId.length > 0 ? { modelID: standardId } : undefined;
    };

    for (const { record, agent } of live) {
      const options = agent.configOptionsFor(record.acpSessionId);
      const activeModel =
        activeModelOf(record, agent) ??
        (record.model ? { providerID: record.model.providerID, modelID: record.model.modelID } : undefined);
      const sessionContextWindow = this.translators.get(record.session.id)?.contextWindowFor(record.session.id);
      for (const option of options) {
        if (!isModelOption(option)) continue;
        for (const choice of modelChoicesOf(option)) {
          const parsed = parseModelValue(choice.value);
          if (!parsed.modelID) continue;
          const providerID = choice.groupId ?? parsed.providerID ?? PLACEHOLDER_BACKEND;
          const matchesActive =
            Boolean(activeModel) &&
            parsed.modelID === activeModel!.modelID &&
            (!activeModel!.providerID || providerID === activeModel!.providerID);
          add(providerID, parsed.modelID, choice.name, matchesActive ? sessionContextWindow : undefined);
        }
      }
      if (models.length > 0) break;
    }
    if (models.length === 0) {
      // No session has reached ACP yet. Fall back so the composer is not
      // silently dead while the first `session/new` settles.
      add(PLACEHOLDER_BACKEND, 'default', 'default');
    }
    // ★ The model the agent says it is USING comes first. `defaultModel()` takes the first real
    // entry, and an agent's `availableModels` is only its menu order — measured with
    // `copilot --acp`, which lists `auto` (Copilot Fusion) before `deepseek-flash` while
    // `currentModelId` is `deepseek-flash`: every session therefore started on `auto`, and the
    // matrix cell reported `model acp/auto` even though the BYOK variables had selected
    // deepseek-flash. Same shape as the agent-mode list: order the list by the agent's own
    // statement rather than by its menu.
    const current = live
      .map(({ record, agent }) => activeModelOf(record, agent))
      .find((entry): entry is { providerID?: string; modelID: string } => entry !== undefined);
    if (current) {
      const first = models.findIndex(
        (model) =>
          String(model['modelID'] ?? model['id']) === current.modelID &&
          (!current.providerID || String(model['providerID']) === current.providerID),
      );
      if (first > 0) models.unshift(...models.splice(first, 1));
    }

    // ★ ONE entry per model id.
    //
    // `Model.Info.id` is the bare model id, and two providers can advertise the SAME one — dsh
    // offers `deepseek-flash` on both `codemaker` and `deepseek-official`. The client resolves its
    // current model by `id` alone, so with two candidates it picks whichever it met first and
    // reports that provider forever, whatever the list order says: measured on the real TUI, a
    // session whose own model was `codemaker/deepseek-flash` displayed
    // `DeepSeek-V4.1-Flash  deepseek-official`, and reordering either catalog route changed
    // nothing — while removing ONLY the colliding entry fixed it and kept the other 54.
    //
    // So the agent's own provider wins the id, and the duplicate is not offered. That is not a
    // loss of choice the client could act on: the two entries are indistinguishable to it, so
    // offering both means neither can be selected reliably. Everything else is untouched.
    const agentCurrent = live
      .map(({ record, agent }) => activeModelOf(record, agent))
      .find((model) => model?.providerID && model.modelID);
    const currentKey = agentCurrent ? `${agentCurrent.providerID}/${agentCurrent.modelID}` : undefined;
    const keepByKey = new Set<string>();
    const deduped: Array<Record<string, unknown>> = [];
    const byId = new Map<string, Array<Record<string, unknown>>>();
    for (const model of models) {
      const id = String(model['id'] ?? model['modelID'] ?? '');
      const bucket = byId.get(id);
      if (bucket) {
        bucket.push(model);
        continue;
      }
      byId.set(id, [model]);
    }
    for (const [id, bucket] of byId) {
      const chosen =
        (currentKey
          ? bucket.find((m) => `${String(m['providerID'])}/${String(m['modelID'] ?? m['id'])}` === currentKey)
          : undefined) ?? bucket[0]!;
      deduped.push(chosen);
      keepByKey.add(`${String(chosen['providerID'])}/${String(chosen['modelID'] ?? chosen['id'] ?? id)}`);
    }
    if (deduped.length !== models.length) {
      this.log(
        `[bridge] catalog: ${models.length - deduped.length} model id(s) offered by more than one provider; ` +
          `keeping ${currentKey ? `the agent's own provider where it applies, else the first` : 'the first'} ` +
          `(the client resolves a model by its bare id, so a duplicate can only be picked wrong)`,
      );
    }
    const providersOut = [...providers.values()].map((provider) => {
      const list = Array.isArray(provider['models'])
        ? (provider['models'] as Array<Record<string, unknown>>)
        : [];
      return {
        ...provider,
        models: list.filter((m) =>
          keepByKey.has(`${String(provider['id'])}/${String(m['modelID'] ?? m['id'])}`),
        ),
      };
    });
    return { models: deduped, providers: providersOut };
  }

  /**
   * Record that this conversation was advanced, for `-c`'s recency ranking.
   *
   * Only a pair the map already holds can be re-stamped: without a pairing there is no
   * agent id to file, and the pairing write itself (which happens when the agent session
   * exists) marks the row used.
   */
  private noteUsed(record: SessionRecord): void {
    if (record.session.parentID) return;
    const agentId = this.sessionMap.acpIdFor(record.session.id) ?? record.acpSessionId;
    if (!agentId) return;
    this.sessionMap.rememberBoth(
      record.session.id,
      agentId,
      record.directory ?? this.options.directory,
      this.sessionMap.titleFor(record.session.id) ?? record.session.title,
      record.agent ?? this.agentBinding(),
      true,
    );
    this.sessionMap.flush();
  }

  /**
   * Persist a visible→agent pairing the map does not know yet.
   *
   * ★ Why this exists: a restore that succeeds is a FACT about the pairing, and
   * the map is the only place it survives the process. Two cases had no entry:
   * `-c` (the launcher synthesises a `ses_acp_…` visible id from the agent's own
   * session list) and a resume by an agent-native id. The exit epilogue then
   * handed the user a `-s <id>` line naming an id the map had never heard of —
   * which now fails loudly at startup ("unknown session id") instead of silently
   * opening a blank conversation.
   *
   * With no rescue, this is only ever called for a pairing that really was
   * established: a successful load/resume, or the first prompt's `session/new`.
   * A failed load leaves the map untouched on purpose, so the next run still tries
   * the real conversation.
   */
  private rememberPairing(
    visibleId: string,
    agentId: string,
    directory: string,
    agent: { command: string; args: string[] } = this.agentBinding(),
    model?: { providerID: string; modelID: string; variant?: string },
  ): void {
    if (this.state.get(visibleId)?.session.parentID) return;
    // A self-mapping can never be read back (`visibleIdFor` requires `ses_`), and
    // the map's cap is sorted by recency, so do not spend a slot on it.
    if (visibleId === agentId) return;
    const known = this.sessionMap.acpIdFor(visibleId);
    if (known === agentId) return;
    // A fresh pairing means an agent session was just started for this client id — the
    // bridge is about to run the user's prompt on it, so this IS the conversation in use.
    this.sessionMap.rememberBoth(visibleId, agentId, directory, undefined, agent, true, undefined, model);
    this.sessionMap.flush();
    this.log(`[bridge] session map: ${visibleId} is now the agent's ${agentId}`);
  }

  /**
   * Move every per-session map from the shell's id to the id the client chose.
   *
   * Called from `POST /api/session` when it adopts the pre-created shell instead of
   * creating a second record. The shell may already own a warm agent (the `/api/model`
   * warm-up), a translator, and pending permission/form entries; the agent's own ACP
   * session is untouched, so the first prompt reuses it instead of spawning another.
   */
  private rekeySession(oldId: string, newId: string, record: SessionRecord): void {
    const move = <T>(map: Map<string, T>): void => {
      const value = map.get(oldId);
      if (value === undefined) return;
      map.delete(oldId);
      map.set(newId, value);
    };
    move(this.agents);
    move(this.pendingAgents);
    move(this.mutedConfigUpdateDepth);
    move(this.translators);
    move(this.wiredTranslators);
    move(this.pendingPermissions);
    move(this.pendingForms);
    // `pendingInbox` is keyed by inbox id (not session); the shell never has one.
    // ★ The session MAP must move too, or the pairing stays filed under the shell's id and
    // the conversation the user is looking at has no map entry at all — the exit epilogue
    // then prints `-s <client id>` and the next start answers "unknown session id"
    // (measured by the owner, 2026-10-18). The shell's entry is removed so one conversation
    // never answers to two visible ids.
    const pairing = this.sessionMap.acpIdFor(oldId);
    if (pairing) {
      const directory = this.sessionMap.directoryFor(oldId) ?? record.directory ?? this.options.directory;
      const title = this.sessionMap.titleFor(oldId);
      const agent = this.sessionMap.agentFor(oldId) ?? record.agent ?? this.agentBinding();
      const mode = this.sessionMap.modeFor(oldId) ?? record.session.agent;
      const model = this.sessionMap.modelFor(oldId) ?? record.model;
      this.sessionMap.forget(oldId);
      this.sessionMap.remember(newId, pairing, directory, title, agent, false, mode, model);
      this.sessionMap.flush();
      this.log(`[bridge] session map: ${oldId} -> ${newId} keeps the agent pairing ${pairing}`);
    }
    this.log(`[bridge] adopted the pre-created session as ${newId} (it keeps its agent)`);
  }

  /** Must match the client's mount sync: a tab switch is a mount, a prefetch is a burst. */
  private static readonly FOCUS_GAP_MS = 1000;
  /** Maximum gap between `POST /agent` and paired `POST /model` for switch-time confirmation. */
  private static readonly PAIR_SWITCH_WINDOW_MS = 1_500;
  private static readonly LOAD_RETRY_DELAY_MS = 2_000;
  private static readonly STALE_PROMPT_RETRY_DELAY_MS = 1_500;
  /** SessionTabsProvider background prefetches request ?limit=20; active tab mounts request ?limit=200. */
  private static readonly PREFETCH_MESSAGE_LIMIT = 20;
  /** Grace window before showing a loading indicator on an unqueued foreground session/load. */
  private static readonly LOADING_NOTICE_GRACE_MS = 150;
  private static readonly LOADING_NOTICE_TEXT = 'Loading session history…';

  private isSessionReady(sessionId: string): boolean {
    const record = this.state.get(sessionId);
    if (record && (record.readOnlyTap || record.session.parentID !== undefined)) return true;
    return this.agents.has(sessionId) && !this.pendingAgents.has(sessionId);
  }

  private hasHistoryToLoad(record: SessionRecord): boolean {
    if (this.creatingSessions.has(record.session.id)) return false;
    if (record.acpSessionId !== undefined) return true;
    if (record.loadFailed === true) {
      return this.sessionMap.acpIdFor(record.session.id) !== undefined;
    }
    const resumeRecordKey = this.options.resumeVisibleSessionId ?? this.options.resumeSession;
    return (
      this.options.resumeSession !== undefined &&
      resumeRecordKey !== undefined &&
      record.session.id === resumeRecordKey
    );
  }

  private isForegroundSession(sessionId: string): boolean {
    if (this.foregroundSessionId !== undefined) return sessionId === this.foregroundSessionId;
    return sessionId === this.lastViewedSessionId && this.startupViewedIds.size <= 1;
  }

  private cancelLoadingNoticeTimer(sessionId: string): void {
    const pending = this.loadingNoticeTimers.get(sessionId);
    if (pending !== undefined) {
      clearTimeout(pending);
      this.loadingNoticeTimers.delete(sessionId);
    }
  }

  private emitSessionNotice(sessionId: string, text: string): void {
    this.hub.emit({
      type: EVENT.sessionSynthetic,
      data: { sessionID: sessionId, text, description: text },
      location: this.location,
    });
  }

  private emitLoadingNotice(sessionId: string): void {
    this.cancelLoadingNoticeTimer(sessionId);
    if (this.closing || this.loadingNoticesEmitted.has(sessionId)) return;
    this.loadingNoticesEmitted.add(sessionId);
    this.emitSessionNotice(sessionId, BridgeServer.LOADING_NOTICE_TEXT);
  }

  private scheduleLoadingNotice(sessionId: string): void {
    if (this.closing || !this.isForegroundSession(sessionId)) return;
    if (
      this.loadingNoticesEmitted.has(sessionId) ||
      this.loadingNoticeTimers.has(sessionId) ||
      this.isSessionReady(sessionId)
    ) {
      return;
    }
    let delayMs = BridgeServer.LOADING_NOTICE_GRACE_MS;
    if (this.readLoad?.sessionId === sessionId) {
      delayMs = Math.max(0, BridgeServer.LOADING_NOTICE_GRACE_MS - (Date.now() - this.readLoad.startedAt));
    } else if (this.readLoad || this.readLoadGrant) {
      delayMs = 0;
    }
    if (delayMs === 0) {
      this.emitLoadingNotice(sessionId);
      return;
    }
    const timer = setTimeout(() => {
      this.loadingNoticeTimers.delete(sessionId);
      if (this.closing || this.isSessionReady(sessionId) || !this.isForegroundSession(sessionId)) return;
      this.emitLoadingNotice(sessionId);
    }, delayMs);
    timer.unref?.();
    this.loadingNoticeTimers.set(sessionId, timer);
  }

  private isReadLoadPending(sessionId: string): boolean {
    return (
      this.readLoad?.sessionId === sessionId ||
      this.readLoadGrant?.sessionId === sessionId ||
      this.readLoadWaiters.some((waiter) => waiter.sessionId === sessionId)
    );
  }

  private clearLoadingNoticeIfIdle(sessionId: string): void {
    if (!this.isReadLoadPending(sessionId)) {
      this.clearLoadingNotice(sessionId);
    }
  }

  private clearLoadingNotice(sessionId: string): void {
    this.cancelLoadingNoticeTimer(sessionId);
    this.loadingNoticesEmitted.delete(sessionId);
  }

  private readLoadPriority(sessionId: string): number {
    if (sessionId === this.lastViewedSessionId) return 0;
    if (sessionId === this.focusRecord()?.session.id) return 1;
    return 2;
  }

  private dispatchNextReadLoad(): void {
    if (this.readLoad || this.readLoadGrant || this.readLoadWaiters.length === 0) return;
    let bestIndex = 0;
    let bestPriority = this.readLoadPriority(this.readLoadWaiters[0]!.sessionId);
    for (let i = 1; i < this.readLoadWaiters.length; i++) {
      const priority = this.readLoadPriority(this.readLoadWaiters[i]!.sessionId);
      if (priority < bestPriority) {
        bestPriority = priority;
        bestIndex = i;
        if (priority === 0) break;
      }
    }
    const [next] = this.readLoadWaiters.splice(bestIndex, 1);
    if (!next) return;
    this.readLoadGrant = next;
    next.wake();
  }

  private async loadTranscriptWithPriority(
    record: SessionRecord,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    isSessionReady: () => boolean,
  ): Promise<void> {
    const isAborted = () => this.closing || req.destroyed || res.destroyed || res.writableEnded;
    this.scheduleLoadingNotice(record.session.id);
    while (this.readLoad || this.readLoadGrant) {
      if (isAborted()) {
        this.clearLoadingNoticeIfIdle(record.session.id);
        return;
      }
      const inFlight = this.readLoad;
      if (inFlight && inFlight.sessionId === record.session.id) {
        await inFlight.done;
        return;
      }
      let waiter!: ReadLoadWaiter;
      const turn = new Promise<void>((resolve) => {
        waiter = { sessionId: record.session.id, wake: resolve };
        this.readLoadWaiters.push(waiter);
      });
      const onClose = () => {
        const idx = this.readLoadWaiters.indexOf(waiter);
        if (idx >= 0) this.readLoadWaiters.splice(idx, 1);
        waiter.wake();
      };
      res.once('close', onClose);
      try {
        await turn;
      } finally {
        res.off('close', onClose);
      }
      if (isAborted() || isSessionReady()) {
        if (this.readLoadGrant === waiter) {
          this.readLoadGrant = null;
          this.dispatchNextReadLoad();
        }
        this.clearLoadingNoticeIfIdle(record.session.id);
        return;
      }
      if (this.readLoadGrant === waiter) {
        this.readLoadGrant = null;
        break;
      }
    }
    if (!isAborted() && !isSessionReady()) {
      await this.loadTranscript(record);
    } else {
      this.clearLoadingNoticeIfIdle(record.session.id);
    }
  }

  /**
   * Load one transcript, claiming the single-flight `readLoad` slot.
   *
   * Concurrent `/message` reads for other unloaded sessions wait in `readLoadWaiters`
   * (waking focused/viewed sessions ahead of background prefetches), keeping
   * `session/load` strictly serialized. The slot is set synchronously here, with no
   * `await` in between, so two readers cannot both claim it.
   */
  private async loadTranscript(record: SessionRecord): Promise<void> {
    const load = (async () => {
      // ★ "Try again later" has to mean something. A failed restore leaves the record remembered
      // but unbound, and the map still knows which agent session it is; that a load failed a
      // minute ago (another writer holding it, which is how dsh answers) says nothing about now.
      // So each NEW read of the tab re-arms exactly ONE attempt from the map — never a create,
      // and never a retry storm inside a single request (the flag still stops that).
      if (record.acpSessionId === undefined && record.loadFailed) {
        const remembered = this.sessionMap.acpIdFor(record.session.id);
        if (remembered) {
          record.loadFailed = false;
          this.bindAgentSessionId(record, remembered);
          // ★ The agent may already be attached: a palette warm-up (`GET /api/command`) or
          // `/model` ran `ensureAgent` after the failure and cached the client without a load.
          // `ensureAgent` only treats a `wanted` id as a load for a cached agent when this
          // flag is set — otherwise it would re-ask the agent to load a session it already
          // has on every call. See `restoreArmed` in state.ts.
          record.restoreArmed = true;
          this.log(`[bridge] retrying the remembered session '${remembered}' for '${record.session.id}' on this request`);
        }
      }
      try {
        await this.ensureAgent(record);
      } catch (err) {
        this.log(`[bridge] could not load the transcript for ${record.session.id}: ${String(err)}`);
      }
    })();
    this.readLoad = { sessionId: record.session.id, startedAt: Date.now(), done: load };
    try {
      await load;
    } finally {
      if (this.readLoad?.sessionId === record.session.id) this.readLoad = null;
      this.clearLoadingNotice(record.session.id);
      this.dispatchNextReadLoad();
    }
  }

  private seedFocusIfUnset(sessionId: string): void {
    if (!this.focus) this.focus = { id: sessionId, at: Date.now() };
  }

  private promoteForeground(sessionId: string): void {
    this.lastViewedSessionId = sessionId;
    this.foregroundSessionId = sessionId;
    this.startupViewedIds.clear();
    this.focus = { id: sessionId, at: Date.now() };
    // OpenCode's TUI often coalesces an already-in-flight background /message prefetch on
    // tab switch and only signals the switch via /terminal, /job, or /rpc; schedule here
    // if this session is already queued or running its session/load.
    if (this.isReadLoadPending(sessionId)) {
      this.scheduleLoadingNotice(sessionId);
    }
  }

  private recordSessionFocus(
    rawUrl: string | undefined,
    method: string,
    rest: string,
    sessionId: string,
  ): void {
    if (rest === '' && method === 'DELETE') return;
    if (rest === '' && method === 'GET') {
      this.noteFocus(sessionId);
      return;
    }
    if (rest === '/message' && method === 'GET') {
      const limit = Number.parseInt(
        new URL(rawUrl ?? '/', 'http://localhost').searchParams.get('limit') ?? '',
        10,
      );
      if (Number.isFinite(limit) && limit > BridgeServer.PREFETCH_MESSAGE_LIMIT) {
        this.promoteForeground(sessionId);
        return;
      }
      this.seedFocusIfUnset(sessionId);
      return;
    }
    if (
      method === 'GET' &&
      ['/inbox', '/permission', '/form', '/diff', '/terminal', '/todo'].includes(rest)
    ) {
      this.seedFocusIfUnset(sessionId);
      return;
    }
    if (method === 'POST' || method === 'PATCH' || method === 'PUT' || (rest === '/export' && method === 'GET')) {
      this.promoteForeground(sessionId);
    }
  }


  private noteFocus(sessionId: string): void {
    const now = Date.now();
    const previous = this.focus;
    if (previous === undefined || previous.id === sessionId) {
      this.focus = { id: sessionId, at: now };
      return;
    }
    // Another session inside the same burst is the startup prefetch, not a tab switch.
    const focusGapMs = this.options.focusGapMs ?? BridgeServer.FOCUS_GAP_MS;
    if (now - previous.at < focusGapMs) return;
    this.focus = { id: sessionId, at: now };
  }

  private focusRecord(): SessionRecord | undefined {
    const focus = this.focus;
    if (!focus) return undefined;
    if (Date.now() - focus.at > 10 * 60_000) return undefined; // stale: a new client may be attached
    return this.state.get(focus.id);
  }

  private bindAgentSessionId(record: SessionRecord, acpSessionId: string): void {
    if (record.acpSessionId && record.acpSessionId !== acpSessionId) {
      this.acpRecords.delete(record.acpSessionId);
    }
    record.acpSessionId = acpSessionId;
    record.session.acpSessionId = acpSessionId;
    this.acpRecords.set(acpSessionId, record);
  }

  private recordForAgentSession(agentSessionId: string): SessionRecord | undefined {
    if (!agentSessionId) return undefined;
    const cached = this.acpRecords.get(agentSessionId);
    if (cached && cached.acpSessionId === agentSessionId && this.state.get(cached.session.id) === cached) {
      return cached;
    }
    const found = this.state.get(agentSessionId);
    if (found && found.acpSessionId === agentSessionId) {
      this.acpRecords.set(agentSessionId, found);
      return found;
    }
    return undefined;
  }

  /** The bridge session that owns an ACP session id (for routing shared-connection callbacks). */
  private bridgeIdForAgentSession(agentSessionId: string): string | undefined {
    return this.recordForAgentSession(agentSessionId)?.session.id;
  }

  /**
   * Bring this record's agent (and, when it has to, its ACP session) up.
   *
   * `options.create` is the permission to run `session/new` for a record whose restore
   * FAILED. Such a record is deliberately left "remembered but unbound" (see
   * `abandonRestore`), and the first prompt is the only thing allowed to materialise it —
   * exactly what native `opencode --session <unknown-id>` does. Every other caller (a
   * transcript read, `/api/command`'s palette warm-up, `/model`, the catalog wait) passes
   * nothing and therefore cannot quietly bind a new conversation and hide the real one.
   */
  private ensureAgent(
    record: SessionRecord,
    options: { create?: boolean } = {},
  ): Promise<{ agent: AcpClient; sessionId: string }> {
    // The same record's in-flight startup joins it instead of starting a second one. But
    // joining is not enough for correctness: a caller that arrives *after* `agents.set()`
    // ran inside the first attempt but *before* that attempt finished its `session/load`
    // used to check `agents.has()`, find the half-built agent, and serve whatever the
    // record held — for `/message` that was an empty transcript, because the replay the
    // load produces had not landed yet. Every caller must await the attempt's promise.
    const inFlight = this.pendingAgents.get(record.session.id);
    if (inFlight) return inFlight;
    // A cached agent can exist while its pooled connection is still initializing (or its
    // initialize failed): `/api/command` and `/api/model` attach the first tab's client before
    // `initialize()` settles, and the prompt path then reads `this.agents` as ready. The SDK
    // rejects `session/prompt` before initialize with "ACP connection must be initialized",
    // so wait for the pool's readiness before reusing an uninitialized cached client.
    const poolKey = `${record.agent?.command ?? this.options.command}\u0000${(record.agent?.args ?? this.options.args ?? []).join('\u0000')}`;
    const poolReady = this.poolReady.get(poolKey);
    const cached = this.agents.get(record.session.id);
    if (cached && poolReady && !this.initializedAgents.has(cached)) {
      return poolReady.then(() => this.ensureAgent(record, options));
    }
    const attempt = (async () => {
      let existing = this.agents.get(record.session.id);
      // Whether THIS attempt starts the agent or found one already attached. It decides what
      // an unbound record may do below: a fresh agent is allowed to run `session/new` (the
      // first read of a record has always created it), an attached one is not unless the
      // caller says `create` — the palette warm-up attaches without creating.
      let fresh = false;
      if (!existing) {
        // A restored tab may belong to another agent than the one this bridge launched with;
        // the record carries that binding (see the adoption path). Spawn argv directly — no
        // shell — and say which agent this session is getting.
        const binding = record.agent ?? this.agentBinding();
        // ★ IDENTITY and EXECUTABLE are two different strings. `binding.command` is the command
        // as the user typed it (`dsh`) — that is what the map, the pool logs and the
        // "belongs to …" guard must speak — while the thing to SPAWN is `options.command`, which
        // the service resolved from that same typed name (`…/@deepseek-ai/dsh/lib/bin.js`).
        // Spawning the typed form made the executable depend on PATH at request time (and made a
        // test that passes an absolute `command` spawn whatever else answered to the typed name
        // instead); spawning the resolved form is the point of having resolved it.
        const executable = record.agent ? record.agent.command : this.options.command;
        const cwd = record.directory ?? this.options.directory;
        if (!existsSync(cwd)) {
          // spawn reports ENOENT for a missing cwd exactly like a missing binary, which made
          // "this session's workspace is gone" look like "the agent is not installed".
          throw new Error(`the session's directory no longer exists: ${cwd}`);
        }
        if (record.agent) {
          this.log(
            `[bridge] starting '${agentBindingLabel(binding)}' for ${record.session.id} ` +
              `(the agent that created it)`,
          );
        }
        const key = `${executable}\u0000${binding.args.join('\u0000')}`;
        const pooled = this.pools.get(key);
        if (pooled) {
          const ready = this.poolReady.get(key);
          if (ready) {
            this.log(`[bridge] waiting for the '${agentBindingLabel(binding)}' connection to initialize for ${record.session.id}`);
            await ready;
          }
          this.log(`[bridge] reusing the '${agentBindingLabel(binding)}' connection for ${record.session.id}`);
          existing = pooled;
        } else {
          const created = new AcpClient({
            command: executable,
            args: binding.args,
            cwd: (record.directory ?? this.options.directory),
            env: this.options.env,
            onLog: (line) => this.log(this.formatAcpLog(line)),
          });
          this.wireAgentLogging(created);
          // One handler for the whole connection: route by the ACP session the request
          // names, because the handler is installed once and serves every session.
          created.onPermission((req) => {
            const bridgeId = this.bridgeIdForAgentSession(req.sessionId);
            if (!bridgeId) {
              this.log(`[bridge] permission for an unknown session ${req.sessionId}; rejecting`);
              return Promise.resolve({ outcome: { outcome: 'cancelled' as const } });
            }
            return this.awaitPermission(bridgeId, req);
          });
          created.onElicitation((req) => {
            const bridgeId = this.bridgeIdForAgentSession(req.sessionId ?? '');
            if (!bridgeId) {
              this.log(`[bridge] elicitation for an unknown session ${req.sessionId}; cancelling`);
              return Promise.resolve({ action: 'cancel' as const });
            }
            return this.awaitElicitation(bridgeId, req);
          });
          // ★ Register the client and its readiness promise together, before awaiting:
          // a concurrent tab finds the client in `pools` and waits on the same promise.
          const ready = created.initialize();
          this.poolReady.set(key, ready);
          this.pools.set(key, created);
          try {
            await ready;
            this.initializedAgents.add(created);
          } catch (err) {
            this.evictFromPool(created);
            await created.dispose().catch(() => undefined);
            throw err;
          }
          existing = created;
        }
        const agent = existing;
        await this.abortIfDeleted(record, agent);
        this.agents.set(record.session.id, agent);
        const who = agent.capabilities.agentName;
        record.backendName = who && who !== 'unknown' ? who : this.launchName();
        // Attach the translator the moment the agent exists, before any branch runs:
        // agents announce things as they come up (dsh sends ~45 slash commands around
        // session/new), and until now the listener only appeared on the first prompt —
        // every pre-prompt announcement (commands, titles, config) was dropped. The
        // load branch below mutes the translator for its replay window, so the replay
        // still lands only in `record.history` and never renders twice.
        this.attachTranslator(record, existing);
        fresh = true;
      }
      // From here on both paths are the same. An attached client is never replaced: `pools`
      // shares one connection per agent program, and the load attempt below runs against
      // whichever client this record is attached to.
      const agent = existing;
      return this.withMutedConfigUpdates(record.session.id, async () => {
        // ★ The record's OWN id wins; the options-level `resumeSession` is for the
        // pre-created resume record ONLY (it has no acpSessionId of its own yet).
        // The reversed precedence — `resumeSession ?? record.acpSessionId` — made
        // EVERY adopted tab load the SAME process-level resume id: the a2.txt tab
        // loaded the -c'd conversation's id, the alias tabs of that same agent
        // session then collided with the pre-created record's live agent (one
        // writer per session) and fell into "NOT resumed" ×3 with three fresh
        // shells under their ids. A record that already knows which agent session
        // it is (adopted or imported) always loads THAT id.
        // The pre-created resume record is the one KEYED by the resume id pair
        // (`ensureSession` creates it as resumeVisibleSessionId ?? resumeSession),
        // so match on that key — works for both the launcher (which passes both
        // ids) and a direct constructor caller that passes only resumeSession.
        const resumeRecordKey = this.options.resumeVisibleSessionId ?? this.options.resumeSession;
        // `record.loadFailed` keeps the second attempt from being a third try at the same dead
        // id: the launcher's `resumeSession` is what the pre-created record is keyed by, so
        // without this the first prompt would re-run the load that just failed instead of
        // creating the conversation there.
        const wanted =
          record.acpSessionId ??
          (!record.loadFailed && resumeRecordKey !== undefined && record.session.id === resumeRecordKey
            ? this.options.resumeSession
            : undefined);
        // ★ The load attempt is owed to an ALREADY ATTACHED agent too: a caller that may not
        // create (`/api/command`'s palette warm-up, `/model`) ran `ensureAgent` after a failed
        // restore and cached the client; the next `/message` read then re-armed the map's
        // remembered id (`restoreArmed`). This branch used to live only in the "no agent" path,
        // so the retry logged `retrying the remembered session` and then did nothing at all —
        // `existing` was truthy and the whole load branch was skipped.
        if (wanted && (fresh || record.restoreArmed === true)) {
          // Consumed BEFORE the request, so exactly ONE load belongs to the request that armed
          // it: a later warm-up cannot turn the retry into a load loop, and a failure re-arms
          // `loadFailed`, which keeps every `create: false` caller away until the next read.
          record.restoreArmed = false;
          return this.restoreInto(record, agent, wanted);
        }
        // ★ A failed restore leaves the record "remembered but unbound", and starting a
        // session for it from any caller other than the prompt is exactly the rescue this
        // design removed: it would bind a new conversation under the visible id and hide the
        // real one. Only the prompt path (`create: true`) may create here.
        if (record.loadFailed && options.create !== true) {
          return { agent, sessionId: record.acpSessionId ?? record.session.id };        }
        // ★ An already-attached agent with an unbound record: a caller that was not allowed to
        // create a session (`/api/command`'s palette warm-up, `/model`) ran `ensureAgent` after
        // a failed restore, so the client is cached but no ACP session was made. The first
        // prompt is what fills that gap — without this guard the prompt would receive the
        // visible id as its ACP session id and fail on a session the agent never had.
        if (!fresh && options.create !== true) {
          return { agent, sessionId: record.acpSessionId ?? record.session.id };
        }
        if (record.acpSessionId !== undefined) {
          return { agent, sessionId: record.acpSessionId };
        }
        return { agent, sessionId: await this.createAgentSession(record, agent) };
      });
    })();
    // ★ The tracked promise clears `pendingAgents` BEFORE it settles for its callers, so a
    // caller that awaits it and then re-enters `ensureAgent` (the prompt path does, for a
    // failed restore that left the record unbound) starts a FRESH attempt instead of joining
    // the one that just finished. `finally` on the derived promise is what guarantees that
    // order: the caller's continuation runs after it.
    const tracked = attempt
      .catch((err: unknown) => {
        // Drop the half-built client. It was cached before `initialize()` /
        // `resumeSession()` had succeeded, and the retry path returns any cached
        // agent as if it were established - so leaving it here turned every
        // retry into a silent no-op. That is what made a failing resume cost the
        // full `waitForCatalog` deadline (30s) with a single error line at the
        // start and nothing after it.
        this.agents.delete(record.session.id);
        throw err;
      })
      .finally(() => this.pendingAgents.delete(record.session.id));
    this.pendingAgents.set(record.session.id, tracked);
    return tracked;
  }

  /**
   * The load/resume attempt for a record whose `wanted` agent id is known.
   *
   * Extracted verbatim from `ensureAgent`'s old `if (wanted)` branch, so a record that is
   * unbound but ALREADY has an agent attached (the palette warm-up runs before the retry
   * read) runs exactly the same path: every capability branch, notice and log line, and the
   * `abandonRestore` contract that a failed restore never creates a session.
   */
  private async restoreInto(
    record: SessionRecord,
    agent: AcpClient,
    wanted: string,
  ): Promise<{ agent: AcpClient; sessionId: string }> {
    // Set before the request, not after: the translator filters replayed
    // updates by `record.acpSessionId`, so a late assignment drops them all.
    this.bindAgentSessionId(record, wanted);
    // Exposed on the session so it is visible over HTTP: the id the UI shows is
    // ours (the spec's session-id pattern is `^ses`, and the agent's id does not
    // exist until `session/new` answers), but nothing else tells you which
    // session the agent thinks this is.
    record.session.acpSessionId = wanted;
    const directory = record.directory ?? this.options.directory;
    // ★ Three outcomes, decided by what the agent ADVERTISES, and worded so
    // the log and the title tell the truth. ACP forbids calling
    // `session/load` without `loadSession` and `session/resume` without
    // `sessionCapabilities.resume`, so the capability decides which call we
    // may make; what we cannot do is said out loud instead of guessed at.
    //
    // The wording here is not cosmetic. The previous shape logged
    // "NOT resumed: … started a new session under that id" on the RESUME
    // path, where nothing was started — the resume had worked and only the
    // transcript was empty — and it prefixed the title with `[not resumed]`,
    // which the client then PERSISTED into its tab layout. The owner read
    // their own successfully-resumed conversation as a failed one.
    /**
     * Leave the tab exactly as a failed restore should: REMEMBERED BUT UNBOUND.
     *
     * No rescue: a failed load never creates an agent session, and the first prompt is
     * what creates one — the same semantics native `opencode --session <unknown-id>`
     * has (the id is kept, and the first prompt materialises it:
     * `packages/cli-rs/crates/cli/src/commands/default.rs:63`). The old
     * `startFreshAfterLoad` did the opposite: it bound a NEW agent session under the
     * visible id and renamed the title, hiding the real conversation for good (four
     * measured incidents in one day).
     *
     * So: clear the binding (both the internal field and the one served over HTTP),
     * leave the map's pairing untouched (a later run can still load the real session),
     * un-cache the agent so the next `ensureAgent` runs the "no acpSessionId" branch,
     * and say in the transcript what failed and what typing does.
     */
    const abandonRestore = (notice: string): void => {
      if (record.acpSessionId) this.acpRecords.delete(record.acpSessionId);
      record.acpSessionId = undefined;
      record.session.acpSessionId = undefined;
      // Stops the options-level `resumeSession` from being tried again on the next
      // call: the launcher passes it for the pre-created record, and with the binding
      // cleared `ensureAgent` would otherwise re-run the same failed load forever.
      record.loadFailed = true;
      // Unbind, do NOT dispose: `pools` shares one connection per agent program, so
      // disposing here would kill every other tab's session. The next `ensureAgent`
      // finds the same pooled client again.
      this.agents.delete(record.session.id);
      // ★ A failed restore must leave the tab IDLE, not mid-turn. The ownership filter makes
      // another session's replay unable to open a turn here, but a half-applied frame could still
      // have opened one before the failure; `abandon` settles it (only if there is something to
      // settle) and wipes the per-record bookkeeping. The loading notice is cleared for the same
      // reason: "Loading session history…" must not outlive the attempt that answers it.
      this.translators.get(record.session.id)?.abandon(record);
      this.clearLoadingNotice(record.session.id);
      this.appendNotice(record, notice);
    };
    if (agent.capabilities.loadSession) {
      // The backend replays the transcript as `session/update`
      // notifications. Collect them into history entries rather than
      // letting the live translator have them: a replay has no turn or
      // step framing, and the translator reads its boundaries from there,
      // so it would collapse the whole thing into one malformed message.
      // History entries render through the same path as the disk reader,
      // which is the one already known to work.
      const replay: SessionUpdate[] = [];
      // The translator is attached (see ensureAgent's preamble) and would happily
      // render the replay as live rows; this bridge serves the replay from
      // `record.history` instead, so mute it for the collection window — the same
      // mechanism /cd's re-load uses.
      const loadTranslator = this.translators.get(record.session.id);
      loadTranslator?.mute();
      let collecting = true;
      let emittedModelUpdate = false;
      const onReplayUpdate = (sessionId: string, update: SessionUpdate): void => {
        if (!collecting || sessionId !== record.acpSessionId) return;
        // A replay carries configuration too, and that is not transcript content. Capturing
        // it into `replay` alone meant the catalog stayed on `acp/default` for a whole
        // restored session, because a restore never goes through `session/new` — measured:
        // `real=none` on every catalog read after a restart, while before it read
        // `real=fake/model-1`. Applying it here keeps the model list honest after a reopen.
        if (update['sessionUpdate'] === 'config_option_update') {
          const options = update['configOptions'] as SessionConfigOption[] | undefined;
          agent.applyConfigOptions(sessionId, options);
          // The client fetched the catalog before this adoption (at startup) and saw
          // only the placeholder; nothing else would tell it to look again. The
          // replayed config IS a catalog change — say so, or every model stays
          // `(unavailable)` and the composer stays locked on the restored session.
          this.emitModelUpdated(record);
          emittedModelUpdate = true;
          // Wait for reconcileSessionMode() after loadSession finishes before emitting
          // agent.updated, so transient default mode values during replay don't flip-flop.
          // The session's own model has to move with it. `session.step.started` carries
          // `model: record.model ? {...} : undefined`, and the client inserts the assistant
          // row from that event before dereferencing `message.model.providerID` in its
          // footer — measured: a restored session whose load updated the config but left
          // `record.model` unset crashed the TUI with exactly that TypeError on the next
          // turn. This is the replay path, so the model is applied silently: the row that
          // needs it has not been emitted yet, and `session.model.selected` is for a switch
          // the user made, not for state the agent replayed.
          const replayModel = options ? modelFromConfigOptions(options) : undefined;
          this.applyLoadedModel(record, replayModel);
          return;
        }
        replay.push(update);
      };
      agent.on('update', onReplayUpdate);
      this.log(`[bridge] history: backend advertises loadSession, replaying ${wanted} over ACP`);
      // ★ A cross-directory invariant, and the only one this bridge can honestly state.
      //
      // An agent-side session id belongs to a WORKSPACE: dsh keeps each one under
      // `~/.dsh/sessions/<slug of its directory>/<id>`, so an id recorded in one place
      // is not loadable from another. The bridge cannot check that store itself — the
      // layout is the agent's private business (ACP has no "where does this id live"
      // query, and every agent may place sessions anywhere), so hardcoding dsh's path
      // here would be claiming knowledge we do not have. What we DO have is the
      // directory WE recorded when the pairing was written. A load whose cwd disagrees
      // with it is exactly the cross-wiring that hands one workspace's id to another
      // (measured: two restored tabs came back as new conversations while the log went
      // straight from "asking the agent to load" to "new agent session", with nothing
      // naming the id or the directory). Refuse it ourselves instead of letting the
      // agent answer something opaque — the load failure path below leaves the tab
      // remembered but UNBOUND, and says why in the transcript.
      //
      // Deliberately NOT applied to `/cd`'s re-load: moving a session to a new
      // directory is the whole point of that route.
      const ownerDirectory = this.sessionMap.directoryFor(record.session.id);
      // `canonicalPath` (symlinks resolved), never a string compare: the map stores
      // whatever spelling the client sent while the bridge may have been launched with
      // the other spelling of the same place (`/var/...` vs `/private/var/...` on macOS,
      // a trailing `/.`, a symlinked workspace). Refusing one directory because it is
      // spelled two ways would be worse than the bug this guards.
      const foreignDirectory =
        ownerDirectory !== undefined && canonicalPath(ownerDirectory) !== canonicalPath(directory)
          ? ownerDirectory
          : undefined;
      // The agent's own words. `message` is usually just "Internal error"; dsh puts the
      // sentence that explains the failure in `error.data.details`, and showing only the
      // former made this path guess "another process is holding it" for a corrupt file.
      // (`loadFailureText` is module-level, next to `restoreFailureNotice`.)
      try {
        if (foreignDirectory !== undefined) {
          // The load is refused BEFORE the agent is asked: a failure we already know
          // costs no round trip, and the line names both directories so the cause needs
          // no re-run to identify.
          this.log(
            `[bridge] history: refusing to load '${wanted}' (lives in '${foreignDirectory}') into '${directory}'; ` +
              `no new session created — the tab stays unbound until the first prompt`,
          );
          abandonRestore(
            `Cannot restore: this session was recorded in ${foreignDirectory}, but this tab works in ${directory}. ` +
              `Sending a message starts a new conversation here.`,
          );
          return { agent, sessionId: record.session.id };
        }
        this.log(`[bridge] history: asking the agent to load '${wanted}' over ACP`);
        try {
          await agent.loadSession(wanted, directory);
          this.log(`[bridge] history: load answered, ${replay.length} replayed updates`);
          // The response carries the session's own config options; agents that
          // report them only here (not as a `config_option_update` notification)
          // otherwise leave the record on the catalog default.
          const loadedOptions = agent.configOptionsFor(wanted);
          const loadedModel = modelFromConfigOptions(loadedOptions);
          this.applyLoadedModel(record, loadedModel);
          if (!emittedModelUpdate && loadedOptions.length > 0) {
            this.emitModelUpdated(record);
            emittedModelUpdate = true;
          }
          this.rememberPairing(record.session.id, wanted, directory, record.agent ?? this.agentBinding(), record.model);
          await this.reconcileSessionMode(record, agent, wanted);
          await this.reconcileSessionVariant(record, agent, wanted);
        } catch (err) {
          // ★ THE final failure, logged with everything needed to tell the causes apart.
          //
          // This is the line the measured incident lacked: the log went straight from
          // "asking the agent to load '<id>'" to "new agent session …", leaving "the agent
          // refused", "the id was wrong" and "the workspace was locked" indistinguishable,
          // with no id, directory or error to tell them apart. Both ids and the directory
          // ride on it because any of the three can be the one that was wrong.
          //
          // ONE attempt — no retry (owner's call: `直接失败不建`). The failure is followed
          // by the notice and by nothing else; the tab stays unbound.
          const reason = loadFailureText(err);
          this.log(
            `[bridge] history: load of '${wanted}' failed: ${reason} ` +
              `(visible id '${record.session.id}', directory '${directory}'); ` +
              `no new session created — the tab stays unbound until the first prompt`,
          );
          replay.length = 0; // discard whatever half arrived
          abandonRestore(restoreFailureNotice(reason, wanted));
          return { agent, sessionId: record.session.id };
        }
      } finally {
        collecting = false;
        agent.off('update', onReplayUpdate);
        loadTranslator?.unmute();
      }
      const entries = historyFromReplay(replay, {
        directory,
        childSessionUpdates: agent.capabilities.childSessionUpdates || this.localSubagentTapEnabled,
      });
      record.history = entries.map((entry) =>
        toSessionMessage(entry, record, record.backendName ?? PLACEHOLDER_BACKEND, this.defaultModel()),
      );
      this.log(
        `[bridge] history: ${replay.length} replayed updates → ${record.history.length} messages, no disk read`,
      );
      // ★ Do NOT touch `updated` here. Loading a session is not activity: the TUI prefetches
      // `/message` for every remembered tab at startup and `/resume` hydrates through the same
      // route, so a bump made every historical conversation look like "today" and pushed it out of
      // the top rows. `-c` no longer depends on it (the launcher resolves it from SessionMap before
      // the bridge starts), and the guard against `-c` picking the pre-created shell is the
      // `state.all()` ordering, not this.
      // Same reason as the resume branch: `-s` pre-creates the record with the
      // directory basename, and a replayed history does not carry the name.
      const rememberedName = this.sessionMap.titleFor(record.session.id);
      if (rememberedName && !record.titleFromAgent && !record.titleFromUser) {
        this.adoptStoredTitle(record, rememberedName);
      }
      void this.applyBackendTitle(record, agent);
      return { agent, sessionId: wanted };
    }
    if (agent.capabilities.resumeSessions) {
      // ACP's `session/resume` = "reconnect to an existing session WITHOUT
      // replaying history". The agent keeps its context, so the conversation
      // genuinely continues; there is simply no transcript to draw on the
      // client's first frame. Saying "not resumed" about this was the single
      // most misleading line in the bridge.
      try {
        await agent.resumeSession(wanted, directory);
        // ★ The resume RESPONSE carries the session's own config options (the
        // same shape `session/new` returns), so this is where the session's real
        // model comes from. Without it the record kept the catalog default —
        // measured on a real agent: the restored session's first turn was sent
        // with a different model than the conversation had used, and the footer
        // named the wrong one. The model genuinely in use is the session's own.
        const resumedModel = modelFromConfigOptions(agent.configOptionsFor(wanted));
        this.applyLoadedModel(record, resumedModel);
        // ★ Tell the client the CATALOG changed, not just the model.
        //
        // The client fetches `/api/model` at startup — before this resume has run — and
        // sees only the placeholder, so the composer names `default` and `/models` lists
        // nothing. `session.model.selected` does not help: it updates the current model and
        // inserts a "model-switched" row, but never refetches the list. `model.updated` is
        // the event the client turns into `result.location.model.sync(...)`.
        //
        // The `session/load` path already emitted this for the same reason; resume did not,
        // and a resumed session therefore had a right card and a wrong footer. Measured on
        // `dsh --profile acp`: the resume response carries 2 config options (49 models) while
        // `/api/model` had answered with the placeholder one moment earlier.
        this.emitModelUpdated(record);
        this.log(
          `[bridge] resumed '${wanted}' without replay (session/resume carries no history); whether the ` +
            `model still has the earlier conversation is up to the agent — measured both ways on the same profile`,
        );
        this.rememberPairing(record.session.id, wanted, directory, record.agent ?? this.agentBinding(), record.model);
        await this.reconcileSessionMode(record, agent, wanted);
        await this.reconcileSessionVariant(record, agent, wanted);
        // ★ No title marker (owner's call, 2026-10-18): the notice in the transcript
        // already says why the history is missing, so the tab keeps the conversation's
        // real name. Base it on the map's remembered name — `-s` pre-creates the record
        // with the directory basename, and without this a restore showed `tau` instead
        // of the name the first prompt gave the conversation.
        const remembered = this.sessionMap.titleFor(record.session.id);
        if (remembered) this.adoptStoredTitle(record, remembered);
        else record.session.title = stripTitleMarkers(record.session.title);
        // ★ Name the agent. "this agent" made a reader guess which one — and the answer is
        // the command they typed after `--`, which is the only thing they can act on.
        this.appendNotice(
          record,
          `Resumed without showing history: this agent "${agentBindingLabel(
            record.agent ?? this.agentBinding(),
          )}" has no session/load capability`,
        );
      } catch (err) {
        const text = loadFailureText(err);
        this.log(
          `[bridge] session/resume('${wanted}') failed: ${text} ` +
            `(visible id '${record.session.id}', directory '${directory}'); ` +
            `no new session created — the tab stays unbound until the first prompt`,
        );
        abandonRestore(restoreFailureNotice(text, wanted));
        return { agent, sessionId: record.session.id };
      }
      void this.applyBackendTitle(record, agent);
      return { agent, sessionId: record.acpSessionId ?? wanted };
    }
    // Neither capability: this agent cannot reconnect to an existing session
    // at all, and calling either method would be a spec violation (and, for a
    // strict agent, an error the user never sees). Say exactly that, and leave the
    // tab UNBOUND — the first prompt creates a conversation there, exactly as a
    // native `opencode --session <unknown-id>` does.
    this.log(
      `[bridge] cannot resume '${wanted}': agent advertises neither session/load nor sessionCapabilities.resume ` +
        `(visible id '${record.session.id}', directory '${directory}'); no new session created — the tab stays ` +
        `unbound until the first prompt`,
    );
    abandonRestore(
      'Cannot restore: this agent does not support reopening an existing session. Sending a message starts a new conversation here.',
    );
    return { agent, sessionId: record.session.id };
  }

  /**
   * Create the ACP session behind a record that has none, and make it the one in use.
   *
   * Shared by `ensureAgent`'s "no acpSessionId" branch and by its late guard: an agent can
   * already be attached while the record is still unbound (a non-creating caller started it
   * after a failed restore), and the FIRST PROMPT is what creates the session — native
   * `opencode --session <unknown-id>` semantics.
   */
  private async createAgentSession(record: SessionRecord, agent: AcpClient): Promise<string> {
    // ★ The ONLY window in which a record with no binding may accept agent updates: `session/new`
    // announces commands/config for the fresh id BEFORE the response names it. Without the window
    // those announcements were dropped (that is what the old conditional filter bought); with the
    // window open forever they were another session's whole replay (what the host measured). The
    // window is opened here and closed in the `finally`, and the binding is assigned in the same
    // synchronous run, so the ownership test becomes exact the moment the id is known.
    this.creatingSessions.add(record.session.id);
    try {
      record.bindingNewSession = true;
      let session: Awaited<ReturnType<AcpClient['newSession']>>;
      try {
        session = await agent.newSession(record.directory ?? this.options.directory);
        // ★ The session may have been deleted while `session/new` was in flight. Creating it anyway
        // would leave an ACP session nobody can reach and keep the pooled client alive for a record
        // that no longer exists, so release it here and let the caller see a failure it can ignore.
        if (this.deletedSessions.has(record.session.id)) {
          agent.takeEarlyUpdates(session.sessionId);
          await this.abortIfDeleted(record, agent, session.sessionId);
        }
        this.bindAgentSessionId(record, session.sessionId);
      } finally {
        record.bindingNewSession = false;
      }
      const savedSessionMode = this.sessionMap.modeFor(record.session.id) ?? record.pendingMode;
      const savedSessionModel =
        this.sessionMap.modelFor(record.session.id) ?? record.pendingModel ?? record.model;
      this.sessionMap.rememberBoth(
        record.session.id,
        session.sessionId,
        record.directory ?? this.options.directory,
        // A fresh session's first prompt derives the title before this write runs, so the
        // pairing carries it (owner's call: the restore must show the real name, not the
        // directory). `deriveTitle` already wrote it when the pairing existed at prompt time;
        // this is the case where it did not.
        record.titleDerived ? record.session.title : undefined,
        record.agent ?? this.agentBinding(),
        false,
        savedSessionMode,
        savedSessionModel,
      );
      this.sessionMap.flush();
      this.log(`[bridge] session ${record.session.id} -> acp ${session.sessionId} in ${record.directory ?? this.options.directory}`);
      // Attach here, not only on the first prompt: the agent announces things as it
      // comes up — `available_commands_update` among them (dsh sends ~45 commands right
      // after session/new) — and without a listener they were dropped, which is why
      // GET /api/command answered an empty palette even after the agent had started.
      // The prompt path's `?? attachTranslator` stays idempotent; the load branch above
      // keeps its own replay collector and is deliberately not doubled.
      this.attachTranslator(record, agent);
      // ★ The agent may speak BEFORE `session/new` answers (dsh announces ~45 slash commands in that
      // window). AcpClient buffers those frames per id; the binding now exists and the listener is
      // attached, so re-emit them as ordinary updates and let the one implementation apply them.
      const early = agent.takeEarlyUpdates(session.sessionId);
      if (early.length > 0) {
        this.log(`[bridge] ${early.length} update(s) arrived before session/new answered; applying them now`);
        const translator = this.translators.get(record.session.id) ?? this.attachTranslator(record, agent);
        for (const update of early) this.applyAgentUpdate(record, agent, translator, update);
      }
      if (agent.configOptionsFor(session.sessionId).length > 0) {
        this.adoptCatalogModels();
        this.emitModelUpdated(record);
      }
      await this.reconcileSessionConfig(record, agent, session.sessionId);
      return session.sessionId;
    } finally {
      this.creatingSessions.delete(record.session.id);
    }
  }

  private hasPriorConversation(record: SessionRecord): boolean {
    return record.messages.some((m) => m.role === 'assistant') || (record.history?.length ?? 0) > 0;
  }

  private captureTurnBaseline(record: SessionRecord): void {
    if (record.turnBaseline || !this.hasPriorConversation(record)) return;
    record.turnBaseline = {
      mode: this.effectiveModeFor(record),
      model: record.model ? { ...record.model } : undefined,
    };
  }

  private updateTurnBaseline(record: SessionRecord, model: SessionMapModel): void {
    record.turnBaseline = { mode: this.effectiveModeFor(record), model: { ...model } };
  }

  private applyBusyModelSwitch(record: SessionRecord, nextModel: SessionMapModel): void {
    const previousSessionModel = record.session.model ? { ...record.session.model } : undefined;
    const nextVariant = normalizeVariant(nextModel.variant);
    const selectionChanged =
      previousSessionModel?.providerID !== nextModel.providerID ||
      previousSessionModel?.id !== nextModel.modelID ||
      normalizeVariant(previousSessionModel?.variant) !== nextVariant;
    this.log(
      `[bridge] /model: deferring ${nextModel.providerID}/${nextModel.modelID} mid-turn until current turn finishes`,
    );
    record.pendingModel = { providerID: nextModel.providerID, modelID: nextModel.modelID };
    // An omitted variant mid-turn is "no opinion", not "reset to default" (clients re-post
    // `{ providerID, id }` without `variant` before/during turns). Only an explicit variant
    // is queued for post-turn reconciliation.
    if (nextVariant !== undefined) {
      record.pendingVariant = nextVariant;
    } else if (record.pendingVariant !== undefined) {
      record.pendingVariant = undefined;
    }
    this.setSessionModel(record, nextModel);
    if (selectionChanged) this.emitModelSelected(record, nextModel, previousSessionModel);
  }

  private async applyIdleModelSwitch(
    record: SessionRecord,
    agent: AcpClient,
    acpSessionId: string,
    nextModel: SessionMapModel,
  ): Promise<void> {
    const previousSessionModel = record.session.model ? { ...record.session.model } : undefined;
    const previousVariant = normalizeVariant(record.model?.variant);
    const nextVariant = normalizeVariant(nextModel.variant);
    const current = modelFromConfigOptions(agent.configOptionsFor(record.acpSessionId));
    if (current && current.providerID === nextModel.providerID && current.modelID === nextModel.modelID) {
      this.log(
        `[bridge] /model: ${nextModel.providerID}/${nextModel.modelID} is already selected; not calling the agent`,
      );
      await this.withMutedConfigUpdates(record.session.id, () =>
        this.applyVariant(record, agent, acpSessionId, nextVariant, previousVariant),
      );
    } else {
      // Send back the value the agent itself advertises, rather than a format we
      // assume. opencode publishes JSON arrays (`["provider","model"]`) while dsh
      // publishes `provider/model`, and writing the wrong one is an error from the
      // agent — "Invalid params: model value must be a \"provider/model\" string" —
      // which the desktop shows as "request failed / unknown error" and leaves the
      // session on the old model (with the picker claiming the new one).
      const sessionOptions = agent.configOptionsFor(record.acpSessionId);
      const switchOptions = sessionOptions.length > 0 ? sessionOptions : agent.anyConfigOptions();
      const wanted = resolveAdvertisedModelValue(switchOptions, nextModel.providerID, nextModel.modelID);
      await this.withMutedConfigUpdates(record.session.id, async () => {
        await agent.setConfig(
          acpSessionId,
          'model',
          wanted ?? `${nextModel.providerID}/${nextModel.modelID}`,
        );
        this.clearContextWindowAndNotify(record);
        await this.applyVariant(record, agent, acpSessionId, nextVariant, previousVariant);
      });
      this.log(`[bridge] model -> ${nextModel.providerID}/${nextModel.modelID}`);
    }
    const afterSwitch = record.session.model;
    const switchChanged =
      afterSwitch?.providerID !== nextModel.providerID ||
      afterSwitch?.id !== nextModel.modelID ||
      normalizeVariant(afterSwitch?.variant) !== nextVariant;
    this.setSessionModel(record, nextModel);
    record.pendingModel = undefined;
    record.pendingVariant = undefined;
    if (switchChanged) this.emitModelSelected(record, nextModel, afterSwitch ?? previousSessionModel);
  }

  private async gateAndPrepareTurn(
    record: SessionRecord,
    agent: AcpClient,
    acpSessionId: string,
    translator: AcpTranslator,
    hadPriorConversation: boolean,
    options?: { endTurnOnCancel?: boolean },
  ): Promise<boolean> {
    await this.waitForTurnEndFlush(record.session.id);
    while (true) {
      const pendingSwitch = this.pendingSwitchConfirms.get(record.session.id);
      if (!pendingSwitch) break;
      const resolution = await pendingSwitch.promise;
      if (resolution === 'cancel') {
        if (options?.endTurnOnCancel !== false) translator.endTurn(record, { interrupted: true });
        return false;
      }
      if (resolution === 'superseded') continue;
      break;
    }
    const baseline = record.turnBaseline;
    if (hadPriorConversation && !(await this.confirmModeModelSwitch(record, baseline))) {
      if (options?.endTurnOnCancel !== false) translator.endTurn(record, { interrupted: true });
      return false;
    }
    record.turnBaseline = undefined;
    record.lastAgentSwitchAt = undefined;
    await this.reconcileSessionConfig(record, agent, acpSessionId, {
      pendingOnly: true,
      emitSelected: true,
    });
    this.bindAgentSessionId(record, acpSessionId);
    return true;
  }

  private modeModelLabels(
    record: SessionRecord,
    transition: ModeModelTransition,
  ): {
    prevModeLabel: string;
    nextModeLabel: string;
    prevModelLabel: string;
    nextModelLabel: string;
  } {
    const agents = this.agentCatalog(record);
    const modeLabel = (id: string): string => {
      const match = agents.find((a) => String(a['id']) === id);
      return typeof match?.['name'] === 'string' && match['name'] ? match['name'] : id;
    };
    const { models } = this.modelCatalog(record);
    const modelLabel = (model: SessionMapModel): string => {
      const match = models.find(
        (m) =>
          String(m['providerID']) === model.providerID &&
          String(m['modelID'] ?? m['id']) === model.modelID,
      );
      const base =
        typeof match?.['name'] === 'string' && match['name'] ? match['name'] : model.modelID;
      const variant = normalizeVariant(model.variant);
      return variant ? `${base} (${variant})` : base;
    };
    return {
      prevModeLabel: modeLabel(transition.prevMode),
      nextModeLabel: modeLabel(transition.nextMode),
      prevModelLabel: modelLabel(transition.prevModel),
      nextModelLabel: modelLabel(transition.nextModel),
    };
  }

  private buildModeModelConfirmForm(
    record: SessionRecord,
    transition: ModeModelTransition,
    optionsBuilder: (labels: {
      prevModeLabel: string;
      nextModeLabel: string;
      prevModelLabel: string;
      nextModelLabel: string;
    }) => FormFieldOption[],
  ): { form: FormInfo; transitionTag: string } {
    const labels = this.modeModelLabels(record, transition);
    const form: FormInfo = {
      id: this.state.newId('frm'),
      sessionID: record.session.id,
      title: 'Confirm model change',
      // ★ Without this the web UI receives `form.created` and never mounts a dock, so the turn waits
      // on an answer nobody can give. See FORM_KIND_ELICITATION.
      metadata: { kind: FORM_KIND_ELICITATION },
      fields: [
        {
          key: 'decision',
          type: 'string',
          title: 'Confirm model change',
          description: `Switching mode ${labels.prevModeLabel} → ${labels.nextModeLabel} also changed the model from ${labels.prevModelLabel} to ${labels.nextModelLabel}.`,
          // Omit `default`: OpenCode's FormPrompt still focuses row 0 when `default` is
          // undefined, while setting `default` pins a static `✓` on row 0 even if mouse
          // hover or arrow keys move active focus to row 1.
          required: true,
          custom: false,
          options: optionsBuilder(labels),
        },
      ],
    };
    const transitionTag = `${transition.prevMode}/${transition.prevModel.modelID} -> ${transition.nextMode}/${transition.nextModel.modelID}`;
    return { form, transitionTag };
  }

  private logModeModelConfirmResolution(prefix: string, formId: string, outcome: ElicitationResponse): void {
    const decision = outcome.content?.['decision'];
    this.log(
      decision !== undefined
        ? `[bridge] ${prefix} -> form ${formId} resolved (action=${outcome.action}, decision=${String(decision)})`
        : `[bridge] ${prefix} -> form ${formId} resolved (action=${outcome.action})`,
    );
  }

  private revertToKeptModel(
    record: SessionRecord,
    prevModel: SessionMapModel,
    nextModel: SessionMapModel,
  ): void {
    this.updateTurnBaseline(record, prevModel);
    this.setSessionModel(record, prevModel);
    const reported = this.reportedModelFor(record);
    const prevVariant = normalizeVariant(prevModel.variant);
    if (
      reported &&
      reported.providerID === prevModel.providerID &&
      reported.modelID === prevModel.modelID
    ) {
      record.pendingModel = undefined;
      // An omitted variant is "no opinion", not "reset to default".
      record.pendingVariant = this.isSessionBusy(record) ? prevVariant : undefined;
    } else {
      record.pendingModel = { providerID: prevModel.providerID, modelID: prevModel.modelID };
      record.pendingVariant = prevVariant;
    }
    // Reconcile TUI/Web pendingSelectionCommits (which expect <NewModel>) before snapping back to <PrevModel>.
    const prevRef = this.modelEventPayload(record, prevModel);
    const nextRef = this.modelEventPayload(record, nextModel);
    this.emitModelSelected(record, nextModel, prevRef);
    this.emitModelSelected(record, prevModel, nextRef);
  }

  private supersedeSwitchConfirm(sessionId: string): void {
    const existing = this.pendingSwitchConfirms.get(sessionId);
    if (!existing) return;
    existing.superseded = true;
    this.pendingSwitchConfirms.delete(sessionId);
    this.settleForm(existing.formId, { status: 'cancelled' });
    this.log(`[bridge] switch-time confirm -> superseded form ${existing.formId}`);
  }

  private startSwitchConfirm(
    record: SessionRecord,
    agent: AcpClient,
    acpSessionId: string,
    transition: ModeModelTransition,
  ): void {
    const { form, transitionTag } = this.buildModeModelConfirmForm(record, transition, (labels) => [
      {
        value: 'keep',
        label: `Keep ${labels.prevModelLabel}`,
        description: `Keep ${labels.prevModelLabel} in ${labels.nextModeLabel} mode`,
      },
      {
        value: 'switch',
        label: `Switch to ${labels.nextModelLabel}`,
        description: `Switch to ${labels.nextModelLabel} in ${labels.nextModeLabel} mode`,
      },
    ]);

    const entry = {
      formId: form.id,
      nextModel: transition.nextModel,
      superseded: false,
      promise: Promise.resolve<'keep' | 'switch' | 'cancel' | 'superseded'>('cancel'),
    };
    const outcomePromise = this.enqueueFormPrompt(
      form,
      `[bridge] switch-time confirm mode+model -> form ${form.id} (${transitionTag})`,
    );
    entry.promise = outcomePromise.then(
      async (outcome): Promise<'keep' | 'switch' | 'cancel' | 'superseded'> => {
        if (entry.superseded) return 'superseded';
        if (this.pendingSwitchConfirms.get(record.session.id) === entry) {
          this.pendingSwitchConfirms.delete(record.session.id);
        }
        record.lastAgentSwitchAt = undefined;
        this.logModeModelConfirmResolution('switch-time confirm', form.id, outcome);
        const decision = outcome.content?.['decision'];
        if (outcome.action === 'accept' && decision === 'switch') {
          if (this.isSessionBusy(record)) {
            this.updateTurnBaseline(record, transition.nextModel);
            this.applyBusyModelSwitch(record, transition.nextModel);
            return 'switch';
          }
          try {
            await this.applyIdleModelSwitch(record, agent, acpSessionId, transition.nextModel);
            this.updateTurnBaseline(record, transition.nextModel);
            await this.flushPendingConfigOnTurnEnd(record, agent);
            return 'switch';
          } catch (err) {
            const text = err instanceof Error ? err.message : String(err);
            this.log(`[bridge] switch-time confirm /model failed: ${text}`);
            this.appendNotice(
              record,
              `Could not switch to ${transition.nextModel.providerID}/${transition.nextModel.modelID}: ${text}`,
            );
            this.revertToKeptModel(record, transition.prevModel, transition.nextModel);
            await this.flushPendingConfigOnTurnEnd(record, agent);
            return 'keep';
          }
        }

        // Keep <PrevModel> or Cancel (Esc / DELETE /form / /interrupt): always keep <PrevModel>,
        // while returning 'cancel' on Esc/interrupt so a waiting POST /prompt does not fire silently.
        this.revertToKeptModel(record, transition.prevModel, transition.nextModel);
        await this.flushPendingConfigOnTurnEnd(record, agent);
        return outcome.action === 'accept' && decision === 'keep' ? 'keep' : 'cancel';
      },
    );
    this.pendingSwitchConfirms.set(record.session.id, entry);
  }

  /**
   * Pause before `agent.prompt()` with a single-step Continue/Abort `FormPrompt` when an
   * existing session changes both mode and model (not variant-only) prior to submitting.
   */
  private async confirmModeModelSwitch(
    record: SessionRecord,
    baseline: SessionRecord['turnBaseline'],
  ): Promise<boolean> {
    if (!this.needsModeModelConfirm(record, baseline)) return true;
    const prevMode = baseline!.mode!;
    const nextMode = this.effectiveModeFor(record)!;
    const prevModel = baseline!.model!;
    const nextModel = record.model!;

    const { form, transitionTag } = this.buildModeModelConfirmForm(
      record,
      { prevMode, nextMode, prevModel, nextModel },
      (labels) => [
        {
          value: 'continue',
          label: `Continue with ${labels.nextModelLabel}`,
          description: `Send this message using ${labels.nextModelLabel}`,
        },
        {
          value: 'abort',
          label: 'Abort',
          description: 'Cancel without sending so you can switch models (/models)',
        },
      ],
    );

    const outcome = await this.enqueueFormPrompt(
      form,
      `[bridge] confirm mode+model switch -> form ${form.id} (${transitionTag})`,
    );
    this.logModeModelConfirmResolution('confirm mode+model switch', form.id, outcome);
    const decision = outcome.content?.['decision'];
    return outcome.action === 'accept' && decision === 'continue';
  }

  private flushTranslatorText(sessionId: string): void {
    const record = this.state.get(sessionId);
    if (record) this.translators.get(sessionId)?.flushOpenTextParts(record);
  }

  private enqueueFormPrompt(form: FormInfo, logLine: string): Promise<ElicitationResponse> {
    return new Promise<ElicitationResponse>((resolve) => {
      this.pendingForms.set(form.id, { form, resolve });
      this.log(logLine);
      this.hub.emit({
        type: EVENT.formCreated,
        data: { form },
        location: this.location,
      });
    });
  }

  /**
   * Answer an `elicitation/create` from the agent by asking the user through the
   * TUI's own form surface.
   *
   * The mapping is one-way and lossless in the direction that matters: the agent
   * declares a flat JSON Schema, we publish it as a `Form.Info`, the TUI renders
   * it, and the answer it hands back becomes `content` on an `accept`. A schema
   * we cannot render completely is refused with a JSON-RPC error rather than
   * shown partially — a partial form would collect an answer that silently does
   * not match the agent's schema, and the agent cannot tell that from a good one.
   */
  private awaitElicitation(sessionId: string, request: ElicitationRequest): Promise<ElicitationResponse> {
    const formId = this.state.newId('frm');
    // Throws (-> -32602 to the agent) when the schema cannot be rendered.
    const form = formFromElicitation(sessionId, formId, request);
    const declared = Object.keys(request.requestedSchema?.properties ?? {}).length;
    if (form.fields.length < declared) {
      this.log(
        `[bridge] form ${form.id}: dropped ${declared - form.fields.length} redundant free-form "other" field(s)`,
      );
    }
    this.flushTranslatorText(sessionId);
    return this.enqueueFormPrompt(
      form,
      `[bridge] elicitation -> form ${form.id} (${form.fields.length} field(s): ${request.message ?? ''})`,
    );
  }

  /**
   * Settle a pending form from the TUI. Returns false when the id is unknown —
   * a double reply, or one for a form the agent already gave up on.
   */
  private settleForm(
    formId: string,
    outcome: { status: 'answered'; answer: FormAnswer } | { status: 'cancelled' },
  ): boolean {
    const pending = this.pendingForms.get(formId);
    if (!pending) return false;
    this.pendingForms.delete(formId);
    pending.resolve(
      outcome.status === 'answered'
        ? { action: 'accept', content: outcome.answer }
        : { action: 'cancel' },
    );
    this.hub.emit({
      type: outcome.status === 'answered' ? EVENT.formReplied : EVENT.formCancelled,
      data:
        outcome.status === 'answered'
          ? { id: formId, sessionID: pending.form.sessionID, answer: outcome.answer }
          : { id: formId, sessionID: pending.form.sessionID },
      location: this.location,
    });
    this.log(`[bridge] form ${formId} ${outcome.status}`);
    this.maybeResumeOutOfTurnSettle(pending.form.sessionID);
    return true;
  }

  /**
   * Answer every permission request this session's agent is blocked on with the
   * `cancelled` outcome.
   *
   * ACP: "The Client **MUST** respond to all pending `session/request_permission`
   * requests with the `cancelled` outcome" — once the turn is aborted, no answer
   * is coming, and the agent has no timeout of its own.
   */
  private cancelPendingPermissions(sessionId: string): number {
    let cancelled = 0;
    for (const [requestId, pending] of [...this.pendingPermissions]) {
      if (pending.sessionId !== sessionId) continue;
      this.pendingPermissions.delete(requestId);
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      this.hub.emit({
        type: EVENT.permissionReplied,
        data: { sessionID: sessionId, requestID: requestId },
        location: this.location,
      });
      cancelled += 1;
    }
    return cancelled;
  }

  /** Dismiss every form this session is showing; the elicitation gets `cancel`. */
  private cancelPendingForms(sessionId: string): number {
    let cancelled = 0;
    for (const pending of [...this.pendingForms.values()]) {
      if (pending.form.sessionID !== sessionId) continue;
      if (this.settleForm(pending.form.id, { status: 'cancelled' })) cancelled += 1;
    }
    return cancelled;
  }

  private awaitPermission(sessionId: string, request: RequestPermissionRequest): Promise<RequestPermissionResponse> {
    const requestId = this.state.newId('perm');
    const record = this.state.get(sessionId);
    const translator = this.translators.get(sessionId);
    const activeTool = record ? translator?.activeToolContext(record, request.toolCall?.toolCallId) : undefined;
    const info = buildPermissionRequestInfo({
      requestId,
      sessionId,
      request,
      activeTool,
      directory: record?.directory ?? this.options.directory,
    });
    const opts = (request.options ?? []).map((o) => `${o.kind ?? '?'}:${o.optionId ?? '?'}`).join(', ');
    this.log(`[bridge] permission ${requestId}: action=${info.action} options=[${opts}]`);

    this.flushTranslatorText(sessionId);
    return new Promise<RequestPermissionResponse>((resolve) => {
      this.pendingPermissions.set(requestId, { sessionId, requestId, request, info, resolve });
      this.hub.emit({
        type: EVENT.permissionAsked,
        data: info,
        location: this.location,
      });
    });
  }

  /**
   * Answer a pending permission request.
   *
   * Returns false when the request is unknown — already answered, expired by the agent, or
   * settled by an interrupt. The route turns that into `404` rather than `204`: the official
   * TUI's data suite has a case for a permission that expired before its reply, and a silent
   * success there leaves the client believing it answered something. The form route already
   * answers `404` for the same situation; the two must agree.
   */
  private replyPermission(sessionId: string, requestId: string, body: unknown): boolean {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      this.log(`[bridge] permission reply for unknown request ${requestId} — answering 404`);
      return false;
    }
    this.pendingPermissions.delete(requestId);
    const raw = (body ?? {}) as {
      optionId?: string;
      decision?: string;
      reply?: string;
      response?: string;
      outcome?: string;
    };
    // OpenCode v2.4+ sends {decision: "once" | "always" | "reject", message?}; older shapes accepted too.
    // ACP RequestPermissionResponse has no rejection-message field, so `message` is not forwarded.
    const explicitOptionId = typeof raw.optionId === 'string' && raw.optionId.length > 0 ? raw.optionId : undefined;
    const requested = explicitOptionId ? undefined : (raw.decision ?? raw.reply ?? raw.response ?? raw.outcome);
    let resolution: RequestPermissionResponse;
    if (explicitOptionId) {
      resolution = { outcome: { outcome: 'selected', optionId: explicitOptionId } };
    } else if (typeof requested === 'string' && requested.trim().length > 0) {
      const mapped = mapPermissionResponse(requested, pending.request);
      if (!mapped) {
        this.log(`[bridge] unrecognized permission reply "${requested}" for ${requestId} — cancelling`);
      }
      resolution = mapped ?? { outcome: { outcome: 'cancelled' } };
    } else {
      this.log(`[bridge] permission reply for ${requestId} missing optionId/decision — cancelling`);
      resolution = { outcome: { outcome: 'cancelled' } };
    }
    pending.resolve(resolution);
    this.hub.emit({
      type: EVENT.permissionReplied,
      data: { sessionID: sessionId, requestID: requestId },
      location: this.location,
    });
    this.maybeResumeOutOfTurnSettle(sessionId);
    return true;
  }
}

// ------------------------------------------------------------------ helpers

/** A prompt the client handed over with `delivery: "queue"` (or that arrived mid-turn). */
interface InboxEntry {
  sessionID: string;
  inboxID: string;
  text: string;
  delivery: 'steer' | 'queue';
  /** Attachments retained until delivery; ACP supports images and resource links, not text-only files. */
  files?: PromptBody['files'];
  /** Stable creation time for SessionInbox.User.time.{created}/timeCreated. */
  createdAt?: number;
}

/** Server-side state for one `!` shell run; `child` never leaves the bridge. */
/**
 * How much of a `!command`'s output the bridge keeps.
 *
 * The official server stores it in a file and caps a read at 1 MiB
 * (`packages/core/src/session/shell.ts`); this one holds it in a string, so the same ceiling has to
 * be applied at write time. Past it the row carries `truncated: true`, so the client shows a cut
 * output rather than believing the command ended silently.
 */
const SHELL_OUTPUT_LIMIT = 1024 * 1024;

interface ShellRun extends ShellRecord {
  child: ChildProcess;
  /** Past `SHELL_OUTPUT_LIMIT` the text is cut here, and the client is told so. */
  truncated?: boolean;
  /** Required here, optional on the wire shape: internally we always hold the text. */
  output: string;
  /** The session this command belongs to, and the directory it ran in. */
  sessionID?: string;
  directory?: string;
  /**
   * Set when the requester answers *before* announcing the end. The client's transport
   * notes that the live `shell.ended` "usually lands within the same tick" as the
   * response and holds the turn so the output commit renders inside it — so the ended
   * event is emitted after the response, not before it.
   */
  deferEnded?: boolean;
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The id an optimistic client already chose for this session, if any.
 */
function sessionIdFrom(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const id = (body as { id?: unknown }).id;
  return typeof id === 'string' && id.length > 0 ? id : undefined;
}

/**
 * Map a disk transcript entry onto the client's `SessionMessageInfo`.
 *
 * `user` carries its text at the top level; `assistant` carries a content array
 * and a model reference. The model comes from the session, so history rendered
 * before the catalogue arrives falls back to a placeholder rather than crashing
 * the client's model lookup.
 */
/**
 * The ACP stop reason → the execution outcome the client's store switches on.
 *
 * `record.interruptRequested` wins over the stop reason: we cancelled the turn, so
 * it is interrupted whether or not the agent says so. The fake agent in the e2e
 * suite is deliberately unhelpful here (it answers `end_turn` after a cancelled
 * permission), which is exactly the case this guards.
 */
function turnOutcome(
  result: { stopReason?: string } | undefined,
  record: { interruptRequested?: boolean },
): { error?: string; interrupted?: boolean } {
  if (result?.stopReason === 'error') return { error: 'agent stop reason: error' };
  if (record.interruptRequested || result?.stopReason === 'cancelled') return { interrupted: true };
  return {};
}

export function toSessionMessage(
  entry: HistoryEntry,
  record: SessionRecord,
  backendName = PLACEHOLDER_BACKEND,
  // The model to name when neither the replayed entry nor the session carries one. Resolved from
  // the real catalog by the caller: the placeholder would render as `acp/unknown` on the card,
  // because the client looks the message's model up in the catalog and prints
  // `${providerID}/${id}` when it is absent. Replayed history is exactly where this happens —
  // an ACP replay usually carries no per-message model, and the session's own model is not set
  // yet at replay time.
  defaultModel?: { providerID: string; modelID: string },
): Record<string, unknown> {
  if (entry.role === 'user') {
    const { files, promotedPaths } = resolveUserAttachments({ text: entry.text });
    const text = stripPromotedAttachmentLines(entry.text, promotedPaths);
    return {
      id: specMessageId(entry.id),
      type: 'user',
      text,
      ...(files.length > 0 ? { files } : {}),
      time: { created: entry.created },
    };
  }
  const chosen = entry.model ?? record.model ?? defaultModel;
  const model = chosen
    ? { id: chosen.modelID, providerID: chosen.providerID }
    : { id: 'unknown', providerID: PLACEHOLDER_BACKEND };
  const content: Array<Record<string, unknown>> = [];
  const toolPart = (tool: {
    callId: string;
    name: string;
    input: unknown;
    metadata?: Record<string, unknown>;
    completed: boolean;
    failed?: boolean;
    error?: string;
    output?: string;
    created: number;
  }) => {
    const input =
      tool.input && typeof tool.input === 'object' && !Array.isArray(tool.input)
        ? (tool.input as Record<string, unknown>)
        : {};
    const metadata = tool.metadata ?? {};
    let state: Record<string, unknown>;
    if (tool.failed) {
      const message = tool.error ?? tool.output ?? 'tool failed';
      state = {
        status: 'error',
        input,
        error: { type: 'tool', message },
        ...(tool.output === undefined || tool.output === message
          ? {}
          : { content: [{ type: 'text', text: tool.output }] }),
        metadata,
      };
    } else if (tool.completed) {
      state = {
        status: 'completed',
        input,
        content: [{ type: 'text', text: tool.output ?? '' }],
        metadata,
      };
    } else {
      state = { status: 'running', input, metadata };
    }
    return {
      // `state` is a discriminated union: a finished call carries its output as
      // content, one still running carries none.
      type: 'tool',
      id: tool.callId,
      name: tool.name,
      ...(tool.metadata === undefined ? {} : { metadata: tool.metadata }),
      executed: true,
      state,
      time: {
        created: tool.created,
        ran: tool.created,
        ...(tool.completed || tool.failed ? { completed: tool.created } : {}),
      },
    };
  };
  const placed = new Set<string>();
  if (entry.parts && entry.parts.length > 0) {
    // The ordered view: text, tool, text, tool stays that way.
    for (const part of entry.parts) {
      if (part.kind === 'text') {
        content.push({ type: 'text', text: part.text });
        continue;
      }
      if (part.kind === 'reasoning') {
        content.push({
          type: 'reasoning',
          text: part.text,
          time: { created: entry.created, completed: entry.created },
        });
        continue;
      }
      content.push(toolPart(part));
      placed.add(part.callId);
    }
  } else if (entry.text) {
    content.push({ type: 'text', text: entry.text });
  }
  // Anything the ordered view did not carry - older formats only record tools as
  // their own events - still has to appear.
  for (const tool of entry.tools ?? []) {
    if (placed.has(tool.callId)) continue;
    content.push(toolPart(tool));
  }
  return {
    id: specMessageId(entry.id),
    type: 'assistant',
    agent: backendName,
    model,
    content,
    finish: 'stop',
    time: { created: entry.created, completed: entry.created },
  };
}

/**
 * The fallback title taken from the first user message.
 *
 * ★ ACP has no client-side title method, and agents without a title surface (the
 * backend's plain ACP profile sends no `session_info_update` and no titles in
 * `session/list`) leave every session on the client's "New session" forever. The
 * user's own words are the only deterministic, local source of a name — so the
 * first prompt becomes the title, and an agent-provided title replaces it later.
 *
 * One line, whitespace collapsed, at most `max` code points, `…` when cut. Empty
 * (an attachment-only prompt) yields nothing: a title made of nothing is worse
 * than the default.
 */
export function derivedTitle(text: string, max = 48): string | undefined {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return undefined;
  const points = Array.from(flat);
  return points.length <= max ? flat : `${points.slice(0, max).join('').trimEnd()}…`;
}

/** Markers this bridge puts in front of a session title. */
const TITLE_MARKERS = ['[no history] ', '[no transcript] ', '[new conversation] ', '[not resumed] '] as const;

/**
 * A session title that carries one of our markers, without stacking them.
 *
 * The title is the only surface we have for "what this restored tab actually
 * is" (the client persists it into its tab layout, which is the point — and also
 * why a wrong one is expensive: `[not resumed]` outlived the bug that wrote it).
 * So each marker must be idempotent: a record re-created from a map that already
 * carries a marker must not grow `[new conversation] [new conversation] …`, and
 * the legacy `[not resumed]` prefix must be dropped rather than nested.
 */
/** Remove any stacked display markers from a title (`[no history] x` → `x`). */
export function stripTitleMarkers(current: string | undefined): string {
  let base = (current ?? '').trim();
  let stripped = true;
  while (stripped) {
    stripped = false;
    for (const known of TITLE_MARKERS) {
      if (base.startsWith(known)) {
        base = base.slice(known.length).trim();
        stripped = true;
      }
    }
  }
  return base;
}

export function markTitle(current: string | undefined, fallback: string, marker: string): string {
  const base = stripTitleMarkers(current ?? fallback);
  return `${marker} ${base || fallback}`;
}

/**
 * The agent's own words for a failed load/resume.
 *
 * `message` is usually just "Internal error"; dsh puts the sentence that explains the failure
 * in `error.data.details`, and a log or notice that shows only the former cannot tell a lock
 * from a corrupt store.
 */
export function loadFailureText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  const details = err instanceof AcpError ? err.details : undefined;
  return details && details !== text ? `${text} (${details})` : text;
}

/**
 * The transcript line a failed restore leaves behind.
 *
 * With no rescue, the record stays unbound and the first prompt is what creates a session —
 * so the notice has to say BOTH what the agent did and what typing does. The class is decided
 * from the agent's own words, and the two interpretations are the ones measured on a real
 * agent: `unknown session <id>` when the id was never the agent's, and `Internal error` while
 * another process holds the session (backends are one-writer-per-session).
 *
 * Deliberately ONE line and no `◈`: the client draws the `◈ Notice` row itself from the
 * description (see `appendNotice`), so adding the glyph here would render it twice.
 */
export function restoreFailureNotice(reason: string, wanted: string): string {
  const text = reason.toLowerCase();
  if (
    text.includes('unknown session') ||
    text.includes('session not found') ||
    text.includes('no such session')
  ) {
    return `Cannot restore: this agent has no session '${wanted}'. Sending a message starts a new conversation here.`;
  }
  if (
    text.includes('internal error') ||
    text.includes('already') ||
    text.includes('busy') ||
    text.includes('lock') ||
    text.includes('another')
  ) {
    return (
      `Cannot restore: the session is held by another process (the agent said: ${reason}). ` +
      `Try again later — sending a message starts a new conversation here.`
    );
  }
  return (
    `Cannot restore: the agent refused to load this session (it said: ${reason}). ` +
    `Sending a message starts a new conversation here.`
  );
}

function titleFrom(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as { title?: unknown };
  return typeof b.title === 'string' ? b.title : undefined;
}

/**
 * Map an ACP form elicitation onto the form the opencode TUI renders.
 *
 * Throws `AcpError(-32602)` for anything we cannot render **completely**: a
 * partially rendered form would collect an answer that does not match the
 * agent's schema, and the agent has no way to tell that from a correct one.
 * An explicit refusal lets it fall back or fail the operation, which is what the
 * spec requires agents to handle.
 *
 * The supported subset is form mode's own restriction (`packages/schema`'s
 * `Form.Field` union): string (optionally an enum), number, integer, boolean, and
 * a string array with an enum — which is the TUI's `multiselect`.
 */
export function formFromElicitation(sessionId: string, formId: string, request: ElicitationRequest): FormInfo {
  const schema = request.requestedSchema;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw new AcpError('elicitation/create without a requestedSchema object', -32602);
  }
  const properties = schema.properties;
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    throw new AcpError('elicitation/create requestedSchema has no properties object', -32602);
  }
  const required = new Set(
    Array.isArray(schema.required) ? schema.required.filter((key) => typeof key === 'string') : [],
  );

  const fields: FormField[] = [];
  for (const [key, raw] of Object.entries(properties)) {
    const field = formFieldFromProperty(key, raw as ElicitationProperty, required.has(key));
    if (!field) {
      const type = (raw as { type?: unknown } | null)?.type;
      throw new AcpError(
        `unsupported elicitation field "${key}" (type=${type === undefined ? 'undefined' : String(type)})`,
        -32602,
      );
    }
    fields.push(field);
  }
  const rendered = dropRedundantFreeFormCustom(fields);
  if (rendered.length === 0) {
    throw new AcpError('elicitation/create requestedSchema declares no fields', -32602);
  }

  const message = typeof request.message === 'string' ? request.message.trim() : '';
  return {
    id: formId,
    sessionID: sessionId,
    // `Form.Info.title` is required and non-empty; the agent's message is the
    // only human-readable thing we have, so it becomes the form's heading.
    title: message || 'Input requested',
    fields: rendered,
    // ★ The web UI will not show this form without `kind`: its request tree drops every form
    // whose `metadata.kind` is not one of the three it knows
    // (`packages/app/src/session/requests/session-request-tree.ts:73-86`), so no dock opens and
    // the agent stays blocked while the page shows only the tool row. Measured: the bridge logged
    // `[bridge] elicitation -> form frm_…` and the browser showed nothing, because the emitted
    // form carried only `toolCallId`. The full mechanism is recorded on `FORM_KIND_ELICITATION`.
    metadata: { kind: FORM_KIND_ELICITATION, ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}) },
  };
}

/**
 * opencode's `question` tool always marks its field `custom: true`, which makes
 * its form service synthesize a second field (`q0_custom`, title "… (other)",
 * description "Type your own answer") even when the question is free-form
 * (`options: []`). The base field is already a text input, so the synthetic one
 * is redundant; the tool only reads `q0` anyway. Agents that need a real "other"
 * option have a base field with `options`, and that one is kept.
 */
function dropRedundantFreeFormCustom(fields: FormField[]): FormField[] {
  const byKey = new Map(fields.map((field) => [field.key, field]));
  return fields.filter((field) => {
    if (!field.key.endsWith('_custom')) return true;
    const base = byKey.get(field.key.slice(0, -'_custom'.length));
    if (!base) return true;
    if (base.type !== 'string' || (base.options?.length ?? 0) > 0) return true;
    if (field.type !== 'string' || field.description !== 'Type your own answer') return true;
    // Never drop a REQUIRED field: omitting it would make the `content` we return
    // non-conforming to the agent's schema. Only the synthetic optional field.
    if (field.required === true) return true;
    return false;
  });
}

/** One JSON Schema property, or undefined when the type is outside the subset. */
function formFieldFromProperty(
  key: string,
  property: ElicitationProperty,
  required: boolean,
): FormField | undefined {
  if (!property || typeof property !== 'object') return undefined;
  const base = {
    key,
    required,
    ...(typeof property.title === 'string' ? { title: property.title } : {}),
    ...(typeof property.description === 'string' ? { description: property.description } : {}),
  };
  // A choice list, in every shape an agent has been seen to send.
  //
  // ★ The VALUE is always what the agent will accept back, the LABEL is what the user reads. For a
  // bare string they are the same (ACP's `enum` carries no display name, and inventing a prettier
  // one would misrepresent what the agent accepts). Agents also send `{const, title, description}`
  // (JSON Schema's labelled choice) and `{label, description}` objects — the second is what an
  // agent whose tool arguments use that shape emits, and dropping it turned a six-option question
  // into a single free-text box ("Type your answer") on screen while the tool card showed every
  // option.
  const optionsOf = (values: unknown): FormFieldOption[] | undefined => {
    if (!Array.isArray(values) || values.length === 0) return undefined;
    const options: FormFieldOption[] = [];
    for (const entry of values) {
      if (typeof entry === 'string') {
        options.push({ value: entry, label: entry });
        continue;
      }
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const record = entry as Record<string, unknown>;
      const labelOf = (): string | undefined => {
        for (const key of ['label', 'title', 'const', 'value']) {
          const candidate = record[key];
          if (typeof candidate === 'string' && candidate.length > 0) return candidate;
        }
        return undefined;
      };
      const label = labelOf();
      if (label === undefined) continue;
      // ★ The ANSWER is `value`/`const` when the agent named one; the label is only what is shown.
      // Using the label as the value sent `Google` back where the agent expected `google` — the
      // first version of this did exactly that and the test caught it.
      const valueOf = (): string => {
        for (const key of ['value', 'const']) {
          const candidate = record[key];
          if (typeof candidate === 'string' && candidate.length > 0) return candidate;
        }
        return label;
      };
      const value = valueOf();
      options.push({
        value,
        label,
        ...(typeof record['description'] === 'string' ? { description: record['description'] } : {}),
      });
    }
    return options.length > 0 ? options : undefined;
  };
  /** The choice list a property declares, whichever spelling it used. */
  const choicesOf = (property: ElicitationProperty): FormFieldOption[] | undefined =>
    optionsOf(property.enum) ?? optionsOf(property.oneOf) ?? optionsOf(property.anyOf);

  switch (property.type) {
    case 'string': {
      const options = choicesOf(property);
      return {
        ...base,
        type: 'string',
        ...(options ? { options } : {}),
        ...(typeof property.format === 'string' ? { format: property.format } : {}),
        ...(typeof property.minLength === 'number' ? { minLength: property.minLength } : {}),
        ...(typeof property.maxLength === 'number' ? { maxLength: property.maxLength } : {}),
        ...(typeof property.pattern === 'string' ? { pattern: property.pattern } : {}),
        ...(typeof property.default === 'string' ? { default: property.default } : {}),
      };
    }
    case 'number':
    case 'integer':
      return {
        ...base,
        type: property.type,
        ...(typeof property.minimum === 'number' ? { minimum: property.minimum } : {}),
        ...(typeof property.maximum === 'number' ? { maximum: property.maximum } : {}),
        ...(typeof property.default === 'number' ? { default: property.default } : {}),
      };
    case 'boolean':
      return {
        ...base,
        type: 'boolean',
        ...(typeof property.default === 'boolean' ? { default: property.default } : {}),
      };
    case 'array': {
      const items = property.items;
      if (!items || items.type !== 'string') return undefined;
      const options = choicesOf(items);
      if (!options) return undefined;
      return {
        ...base,
        type: 'multiselect',
        options,
        ...(typeof property.minItems === 'number' ? { minItems: property.minItems } : {}),
        ...(typeof property.maxItems === 'number' ? { maxItems: property.maxItems } : {}),
        ...(Array.isArray(property.default)
          ? { default: property.default.filter((value): value is string => typeof value === 'string') }
          : {}),
      };
    }
    default:
      return undefined;
  }
}

/** Resolve after `ms`. Unref'd, so a pending timer never holds the process open. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * The model a config-option list currently selects, in the shape the TUI reads
 * (`{providerID, modelID}`, matched against `ModelInfo.providerID`/`.id`).
 *
 * Returns undefined unless both halves are present: a session model the client
 * cannot match makes it show "model (unavailable)".
 */
/** Parse an ISO 8601 timestamp from ACP (`SessionInfo.updatedAt`) into epoch ms. */
function parseAcpTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'string' || value.trim().length === 0) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/**
 * Derive session `{ created, updated }` timestamps from ACP `updatedAt` and/or `SessionMap`.
 * Returns `undefined` when neither source holds a valid timestamp so new sessions default to `now`.
 */
function resolveSessionTime(
  acpUpdatedAt: unknown,
  remembered?: { createdAt?: number; updatedAt: number },
): { created?: number; updated?: number } | undefined {
  const fromAcp = parseAcpTimestamp(acpUpdatedAt);
  const fromMapUpdated = remembered && remembered.updatedAt > 0 ? remembered.updatedAt : undefined;
  const fromMapCreated =
    remembered?.createdAt !== undefined && remembered.createdAt > 0 ? remembered.createdAt : undefined;
  const updated = fromAcp ?? fromMapUpdated ?? fromMapCreated;
  if (updated === undefined) return undefined;
  const created = fromMapCreated !== undefined && fromMapCreated <= updated ? fromMapCreated : updated;
  return { created, updated };
}

/**
 * Apply `GET /api/session`'s query to the sessions we hold.
 *
 * Mirrors `SessionStore.list` (opencode v2.2.6, `packages/core/src/session/store.ts`):
 *   - `search` matches the TITLE (a `LIKE %…%`) — not the id, so a client searching an id
 *     correctly finds nothing;
 *   - `parentID=null` keeps root sessions only, a value keeps that parent's children;
 *   - `archived=false` drops archived ones, `true` keeps only those;
 *   - `order` sorts by `time.updated` (the field the client itself sorts on), `desc` by
 *     default;
 *   - `limit` caps the result AFTER ordering, and `cursor` is not implemented — the route
 *     never paged before, and a cursor the client cannot advance would be worse than none.
 *
 * `project`, `subpath` and `directory` are about a multi-project store this bridge does not
 * have (one directory per run), so they are accepted and ignored — the same shape as the
 * `location[directory]` handling above.
 */
export function sessionListQuery<T extends { id: string; title?: string; parentID?: string; time: { updated: number; archived?: number } }>(
  sessions: readonly T[],
  query: URLSearchParams,
): T[] {
  const search = query.get('search');
  const parentID = query.get('parentID');
  const archived = query.get('archived');
  const order = query.get('order') === 'asc' ? 'asc' : 'desc';
  const limit = Number(query.get('limit'));

  let rows = [...sessions];
  if (search) {
    const needle = search.toLowerCase();
    rows = rows.filter((session) => (session.title ?? '').toLowerCase().includes(needle));
  }
  if (parentID !== null) {
    rows =
      parentID === 'null' || parentID === ''
        ? rows.filter((session) => session.parentID === undefined)
        : rows.filter((session) => session.parentID === parentID);
  }
  if (archived !== null) {
    const wantArchived = archived === 'true';
    rows = rows.filter((session) => (session.time.archived !== undefined) === wantArchived);
  }
  rows.sort((a, b) =>
    order === 'asc' ? a.time.updated - b.time.updated : b.time.updated - a.time.updated || 0,
  );
  if (Number.isFinite(limit) && limit > 0) rows = rows.slice(0, limit);
  return rows;
}

function variantFromConfigOptions(options: readonly SessionConfigOption[]): string | undefined {
  for (const option of options) {
    if (!isEffortOption(option)) continue;
    return normalizeVariant(option.currentValue);
  }
  return undefined;
}

function parseRequestedModel(
  body: unknown,
): { providerID: string; modelID: string; variant?: string } | undefined {
  const model = (body as { model?: unknown } | undefined)?.model;
  if (!model || typeof model !== 'object' || Array.isArray(model)) return undefined;
  const raw = model as { providerID?: unknown; id?: unknown; modelID?: unknown; variant?: unknown };
  const providerID = typeof raw.providerID === 'string' && raw.providerID.length > 0 ? raw.providerID : undefined;
  const rawId =
    typeof raw.modelID === 'string' && raw.modelID.length > 0
      ? raw.modelID
      : typeof raw.id === 'string' && raw.id.length > 0
        ? raw.id
        : undefined;
  const modelID = rawId?.includes('/') ? rawId.slice(rawId.indexOf('/') + 1) : rawId;
  if (!providerID || !modelID) return undefined;
  const variant = normalizeVariant(raw.variant);
  return { providerID, modelID, ...(variant ? { variant } : {}) };
}

function isModeOption(option: SessionConfigOption): boolean {
  const optionId = option.id ?? option.configId;
  return option.category === 'mode' || optionId === 'mode';
}

/**
 * A mode value reduced to something a footer can show.
 *
 * ACP only says a select option's `value` is a string; most agents use a slug (`plan`, `auto`), but
 * `copilot --acp` uses documentation URLs. The client renders this as the current agent, so the URL
 * is shortened to its `#fragment` (or last path segment) while the ORIGINAL value stays available
 * for the switch, which is the one thing that must not change.
 */
function readableModeId(value: string): string {
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
  try {
    const url = new URL(value);
    const tail = (url.hash || url.pathname).replace(/^#/, '').split('/').filter(Boolean).pop();
    if (tail) return tail;
  } catch {
    // Not a parseable URL after all; fall through to the value itself.
  }
  return value;
}

function selectChoicesOf(option: SessionConfigOption): SessionConfigSelectOption[] {
  const choices: SessionConfigSelectOption[] = [];
  for (const entry of option.options ?? []) {
    const group = entry as SessionConfigSelectGroup;
    if (Array.isArray(group.options)) {
      for (const item of group.options) {
        if (typeof item.value === 'string' && item.value.length > 0) choices.push(item);
      }
    } else {
      const item = entry as SessionConfigSelectOption;
      if (typeof item.value === 'string' && item.value.length > 0) choices.push(item);
    }
  }
  return choices;
}

function modeFromConfigOptions(options: readonly SessionConfigOption[]): string | undefined {
  for (const option of options) {
    if (!isModeOption(option)) continue;
    if (typeof option.currentValue === 'string' && option.currentValue.length > 0) {
      return option.currentValue;
    }
  }
  return undefined;
}

function modelFromConfigOptions(
  options: readonly SessionConfigOption[],
): { providerID: string; modelID: string } | undefined {
  for (const option of options) {
    if (!isModelOption(option)) continue;
    const value = option.currentValue;
    if (typeof value !== 'string' || !value) continue;
    const parsed = parseModelValue(value);
    if (!parsed.modelID) continue;
    const matchedGroupId = modelChoicesOf(option).find((choice) => choice.value === value)?.groupId;
    return {
      providerID: matchedGroupId ?? parsed.providerID ?? PLACEHOLDER_BACKEND,
      modelID: parsed.modelID,
    };
  }
  return undefined;
}

/**
 * the backend's own title for a session, or undefined.
 *
 * the backend keeps it in its projection store; the sidebar in the opencode TUI renders
 * `session.title`, so reading it here is what makes an external launcher show
 * the backend web instead of the directory basename.
 */



/**
 * Attachments we cannot forward. Images travel as ACP `image` blocks, and any
 * other `file://` URI (file or directory from the TUI's `@` picker) travels as
 * an ACP `resource_link` block — baseline in ACP, requiring no `fs/*` client
 * callback. Only an inline non-image blob (`{data, mime}` with no `file://`
 * URI) has no route and must be refused with 400 rather than dropped silently.
 */
export function unsupportedAttachments(payload: PromptBody): string[] {
  return (payload.files ?? [])
    .filter((file) => !isForwardableAttachment(file))
    .map((file) => file.name ?? file.mime ?? 'attachment');
}

function parseImageDataUri(
  uri: string,
  inputMime = '',
  name = 'attachment',
): { data: string; mime: string } | undefined {
  if (!uri.startsWith('data:')) return undefined;
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(uri);
  if (!match) return undefined;
  const mime = inputMime || match[1] || guessImageMime(name);
  if (!/^image\//i.test(mime)) return undefined;
  const payload = match[3] ?? '';
  const data = match[2] ? payload : Buffer.from(decodeURIComponent(payload)).toString('base64');
  return data ? { data, mime } : undefined;
}

/** Does this attachment have a route to the agent? (see unsupportedAttachments) */
function isForwardableAttachment(file: { data?: string; uri?: string; mime?: string; name?: string }): boolean {
  const mime = file.mime ?? '';
  if (typeof file.data === 'string' && file.data && /^image\//i.test(mime)) return true;
  if (typeof file.uri === 'string' && parseImageDataUri(file.uri, mime, file.name)) return true;
  if (typeof file.uri === 'string' && file.uri.startsWith('file://')) return true;
  return false;
}

/**
 * Canonical user attachments stored on a user message and projected back as
 * `Session.Message.User.files`, plus the local image paths promoted from
 * `metadata.attachments` / `Attached file: \`/tmp/uploads/…\`` lines so the
 * TUI and Web UI render image thumbnails instead of raw temporary file paths.
 */
export function resolveUserAttachments(payload: PromptBody): {
  files: UserFileAttachment[];
  promotedPaths: Set<string>;
} {
  const result: UserFileAttachment[] = [];
  const promotedPaths = new Set<string>();
  for (const file of payload.files ?? []) {
    const name = file.name ?? file.mime ?? 'attachment';
    const inputMime = file.mime ?? '';
    const makeSource = (): UserFileAttachment['source'] =>
      file.source?.type === 'uri' && typeof file.source.uri === 'string' && file.source.uri
        ? { type: 'uri', uri: file.source.uri }
        : { type: 'inline' };
    try {
      if (typeof file.data === 'string' && file.data) {
        result.push({
          data: file.data,
          mime: inputMime || guessImageMime(name),
          source: makeSource(),
          name: file.name,
          ...(file.description !== undefined ? { description: file.description } : {}),
          ...(file.mention !== undefined ? { mention: file.mention } : {}),
        });
        continue;
      }
      if (typeof file.uri === 'string' && file.uri.startsWith('data:')) {
        const parsed = parseImageDataUri(file.uri, inputMime, name);
        if (parsed) {
          result.push({
            data: parsed.data,
            mime: parsed.mime,
            source: makeSource(),
            name: file.name,
            ...(file.description !== undefined ? { description: file.description } : {}),
            ...(file.mention !== undefined ? { mention: file.mention } : {}),
          });
          continue;
        }
      }
      if (typeof file.uri === 'string' && file.uri.startsWith('file://')) {
        const absolute = fileURLToPath(file.uri);
        const bytes = readFileSync(absolute);
        const looksImage = /^image\//i.test(inputMime) || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name);
        if (looksImage) {
          result.push({
            data: bytes.toString('base64'),
            mime: inputMime || guessImageMime(name),
            source: { type: 'inline' },
            name: file.name,
            ...(file.description !== undefined ? { description: file.description } : {}),
            ...(file.mention !== undefined ? { mention: file.mention } : {}),
          });
          continue;
        }
        // Non-image file:// references stay as URI-sourced canonical entries; the UI can
        // render a file card without needing their bytes in the transcript.
        result.push({
          data: '',
          mime: inputMime || 'application/octet-stream',
          source: { type: 'uri', uri: file.uri },
          name: file.name,
          ...(file.description !== undefined ? { description: file.description } : {}),
          ...(file.mention !== undefined ? { mention: file.mention } : {}),
        });
      }
    } catch {
      // An unreadable attachment must not fail the prompt; promptParts already logs it.
    }
  }

  const tryPromoteImagePath = (rawPath: string, rawName?: string, rawMime?: string): void => {
    if (!rawPath || promotedPaths.has(rawPath) || !isAbsolute(rawPath)) return;
    const name = rawName && rawName.length > 0 ? rawName : basename(rawPath);
    const inputMime = rawMime ?? '';
    const looksImage = /^image\//i.test(inputMime) || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name || rawPath);
    if (!looksImage) return;
    try {
      const bytes = readFileSync(rawPath);
      result.push({
        data: bytes.toString('base64'),
        mime: inputMime || guessImageMime(name || rawPath),
        source: { type: 'inline' },
        name,
      });
      promotedPaths.add(rawPath);
    } catch {
      // Leave unreadable or remote paths untouched in text/metadata.
    }
  };

  const metaAttachments = payload.metadata?.['attachments'];
  if (Array.isArray(metaAttachments)) {
    for (const item of metaAttachments) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as { path?: unknown; name?: unknown; mime?: unknown };
      if (typeof entry.path !== 'string') continue;
      tryPromoteImagePath(
        entry.path,
        typeof entry.name === 'string' ? entry.name : undefined,
        typeof entry.mime === 'string' ? entry.mime : undefined,
      );
    }
  }

  const rawTexts = [
    ...(typeof payload.text === 'string' ? [payload.text] : []),
    ...(Array.isArray(payload.parts)
      ? payload.parts.map((part) => (typeof part.text === 'string' ? part.text : ''))
      : []),
  ];
  for (const text of rawTexts) {
    for (const match of text.matchAll(/^Attached file(?:\s*\([^)]*\))?:\s*`([^`\r\n]+)`\s*$/gm)) {
      if (match[1]) tryPromoteImagePath(match[1]);
    }
  }

  return { files: result, promotedPaths };
}

export function storedUserFiles(payload: PromptBody): UserFileAttachment[] {
  return resolveUserAttachments(payload).files;
}

function stripPromotedAttachmentLines(text: string, promotedPaths: ReadonlySet<string>): string {
  if (promotedPaths.size === 0 || !text) return text;
  const kept = text.split('\n').filter((line) => {
    const match = /^Attached file(?:\s*\([^)]*\))?:\s*`([^`\r\n]+)`\s*$/.exec(line.trim());
    return !(match?.[1] && promotedPaths.has(match[1]));
  });
  return kept.join('\n').replace(/\n+$/, '');
}

function normalizeUserMetadata(
  metadata: Record<string, unknown> | undefined,
  promotedPaths: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
  if (promotedPaths.size === 0) return metadata;
  const next: Record<string, unknown> = { ...metadata };
  if (typeof next['displayText'] === 'string') {
    next['displayText'] = stripPromotedAttachmentLines(next['displayText'], promotedPaths);
  }
  if (Array.isArray(next['attachments'])) {
    next['attachments'] = next['attachments'].filter((item) => {
      if (!item || typeof item !== 'object') return true;
      const path = (item as { path?: unknown }).path;
      return !(typeof path === 'string' && promotedPaths.has(path));
    });
  }
  return next;
}

/** Accept the `parts` array, a bare `text` field, and the TUI's `files`. */
export function promptParts(payload: PromptBody): Array<{ type: string; text?: string; [k: string]: unknown }> {
  const blocks: Array<{ type: string; text?: string; [k: string]: unknown }> = [];
  if (Array.isArray(payload.parts) && payload.parts.length > 0) {
    blocks.push(
      ...payload.parts.map((p) => ({ type: p.type ?? 'text', ...(p.text !== undefined ? { text: p.text } : {}) })),
    );
  } else if (typeof payload.text === 'string' && payload.text) {
    blocks.push({ type: 'text', text: payload.text });
  }
  // Images: an ACP image block is `{type, data, mimeType}`. Whether the agent can
  // take one is not decided here — filterPromptBlocks gates it on the capability
  // the agent advertised, and logs what it drops.
  for (const file of payload.files ?? []) {
    const mime = file.mime ?? '';
    if (typeof file.data === 'string' && file.data && /^image\//i.test(mime)) {
      blocks.push({ type: 'image', data: file.data, mimeType: mime });
      continue;
    }
    if (typeof file.uri === 'string' && file.uri.startsWith('data:')) {
      const parsed = parseImageDataUri(file.uri, mime, file.name);
      if (parsed) {
        blocks.push({ type: 'image', data: parsed.data, mimeType: parsed.mime });
        continue;
      }
    }
    // The real TUI's `@file` picker sends a file:// URI (measured v2.0.30):
    // images are read and inlined as base64 ACP image blocks; non-image files
    // and directories are forwarded as baseline ACP `resource_link` blocks.
    if (typeof file.uri === 'string' && file.uri.startsWith('file://')) {
      const name = file.name ?? decodeURIComponent(file.uri).replace(/[/\\]+$/, '').split(/[/\\]/).pop() ?? '';
      const looksImage = /^image\//i.test(mime) || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(name);
      if (!looksImage) {
        blocks.push({
          type: 'resource_link',
          uri: file.uri,
          name: name || file.uri,
          ...(mime ? { mimeType: mime } : {}),
        });
        continue;
      }
      try {
        const absolute = fileURLToPath(file.uri);
        const bytes = readFileSync(absolute);
        blocks.push({
          type: 'image',
          data: bytes.toString('base64'),
          mimeType: mime || guessImageMime(name),
        });
      } catch (err) {
        // Unreadable file: the prompt still goes, the image silently does not.
        // The caller logged the attachment set already; this is a partial loss.
        console.error(`[bridge] could not read attachment ${file.uri}: ${String(err)}`);
      }
    }
  }
  return blocks;
}

function guessImageMime(name: string): string {
  if (/\.png$/i.test(name)) return 'image/png';
  if (/\.jpe?g$/i.test(name)) return 'image/jpeg';
  if (/\.gif$/i.test(name)) return 'image/gif';
  if (/\.webp$/i.test(name)) return 'image/webp';
  if (/\.bmp$/i.test(name)) return 'image/bmp';
  if (/\.svg$/i.test(name)) return 'image/svg+xml';
  return 'application/octet-stream';
}

/**
 * The physical spelling of a path (symlinks resolved), or the text when it cannot be
 * resolved. macOS is the reason this exists: `/var/...` and `/private/var/...` are the
 * same directory spelled two ways, and comparing or hashing the raw strings split one
 * workspace into two identities.
 */
/**
 * Make a workspace path use the platform's own separator.
 *
 * ★ NOT `realpathSync`, deliberately. On macOS `/var/...` and `/private/var/...` are the same place,
 * and a client that named one must be answered with that one — a session it is showing stays its
 * session. Resolving links here rewrote `/var/...` into `/private/var/...` and made the client lose
 * its own tab (a regression this test caught immediately).
 *
 * Windows is the case that needs the other half: `C:/Users/x` and `C:\Users\x` are one directory but
 * two keys, and the web page matches its project list by exact string — so `/api/location` answering
 * the first spelling while the page built keys from the second left `<main>` empty with every request
 * succeeding. Separators are all this may change; the shape of the path stays the caller's.
 */
export function normaliseSeparators(directory: string): string {
  if (process.platform !== 'win32') return directory;
  return directory.replace(/\//g, '\\');
}

export function canonicalPath(directory: string): string {
  try {
    return realpathSync(directory);
  } catch {
    return directory;
  }
}

export function projectIdFor(directory: string): string {
  // Stable per directory, so a workspace keeps the same project id across requests —
  // the client uses it as a key. Same shape as the id we derive for our own directory.
  //
  // ★ Canonicalised first. On macOS `/var/...` and `/private/var/...` are the same
  // place, and hashing the raw string split ONE workspace into TWO project ids: the
  // bridge's own launch directory is the logical spelling while the client's cwd is
  // physical, so the client's session list (filtered by project) could hide the very
  // session it had just restored. Measured with a TMPDIR workspace. A path that does
  // not exist yet keeps its text: an id is always produced.
  return `proj_${createHash('sha1').update(canonicalPath(directory)).digest('hex').slice(0, 12)}`;
}

function currentBranch(directory: string): string {
  try {
    const head = `${directory}/.git/HEAD`;
    const text = readFileSync(head, 'utf8').trim();
    const match = /^ref: refs\/heads\/(.+)$/.exec(text);
    return match?.[1] ?? 'HEAD';
  } catch {
    return 'main';
  }
}

const PERMISSION_RESPONSE_KINDS: Record<string, { kinds: readonly string[]; fallbackFirst?: boolean }> = {
  always: { kinds: ['allow_always', 'allow_once'], fallbackFirst: true },
  allow_always: { kinds: ['allow_always', 'allow_once'], fallbackFirst: true },
  once: { kinds: ['allow_once'], fallbackFirst: true },
  allow: { kinds: ['allow_once'], fallbackFirst: true },
  allow_once: { kinds: ['allow_once'], fallbackFirst: true },
  confirm: { kinds: ['allow_once'], fallbackFirst: true },
  reject: { kinds: ['reject_once', 'reject_always'] },
  deny: { kinds: ['reject_once', 'reject_always'] },
  reject_once: { kinds: ['reject_once', 'reject_always'] },
  reject_always: { kinds: ['reject_always', 'reject_once'] },
  cancel: { kinds: [] },
  cancelled: { kinds: [] },
};

function mapPermissionResponse(
  response: string,
  request: RequestPermissionRequest,
): RequestPermissionResponse | undefined {
  const rule = PERMISSION_RESPONSE_KINDS[response.trim().toLowerCase()];
  if (!rule) return undefined;
  const options = request.options ?? [];
  for (const kind of rule.kinds) {
    const match = options.find((o) => o.kind === kind)?.optionId;
    if (match) return { outcome: { outcome: 'selected', optionId: match } };
  }
  const fallback = rule.fallbackFirst ? options[0]?.optionId : undefined;
  return fallback ? { outcome: { outcome: 'selected', optionId: fallback } } : { outcome: { outcome: 'cancelled' } };
}
