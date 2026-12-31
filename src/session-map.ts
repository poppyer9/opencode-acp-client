/**
 * The one file this bridge writes, and why.
 *
 * ACP does not let a client name a new session: `session/new` has no id field — its
 * properties are `{_meta, additionalDirectories, cwd, mcpServers}` — and the id arrives in
 * the response, chosen by the agent. A probe against dsh confirms `_meta.sessionId` is not
 * honoured either. A client that owns its backend can choose the id while creating a session;
 * a generic ACP client has no such call.
 *
 * So a session here has two ids: the one the client is shown and remembers, and the agent's
 * own. Resuming a remembered tab — `session/load` — needs the agent's, and without a record
 * of the pair the client's id is unknown to the agent and the tab comes back empty.
 *
 * Hence this map: ids, directories and optional agent titles only; never message content or
 * credentials. It is read once and rewritten on change. `OPENCODE_ACP_CLIENT_SESSION_MAP` relocates it.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

import { agentCommandKey } from './agent-identity.js';

/**
 * A command string that a RESOLVER produced, rather than one a person typed.
 *
 * Legacy map rows stored `resolveCommand`'s output. Those are the only rows this migration may
 * rewrite: `node_modules` is where a package's real entry lives (what `dsh` → `…/@scope/dsh/lib/
 * bin.js` looks like), and a version-manager prefix (`…/.nvm/versions/node/v24/bin/node`) is what a
 * resolved toolchain looks like. Anything else is somebody's own spelling.
 */
const RESOLVED_PATH = /[\\/]node_modules[\\/]|[\\/]\.?(nvm|fnm|asdf|volta|pyenv)[\\/]/i;

/** Entry-point file names that say nothing about WHICH program they start. */
const GENERIC_ENTRY = new Set(['bin', 'cli', 'main', 'index', 'run', 'start', 'app', 'server', 'entry']);

export interface AgentBinding {
  command: string;
  args: string[];
}

/**
 * `dsh --profile acp`: the human-readable form of a binding, used for logs and comparisons.
 *
 * ★ It must be the SAME name `deriveAgentName` produces, or one agent gets two identities and a
 * session is refused as foreign by the very bridge that created it. Measured: a session written
 * when the user typed `dsh` recorded `command: "dsh"` and labelled itself `dsh --profile fish`; the
 * service resolved the same launch to `…/@deepseek-ai/dsh/lib/bin.js`, whose `basename` is
 * `bin.js`, so the bridge computed `bin.js --profile fish` — different strings, `sameAgent` false,
 * `-s` answered 404 while the map entry sat right there, and `oc-acp-client -s <id>` printed its
 * Continue line and exited without a TUI.
 *
 * `deriveAgentName` already knows how to skip a generic entry file (`bin`, `cli`, `index`, …) and
 * find the package that owns it, so it is the one source of truth for "what is this agent called".
 */
export function agentBindingLabel(binding: AgentBinding): string {
  // The command exactly as the user typed it, whitespace-normalised BETWEEN tokens. Not
  // `basename(command)`: `dsh` and a resolved `…/lib/bin.js` would then read differently for one
  // program, which is the drift that made `-s` refuse a session created by the same agent.
  return agentCommandKey(binding.command, binding.args);
}

/**
 * The binding as an IDENTITY — what "is this the same agent?" compares.
 *
 * ★ Not `agentBindingLabel`. That one is for people to read (`dsh --profile acp`, the way the user
 * typed it); this one has to answer a yes/no question where two spellings of one launch must not
 * differ. Measured: a session written when the user typed `dsh` recorded `command: "dsh"`; the
 * service resolved the same launch to `…/@deepseek-ai/dsh/lib/bin.js`, whose basename is `bin.js`.
 * Comparing display labels made those two DIFFERENT agents, so `oc-acp-client -s <id>` was refused
 * with "it belongs to 'dsh --profile fish', this bridge drives 'bin.js --profile fish'" — and the
 * TUI exited without ever opening, right after printing its Continue line.
 *
 * `deriveAgentName` already knows how to skip a generic entry file (`bin`, `cli`, `index`, …) and
 * find the package that owns it, which makes it the right answer for identity and the wrong one for
 * display.
 */
export function agentBindingKey(binding: AgentBinding): string {
  return agentCommandKey(binding.command, binding.args);
}

/**
 * Read a stored binding. Older entries (and the first version of this field) held a
 * space-separated string; split it on whitespace as a best effort — arguments with
 * spaces were never representable in that shape anyway.
 */
function parseBinding(value: unknown): AgentBinding | undefined {
  if (typeof value === 'string' && value.trim()) {
    const [command, ...args] = value.trim().split(/\s+/);
    return command ? { command, args } : undefined;
  }
  if (value && typeof value === 'object') {
    const raw = value as { command?: unknown; args?: unknown };
    if (typeof raw.command === 'string' && raw.command.length > 0) {
      return {
        command: raw.command,
        args: Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === 'string') : [],
      };
    }
  }
  return undefined;
}

export interface SessionMapModel {
  providerID: string;
  modelID: string;
  variant?: string;
}

export function normalizeVariant(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'default') return undefined;
  return trimmed;
}

function sameSessionMapModel(a: SessionMapModel | undefined, b: SessionMapModel | undefined): boolean {
  return a?.providerID === b?.providerID && a?.modelID === b?.modelID && a?.variant === b?.variant;
}

function normalizeMapModel(value: unknown): SessionMapModel | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as { providerID?: unknown; modelID?: unknown; variant?: unknown };
  if (typeof raw.providerID !== 'string' || !raw.providerID || typeof raw.modelID !== 'string' || !raw.modelID) {
    return undefined;
  }
  const variant = normalizeVariant(raw.variant);
  return {
    providerID: raw.providerID,
    modelID: raw.modelID,
    ...(variant ? { variant } : {}),
  };
}

export interface SessionMapEntry {
  acpSessionId: string;
  directory?: string;
  /** Optional title returned by stable ACP session/list; never message content. */
  title?: string;
  /** Sticky ACP mode id last selected by the user for this session. */
  mode?: string;
  /** Sticky model & reasoning variant last selected for this session. */
  model?: SessionMapModel;
  /**
   * The agent command that created the session. ACP has no notion of "which agent owns
   * this session", so without this the bridge would hand a remembered id to whatever
   * agent the current run launched — and a tab from another backend would come up empty
   * with no explanation. With it, the adoption path can spawn the session's OWN agent.
   * Stored as argv, not a shell string: it is spawned without a shell.
   */
  agent?: AgentBinding;
  /**
   * When the conversation was last ADVANCED (a prompt the turn path accepted). This is
   * what `-c` ranks by, so metadata writes deliberately do not move it.
   */
  updatedAt: number;
  /**
   * When the bridge first remembered this conversation.
   *
   * Optional because it was added later: every row written before then has none, and
   * guessing one from `updatedAt` would claim a creation time nobody measured.
   */
  createdAt?: number;
}

type SessionMapData = Record<string, SessionMapEntry>;
/** Ids a bridge forgot, with when. Newer than their entry, a tombstone wins. */
type Tombstones = Record<string, number>;

const TOMBSTONE_KEY = '__tombstones';
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const MAX_ENTRIES = 500;

export function sessionMapPath(): string {
  const override = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
  if (override && override.length > 0) return override;
  // `~/.opencode-acp-client/sessions.json`. It began under `XDG_STATE_HOME`, which is the
  // Linux convention for state rather than configuration — but that variable is unset on
  // macOS, so it landed in `~/.local/state/...`, deeper and less discoverable than anything
  // around it. opencode itself keeps `~/.config/opencode/` and `~/.opencode/`; one dotdir in
  // the home directory is easier to find, back up and delete, and needs no convention.
  return join(homedir(), '.opencode-acp-client', 'sessions.json');
}

/** Canonical directory path (resolving symlinks and normalizing Windows drive letters). */
export function canonicalDirectory(dir: string): string {
  const resolved = resolve(dir);
  const normalize = (p: string) =>
    process.platform === 'win32' ? p.replace(/^[a-z]:/, (d) => d.toUpperCase()) : p;
  try {
    return normalize(realpathSync(resolved));
  } catch {
    return normalize(resolved);
  }
}

/** Deterministic `ses_acp_…` alias scoped to (agent, canonical directory, acpSessionId). */
export function importedVisibleId(agent: AgentBinding, directory: string, acpSessionId: string): string {
  const key = agentBindingKey(agent);
  const canonical = canonicalDirectory(directory);
  const slug = acpSessionId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 24) || 'session';
  const hash = createHash('sha256').update(`${key}\0${canonical}\0${acpSessionId}`).digest('hex').slice(0, 8);
  return `ses_acp_${slug}_${hash}`;
}

export class SessionMap {
  /** Backing file path, pinned at construction so later env changes cannot redirect flushes across maps. */
  readonly path = sessionMapPath();
  private data: SessionMapData | undefined;
  private tombstones = new Map<string, number>();
  private clearedTombstones = new Map<string, number>();
  private dirty = false;

  constructor(private readonly log: (line: string) => void) {}

  private readFromDisk(path: string): { data: SessionMapData; tombstones: Tombstones } {
    const data: SessionMapData = {};
    const tombstones: Tombstones = {};
    try {
      const raw = readFileSync(path, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, unknown>;
        const deleted = record[TOMBSTONE_KEY];
        if (deleted && typeof deleted === 'object' && !Array.isArray(deleted)) {
          for (const [id, at] of Object.entries(deleted as Record<string, unknown>)) {
            if (typeof at === 'number') tombstones[id] = at;
          }
        }
        for (const [id, value] of Object.entries(record)) {
          if (id === TOMBSTONE_KEY) continue;
          const entry = value as Partial<SessionMapEntry> | null;
          if (entry && typeof entry.acpSessionId === 'string') {
            const updatedAt = typeof entry.updatedAt === 'number' ? entry.updatedAt : 0;
            // A tombstone at least as new as the entry means it was forgotten after it was
            // written: `forget` is used by the adoption path too, so a stale copy of the
            // file must not bring a renamed-away shell id back.
            if (tombstones[id] !== undefined && tombstones[id]! >= updatedAt) continue;
            data[id] = {
              acpSessionId: entry.acpSessionId,
              ...(typeof entry.createdAt === 'number' ? { createdAt: entry.createdAt } : {}),
              ...(typeof entry.directory === 'string' ? { directory: entry.directory } : {}),
              ...(typeof entry.title === 'string' && entry.title.trim() ? { title: entry.title } : {}),
              ...(typeof entry.mode === 'string' && entry.mode.trim() ? { mode: entry.mode } : {}),
              ...(normalizeMapModel((entry as { model?: unknown }).model)
                ? { model: normalizeMapModel((entry as { model?: unknown }).model) }
                : {}),
              ...(parseBinding((entry as { agent?: unknown }).agent) ? { agent: parseBinding((entry as { agent?: unknown }).agent) } : {}),
              updatedAt,
            };
          }
        }
      }
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== 'ENOENT') this.log(`[bridge] session map unreadable (${String(error)}); starting empty`);
    }
    return { data, tombstones };
  }

  private load(): SessionMapData {
    if (this.data) return this.data;
    const read = this.readFromDisk(this.path);
    this.data = read.data;
    // ★ Migrate entries written under the OLD naming rules.
    //
    // An agent used to be named after a slug derived from the RESOLVED path, and several versions
    // of that rule wrote different spellings of one command into the same file:
    //
    //     /Users/…/@deepseek-ai/dsh/lib/bin.js    (resolved)
    //     dsh                                     (what the user typed)
    //
    // Under the current rule the agent's identity IS the command as typed, so a session recorded
    // as `…/lib/bin.js` is now a DIFFERENT agent from the `dsh` the user launches — `-s` refuses it
    // with "it belongs to 'bin.js fish', this bridge drives 'dsh fish'". The user did not change
    // anything; only our naming did. Rewriting those rows to the spelling that name was derived
    // FROM (the basename of the recorded command, plus its arguments) restores them.
    //
    // ★ Only ever a shortest-form rewrite: `…/lib/bin.js` → `bin.js` keeps every argument; it does
    // not invent `dsh`, because nothing in the file says the user typed that. A row whose command
    // is already a plain name is untouched, and a full path the user really typed stays as it is.
    let migrated = 0;
    for (const entry of Object.values(this.data)) {
      const agent = entry.agent;
      // ★ ONLY a row whose file is a GENERIC ENTRY POINT is rewritten, and only then is its path
      // inspected at all.
      //
      // The old rule named an agent after the package that owns a generic entry (`…/dsh/lib/
      // bin.js` → `dsh`), so a legacy row is recognisable by that same shape — `bin`, `cli`,
      // `index`, `main`. A path ending in a REAL program name is somebody's own spelling
      // (`/Users/…/bin/node`, `./vendor/agent`) and keeps its name: shortening it would rename a
      // real agent and make it disagree with the next launch of the same command. That mistake was
      // measured — a version-manager prefix alone was enough to turn `/Users/…/.nvm/…/bin/node`
      // into `node`, and every session in the suite started refusing its own bridge.
      if (!agent) continue;
      const legacyParts = agent.command.split(/[\\/]/).filter((part) => part.length > 0);
      const legacyFile = legacyParts.pop();
      if (!legacyFile) continue;
      const legacyStem = legacyFile.replace(/\.(exe|cmd|bat|js|mjs|cjs)$/i, '');
      if (!GENERIC_ENTRY.has(legacyStem.toLowerCase())) continue;
      if (!RESOLVED_PATH.test(agent.command)) continue;
      // A resolved path whose file is a generic entry point (`bin`, `cli`, `index`, `main`) names
      // the PACKAGE, not the program: `…/@deepseek-ai/dsh/lib/bin.js` is what `dsh` resolves to.
      // Walking up past the entry file and its packaging directory recovers the command the user
      // typed, which is exactly the rule the old namer applied — so a row that was recorded under
      // that rule lands back on its own name instead of on `bin.js`.
      const parts = agent.command.split(/[\\/]/).filter((part) => part.length > 0);
      const file = parts.pop();
      if (!file) continue;
      const stem = file.replace(/\.(exe|cmd|bat|js|mjs|cjs)$/i, '');
      let recovered = stem;
      if (GENERIC_ENTRY.has(stem.toLowerCase())) {
        const packaging = new Set(['lib', 'dist', 'build', 'bin', 'src', 'out', 'esm', 'cjs', 'node_modules']);
        for (let i = parts.length - 1; i >= 0; i -= 1) {
          const candidate = parts[i]!.replace(/^@/, '');
          if (candidate.length === 0 || packaging.has(candidate.toLowerCase())) continue;
          recovered = candidate;
          break;
        }
      }
      if (!recovered || recovered === agent.command) continue;
      entry.agent = { command: recovered, args: [...agent.args] };
      migrated += 1;
    }
    if (migrated > 0) {
      this.dirty = true;
      this.log(
        `[bridge] session map: ${migrated} entr${migrated === 1 ? 'y' : 'ies'} re-keyed to the command's own name ` +
          `(agents are identified by the command as typed)`,
      );
    }
    this.tombstones = new Map(Object.entries(read.tombstones));
    if (Object.keys(this.data).length > 0) {
      this.log(`[bridge] session map: ${Object.keys(this.data).length} remembered id(s) from ${this.path}`);
    }
    return this.data;
  }

  /** The agent's id for a session the client remembers, if we have ever learned it. */
  acpIdFor(visibleId: string): string | undefined {
    return this.load()[visibleId]?.acpSessionId;
  }

  /** Every remembered visible id and its entry (callers sort/filter as needed). */
  entries(): Array<[string, SessionMapEntry]> {
    return Object.entries(this.load());
  }

  /** A bridge-visible `ses_…` alias already associated with this agent id, if any. */
  visibleIdFor(acpSessionId: string, directory?: string): string | undefined {
    // When a directory is given, an entry WITHOUT one must not match: a session
    // the agent reports under workspace A once picked up a stale map entry
    // written under workspace B (the same agent session had been used in both),
    // and the imported tab then adopted B's visible id — whose map entry named
    // directory B, so resuming it loaded nothing under A. Match the requested
    // directory exactly, or fall back to an entry that truly has none.
    const entries = Object.entries(this.load());
    const strict = directory === undefined ? undefined : entries.filter(([id, e]) => e.directory === directory);
    for (const [visibleId, entry] of strict ?? entries) {
      if (visibleId.startsWith('ses_') && entry.acpSessionId === acpSessionId) {
        return visibleId;
      }
    }
    if (directory === undefined) return undefined;
    // Legacy entries may predate per-entry directories; a directoryless match
    // is still better than inventing a second visible id for one conversation.
    for (const [visibleId, entry] of entries) {
      if (
        visibleId.startsWith('ses_') &&
        entry.acpSessionId === acpSessionId &&
        entry.directory === undefined
      ) {
        return visibleId;
      }
    }
    return undefined;
  }

  titleFor(visibleId: string): string | undefined {
    return this.load()[visibleId]?.title;
  }

  modeFor(visibleId: string): string | undefined {
    return this.load()[visibleId]?.mode;
  }

  /** Remember a session's sticky mode without touching `updatedAt` (preserves `-c` recency). */
  rememberMode(visibleId: string, mode: string): void {
    const existing = this.load()[visibleId];
    if (!existing || existing.mode === mode) return;
    existing.mode = mode;
    this.dirty = true;
  }

  modelFor(visibleId: string): SessionMapModel | undefined {
    return normalizeMapModel(this.load()[visibleId]?.model);
  }

  /** Remember a session's sticky model/variant without touching `updatedAt` (preserves `-c` recency). */
  rememberModel(visibleId: string, model: SessionMapModel): void {
    const existing = this.load()[visibleId];
    if (!existing) return;
    const normalized = normalizeMapModel(model);
    if (!normalized || sameSessionMapModel(existing.model, normalized)) return;
    existing.model = normalized;
    this.dirty = true;
  }

  /**
   * The agent binding that created a remembered session, when it was recorded. `undefined`
   * for entries written before the field existed — those keep the launching agent.
   */
  agentFor(visibleId: string): AgentBinding | undefined {
    return this.load()[visibleId]?.agent;
  }

  /**
   * The directory a remembered session lives in — the last one the bridge itself recorded,
   * which a `/cd` move re-pointed. The adoption path needs it: a restarted bridge is launched
   * in its own directory, and without this lookup it would adopt a moved session back into
   * the launch directory, silently un-doing the move (and re-loading the agent there).
   */
  directoryFor(visibleId: string): string | undefined {
    const directory = this.load()[visibleId]?.directory;
    return typeof directory === 'string' && directory.length > 0 ? directory : undefined;
  }

  /** Recorded timestamps for a remembered session, if known. */
  timesFor(visibleId: string): { createdAt?: number; updatedAt: number } | undefined {
    const entry = this.load()[visibleId];
    if (!entry) return undefined;
    return {
      ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
      updatedAt: entry.updatedAt,
    };
  }

  /**
   * Remember a visible id → agent id pair.
   *
   * `used` says whether the CONVERSATION was advanced (a prompt the turn path accepted), as
   * opposed to the bridge merely writing metadata about it. Only `used` moves `updatedAt`,
   * because that field is what `-c` ranks by ("the most recent conversation"): metadata
   * writes — a `session/list` import, a `/cd` move, a restored title — used to re-stamp every
   * row in the directory with the same instant, so `-c` picked whichever the import happened
   * to walk first instead of the conversation the user last worked in (measured 2026-10-27).
   */
  remember(
    visibleId: string,
    acpSessionId: string,
    directory?: string,
    title?: string,
    agent?: AgentBinding,
    used = false,
    mode?: string,
    model?: SessionMapModel,
  ): void {
    const data = this.load();
    const existing = data[visibleId];
    const nextDirectory = directory ?? existing?.directory;
    const nextTitle = title?.trim() || existing?.title;
    const nextMode = mode?.trim() || existing?.mode;
    const nextModel = normalizeMapModel(model ?? existing?.model);
    const nextAgent = agent || existing?.agent;
    const sameAgent =
      existing?.agent === nextAgent ||
      (existing?.agent !== undefined &&
        nextAgent !== undefined &&
        agentBindingLabel(existing.agent) === agentBindingLabel(nextAgent));
    const sameModel = sameSessionMapModel(existing?.model, nextModel);
    if (
      existing &&
      existing.acpSessionId === acpSessionId &&
      existing.directory === nextDirectory &&
      existing.title === nextTitle &&
      existing.mode === nextMode &&
      sameModel &&
      sameAgent
    ) {
      // Nothing to write but recency: a prompt still means "this is the conversation I am
      // working in", so it must move the row to the top of `-c`'s ranking.
      if (used) {
        const now = Date.now();
        existing.updatedAt = now;
        this.clearTombstone(visibleId, now);
        if (nextAgent && nextDirectory) {
          this.clearTombstone(importedVisibleId(nextAgent, nextDirectory, acpSessionId), now);
        }
        this.dirty = true;
      }
      return;
    }
    const now = Date.now();
    const nextUpdatedAt = used || existing === undefined ? now : existing.updatedAt;
    data[visibleId] = {
      acpSessionId,
      // First sighting only: a later metadata write must not restamp it.
      createdAt: existing?.createdAt ?? now,
      ...(nextDirectory ? { directory: nextDirectory } : {}),
      ...(nextTitle ? { title: nextTitle } : {}),
      ...(nextMode ? { mode: nextMode } : {}),
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextAgent ? { agent: nextAgent } : {}),
      // A NEW row has no earlier stamp to keep, so it takes one even for metadata: the cap
      // (`MAX_ENTRIES`, sorted by `updatedAt`) needs every row dated.
      updatedAt: nextUpdatedAt,
    };
    // Stamp tombstone clears with `nextUpdatedAt` (not `now`) so new rows and active prompts
    // (`used = true`) clear older tombstones, while stale metadata-only writes on an existing row
    // cannot override a newer concurrent deletion from another bridge.
    this.clearTombstone(visibleId, nextUpdatedAt);
    if (nextAgent && nextDirectory) {
      this.clearTombstone(importedVisibleId(nextAgent, nextDirectory, acpSessionId), nextUpdatedAt);
    }
    this.dirty = true;
  }

  private clearTombstone(id: string, at: number): void {
    this.tombstones.delete(id);
    const prev = this.clearedTombstones.get(id);
    if (prev === undefined || at > prev) this.clearedTombstones.set(id, at);
  }

  /**
   * True when this id has an unexpired tombstone that has not been superseded by a newer live
   * entry (`entryUpdatedAt > tombstoneAt`, matching `readFromDisk` and `flush`).
   */
  isTombstoned(visibleId: string, now = Date.now(), entryUpdatedAt?: number): boolean {
    const data = this.load();
    const at = this.tombstones.get(visibleId);
    if (at === undefined || at < now - TOMBSTONE_TTL_MS) return false;
    const liveUpdatedAt = entryUpdatedAt ?? data[visibleId]?.updatedAt;
    if (liveUpdatedAt !== undefined && liveUpdatedAt > at) return false;
    return true;
  }

  /**
   * Insert a session discovered via `session/list` (or backfill a missing title on a matching row).
   * Unlike `remember()`, this honours the agent's `updatedAt`, omits `createdAt` (never measured),
   * and never overwrites an existing title or `updatedAt`.
   */
  rememberImported(
    visibleId: string,
    input: {
      acpSessionId: string;
      directory?: string;
      title?: string;
      agent: AgentBinding;
      updatedAt: number;
    },
  ): void {
    const data = this.load();
    const trimmed = input.title?.trim() || undefined;
    const existing = data[visibleId];
    if (existing) {
      if (existing.acpSessionId !== input.acpSessionId) return;
      if (
        existing.agent &&
        agentBindingKey(existing.agent) !== agentBindingKey(input.agent)
      ) {
        return;
      }
      if (!existing.title && trimmed) {
        existing.title = trimmed;
        this.dirty = true;
      }
      return;
    }
    data[visibleId] = {
      acpSessionId: input.acpSessionId,
      ...(input.directory ? { directory: input.directory } : {}),
      ...(trimmed ? { title: trimmed } : {}),
      agent: input.agent,
      updatedAt: input.updatedAt,
    };
    this.dirty = true;
  }

  /** Forget a session the user deleted, so nothing can hand it back later. */
  forget(...ids: string[]): void {
    const data = this.load();
    const now = Date.now();
    for (const id of ids) {
      if (id in data) delete data[id];
      // Record the deletion, not just the absence: another bridge may still hold a copy
      // that was loaded before this call, and its flush must not resurrect the id.
      this.clearedTombstones.delete(id);
      this.tombstones.set(id, now);
      this.dirty = true;
    }
  }

  /** Also file the agent's own id as a key, so a tab that names it resolves too. */
  /**
   * Remember a visible id → agent id pair.
   *
   * Earlier this also stored the agent id mapped to itself, so a client that asked for the agent's
   * own id would resolve. Nothing asks: every id the client requests comes from the `ses_…` alias
   * the bridge showed it (measured — the TUI requests `ses_ec3718af…` and `ses_acp_…`, never a bare
   * UUID), and the only reverse lookup, `visibleIdFor`, requires `visibleId.startsWith('ses_')`, so
   * a self-mapping could never match it either. The entries were therefore dead weight: they were
   * 79 of 153 rows in the owner's real file (52%), and because `flush()` sorts by `updatedAt` and
   * truncates at `MAX_ENTRIES`, they could push real mappings out of the cap.
   */
  rememberBoth(
    visibleId: string,
    acpSessionId: string,
    directory?: string,
    title?: string,
    agent?: AgentBinding,
    used = false,
    mode?: string,
    model?: SessionMapModel,
  ): void {
    this.remember(visibleId, acpSessionId, directory, title, agent, used, mode, model);
  }

  /** Write if anything changed. Failures are logged, never fatal: the map is an optimisation. */
  flush(): void {
    if (!this.dirty || !this.data) return;
    try {
      const path = this.path;
      // Merge what other bridges wrote since this one loaded. The file is shared by
      // every running client, and writing our in-memory copy outright dropped their
      // new sessions — measured: a live tab disappeared from the map when another
      // bridge flushed, and `-s <its id>` then answered "unknown session id". Merging
      // without tombstones also undid `forget`, which the adoption path uses.
      const disk = this.readFromDisk(path);
      for (const [id, at] of Object.entries(disk.tombstones)) {
        const clearedAt = this.clearedTombstones.get(id);
        if (clearedAt !== undefined && at <= clearedAt) continue;
        const mine = this.tombstones.get(id);
        if (mine === undefined || at > mine) this.tombstones.set(id, at);
      }
      const cutoff = Date.now() - TOMBSTONE_TTL_MS;
      for (const [id, at] of this.tombstones) if (at < cutoff) this.tombstones.delete(id);
      for (const [id, entry] of Object.entries(disk.data)) {
        const tombstone = this.tombstones.get(id);
        if (tombstone !== undefined && tombstone >= entry.updatedAt) continue;
        const mine = this.data[id];
        if (!mine || entry.updatedAt > mine.updatedAt) this.data[id] = entry;
      }
      const entries = Object.entries(this.data)
        .filter(([id, entry]) => {
          const tombstone = this.tombstones.get(id);
          return tombstone === undefined || tombstone < entry.updatedAt;
        })
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
        .slice(0, MAX_ENTRIES);
      mkdirSync(dirname(path), { recursive: true });
      // Write-then-rename: a reader (another bridge loading, or `-s`) must never see
      // a half-written map, and a crash mid-write must not truncate it.
      const temporary = `${path}.${process.pid}.tmp`;
      const payload = {
        ...Object.fromEntries(entries),
        ...(this.tombstones.size > 0 ? { [TOMBSTONE_KEY]: Object.fromEntries(this.tombstones) } : {}),
      };
      writeFileSync(temporary, JSON.stringify(payload, null, 2), 'utf8');
      renameSync(temporary, path);
      this.clearedTombstones.clear();
      this.dirty = false;
    } catch (error) {
      this.log(`[bridge] session map not written: ${String(error)}`);
    }
  }
}
