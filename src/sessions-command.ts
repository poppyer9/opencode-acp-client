/**
 * `oc-acp-client sessions` — every conversation this tool remembers, newest first.
 *
 * The map file is the only place a session outlives a run (`sessions.json`: visible id →
 * the agent's own id, its directory, its title and the command that created it). Until
 * now the only way to read it was to open the file, and the TUI's own session list shows
 * one directory at a time. This prints the whole thing.
 *
 * Paging rather than a pager: the output is a table that should survive being piped or
 * captured, and a program that takes over the terminal cannot be asserted on in a test.
 * `--limit`/`--offset` page it; `--json` gives the raw rows.
 */

import { isAbsolute, resolve } from 'node:path';

import {
  agentBindingKey,
  agentBindingLabel,
  canonicalDirectory,
  importedVisibleId,
  SessionMap,
  type AgentBinding,
  type SessionMapEntry,
} from './session-map.js';

export { importedVisibleId };

/** The session's agent as one line, which is what both the table and the filter compare. */
const agentOf = (entry: SessionMapEntry): string | undefined =>
  entry.agent ? agentBindingLabel(entry.agent) : undefined;

export interface SessionRow {
  /** The id a client (the TUI) knows this conversation by. */
  id: string;
  /** The agent's own session id. */
  acpSessionId: string;
  directory?: string;
  title?: string;
  /** The agent command that created it (`dsh --profile acp`, `opencode acp`, …). */
  agent?: string;
  /** Last advanced (a prompt that ran). */
  updatedAt: number;
  /** First remembered; absent on rows written before the field existed. */
  createdAt?: number;
}

export interface SessionListOptions {
  limit?: number;
  offset?: number;
  /**
   * Only sessions in this directory. Accepted as an absolute path, a path relative to the
   * current directory, a `~`-prefixed one, or a bare fragment (`webapp`) — see
   * `matchesDirectory`.
   */
  directory?: string;
  /** Only sessions created by this agent command; a bare fragment matches too. */
  agent?: string;
}

/**
 * Does a session's directory match what the user typed?
 *
 * A person typing `--directory webapp` means "the one I work in", not "a path ending in
 * webapp", and they type `~/projects/webapp` or `./webapp` just as readily as
 * the full path. So three forms are accepted:
 *
 *   1. a path (absolute, relative, or `~`-prefixed) is resolved and compared for EQUALITY;
 *   2. a bare word that cannot be a path (no separator, not `.`/`..`) is a substring match,
 *      which is what makes `--directory webapp` work from anywhere;
 *   3. `~` expands first, so `~/x` and `/Users/me/x` are the same answer.
 */
export function matchesDirectory(sessionDirectory: string | undefined, wanted: string): boolean {
  if (!sessionDirectory) return false;
  const query = wanted.trim();
  if (!query) return true;
  // ★ `HOME` first, then Windows' `USERPROFILE` — measured in CI: windows-latest sets no
  // `HOME`, so `~` never expanded there and `--directory ~/projects/webapp` compared
  // literally. The trailing part is kept verbatim rather than sliced at a fixed index,
  // because the separator after `~` is `\` on Windows.
  const home = process.env['HOME'] ?? process.env['USERPROFILE'];
  const expand = (value: string): string => {
    if (!home) return value;
    if (value === '~') return home;
    if (/^~[/\\]/.test(value)) return `${home}${value.slice(1)}`;
    return value;
  };

  const asPath = expand(query);
  const absolute = isAbsolute(asPath) ? asPath : resolve(process.cwd(), asPath);
  // `resolve` also normalises `./x`, `a/../b` and a trailing slash.
  if (resolve(sessionDirectory) === resolve(absolute)) return true;

  // Not a path at all: a fragment. A query with a separator is a path and must not fall
  // through to substring matching — `--directory a/b` should not match `/x/a/bc`.
  const looksLikePath = /[/\\]/.test(asPath) || asPath === '.' || asPath === '..';
  if (looksLikePath) return false;
  return sessionDirectory.toLowerCase().includes(asPath.toLowerCase());
}

/**
 * The agent filter is EXACT, and that is a deliberate change.
 *
 * It used to fall back to a substring match so `--agent my-profile` found
 * `dsh --profile my-profile`. That looked helpful and was not: `acp` matched `kimi acp`,
 * `qwen --acp` and `dsh --profile acp` at once, and the person could not tell which rows they had
 * asked for. `grep` does that job better, because it shows what it matched and can be narrowed
 * without learning a second matching rule.
 *
 * Every filter that names an agent — `sessions`, `ps`, `pair` — now takes the same spelling,
 * `-- <agent>`, and compares it for equality.
 */
export function matchesAgent(agent: string | undefined, wanted: string): boolean {
  const query = wanted.trim();
  if (!query) return true;
  if (!agent) return false;
  // Whitespace is normalised so `kimi   acp` and `kimi acp` are the same command; the argv split
  // makes them equal anyway, but a hand-typed filter may not.
  return agent.trim().replace(/\s+/g, ' ') === query.replace(/\s+/g, ' ');
}

export const DEFAULT_PAGE = 20;

/** Newest first. Ties break on id so the order is stable across runs. */
export function listSessions(map: SessionMap, options: SessionListOptions = {}): SessionRow[] {
  const rows: SessionRow[] = [];
  for (const [id, entry] of map.entries()) {
    // ★ A warmed-but-unused shell is not a conversation. `eagerCatalog` creates an ACP session at
    // startup so `/api/agent` and `/api/model` answer before any prompt; that write is real, but
    // `updatedAt` only moves when a PROMPT is accepted (`remember(..., used)`), so a shell whose
    // timestamps have never diverged was never typed into. Reported by the owner against 0.3.0:
    // run the client, type nothing, Ctrl-C, and `ls` showed the empty session.
    //
    // Rows written before `createdAt` existed have no timestamp to compare, so they stay visible —
    // guessing one would hide real conversations.
    if (
      entry.createdAt !== undefined &&
      entry.updatedAt === entry.createdAt &&
      entry.title === undefined
    ) {
      continue;
    }
    if (options.directory && !matchesDirectory(entry.directory, options.directory)) continue;
    if (options.agent && !matchesAgent(agentOf(entry), options.agent)) continue;
    rows.push({
      id,
      acpSessionId: entry.acpSessionId,
      ...(entry.directory ? { directory: entry.directory } : {}),
      ...(entry.title ? { title: entry.title } : {}),
      ...(entry.agent ? { agent: agentBindingLabel(entry.agent) } : {}),
      updatedAt: entry.updatedAt,
      ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
    });
  }
  rows.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const offset = Math.max(0, options.offset ?? 0);
  const limit = Math.max(1, options.limit ?? DEFAULT_PAGE);
  return rows.slice(offset, offset + limit);
}

/** How many sessions the map holds (after the `--directory` filter). */
export function countSessions(map: SessionMap, options: SessionListOptions = {}): number {
  let total = 0;
  for (const [, entry] of map.entries()) {
    if (options.directory && !matchesDirectory(entry.directory, options.directory)) continue;
    if (options.agent && !matchesAgent(agentOf(entry), options.agent)) continue;
    total += 1;
  }
  return total;
}

/** `2h ago`, `3d ago` — a relative stamp reads faster than an absolute one in a list. */
export function relativeTime(updatedAt: number, now = Date.now()): string {
  if (!updatedAt) return '      ?';
  const seconds = Math.max(0, Math.round((now - updatedAt) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

/** Truncate in the MIDDLE: the tail of a directory is what tells two of them apart. */
export function truncateMiddle(text: string, width: number): string {
  if (width <= 1) return '…'.slice(0, width);
  if (text.length <= width) return text;
  if (width <= 3) return `${text.slice(0, width - 1)}…`;
  const keep = width - 1;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

export interface RenderOptions {
  /** Terminal width, default 100. */
  width?: number;
  now?: number;
}

/** The table. One row per session, columns identical to the header. */
export function renderSessions(rows: SessionRow[], options: RenderOptions = {}): string {
  const width = Math.max(60, options.width ?? 100);
  const now = options.now ?? Date.now();
  const home = process.env['HOME'] ?? '';
  const short = (path: string | undefined): string => {
    if (!path) return '-';
    // `~` is what a person types; the full path only adds noise to every row.
    return home && path.startsWith(home) ? `~${path.slice(home.length)}` : path;
  };
  // Column widths: the id and the relative time are fixed-width, so the title takes the
  // slack and the directory the rest. Titles are cut before directories, because a title
  // is the part a person can reconstruct from the directory + the time.
  // Two stamps: when the conversation started, and when it was last advanced. They are
  // different facts — a session created three days ago and used a minute ago is the
  // common case — and only the second is what `-c` ranks by.
  const when = 9;
  // The session id is NEVER truncated: it is the one value a person copies out of this
  // table (`-s <id>`), and an abbreviated id cannot be pasted anywhere. Measured on 197
  // real rows: 13 to 47 characters, and only the `ses_acp_session<uuid>` shape reaches the
  // long end.
  const id = Math.max(13, ...rows.map((row) => row.id.length));
  // The id is fixed and can be 47 wide, so on a narrow terminal something has to give.
  // The directory yields first (its tail still identifies it), then the title; both keep
  // a floor, and a terminal narrower than the floor simply wraps.
  const fixed = when * 2 + id + 26 + 5;
  const slack = width - fixed;
  const dir = Math.max(16, Math.min(36, Math.floor(slack * 0.5)));
  // The agent is a bounded column: a profile-style command is the longest we see, and
  // letting it size itself would push the title — the part a person reads — off the right
  // edge. Everything left over belongs to the title.
  const agent = 26;
  const title = Math.max(10, width - fixed - dir);
  const lines: string[] = [];
  // The title is last and takes the slack: it is the column a person reads first, and the
  // one that benefits from whatever the terminal has left over.
  lines.push(
    [
      'CREATED'.padEnd(when),
      'UPDATED'.padEnd(when),
      'SESSION'.padEnd(id),
      'DIRECTORY'.padEnd(dir),
      'AGENT'.padEnd(agent),
      'TITLE',
    ].join(' '),
  );
  for (const row of rows) {
    lines.push(
      [
        // Rows written before the field existed have no creation time and get a blank:
        // filling it from `updatedAt` would claim something nobody measured. New sessions
        // are stamped from now on (see `SessionMap.remember`).
        (row.createdAt !== undefined ? relativeTime(row.createdAt, now) : '-').padEnd(when),
        relativeTime(row.updatedAt, now).padEnd(when),
        row.id.padEnd(id),
        truncateMiddle(short(row.directory), dir).padEnd(dir),
        truncateMiddle(row.agent ?? '-', agent).padEnd(agent),
        truncateMiddle(row.title ?? '-', title),
      ].join(' '),
    );
  }
  return lines.join('\n');
}

export interface RemoteSessionEntry {
  sessionId: string;
  cwd?: string;
  title?: string;
  updatedAt?: string | null;
}

export interface SessionSyncOptions {
  map: SessionMap;
  agent: AgentBinding;
  directory: string;
  sessions: ReadonlyArray<RemoteSessionEntry>;
  dryRun?: boolean;
  match?: RegExp;
  exclude?: RegExp;
  limit?: number;
  now?: number;
}

export type SessionSyncStatus = 'imported' | 'updated' | 'unchanged' | 'skipped';

export interface SessionSyncItem {
  status: SessionSyncStatus;
  reason?: 'invalid' | 'untitled' | 'directory' | 'unmatched' | 'excluded' | 'limit' | 'deleted' | 'collision';
  id?: string;
  acpSessionId: string;
  directory: string;
  title?: string;
  updatedAt?: number;
}

export interface SessionSyncResult {
  directory: string;
  agent: string;
  dryRun: boolean;
  imported: number;
  updated: number;
  unchanged: number;
  skipped: number;
  total: number;
  entries: SessionSyncItem[];
}

function testRegex(pattern: RegExp, value: string): boolean {
  if (pattern.global || pattern.sticky) pattern.lastIndex = 0;
  return pattern.test(value);
}

function parseRemoteUpdatedAt(value: string | null | undefined): number | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function findExistingEntry(
  entries: ReadonlyArray<[string, SessionMapEntry]>,
  agentKey: string,
  acpSessionId: string,
  directory: string,
): [string, SessionMapEntry] | undefined {
  const targetDir = canonicalDirectory(directory);
  let fallback: [string, SessionMapEntry] | undefined;
  for (const pair of entries) {
    const [visibleId, entry] = pair;
    if (!visibleId.startsWith('ses_')) continue;
    if (entry.acpSessionId !== acpSessionId) continue;
    if (!entry.agent || agentBindingKey(entry.agent) !== agentKey) continue;
    if (entry.directory !== undefined && canonicalDirectory(entry.directory) === targetDir) return pair;
    if (entry.directory === undefined && fallback === undefined) fallback = pair;
  }
  return fallback;
}

/**
 * Sync remote `session/list` entries into `SessionMap`.
 *
 * Pure over the provided `sessions` list so tests do not need a spawned agent.
 * Skips untitled entries (preventing empty agent shells from polluting the map),
 * deduplicates remote entries before `--limit`, preserves existing titles and `updatedAt`
 * timestamps (never disturbing `-c` ranking; undated new rows use `updatedAt: 0`), and
 * skips rows whose visible id or scoped `(agent, directory, acpSessionId)` alias has an
 * active tombstone at least as new as any existing entry.
 */
export function syncSessions(options: SessionSyncOptions): SessionSyncResult {
  const { map, agent, directory, sessions, dryRun = false, match, exclude, limit } = options;
  const now = options.now ?? Date.now();
  const baseDirectory = canonicalDirectory(directory);
  const agentKey = agentBindingKey(agent);
  const agentLabel = agentBindingLabel(agent);
  const existingEntries = map.entries();
  const items: SessionSyncItem[] = [];
  const deduped = new Map<
    string,
    {
      acpSessionId: string;
      directory: string;
      title: string;
      updatedAt?: number;
    }
  >();

  for (const remote of sessions) {
    const acpSessionId = typeof remote.sessionId === 'string' ? remote.sessionId.trim() : '';
    const entryDir =
      typeof remote.cwd === 'string' && remote.cwd.trim()
        ? canonicalDirectory(remote.cwd.trim())
        : baseDirectory;
    if (!acpSessionId) {
      items.push({ status: 'skipped', reason: 'invalid', acpSessionId: '', directory: entryDir });
      continue;
    }
    if (entryDir !== baseDirectory) {
      items.push({
        status: 'skipped',
        reason: 'directory',
        acpSessionId,
        directory: entryDir,
        ...(typeof remote.title === 'string' && remote.title.trim() ? { title: remote.title.trim() } : {}),
      });
      continue;
    }
    const title = typeof remote.title === 'string' ? remote.title.trim() : '';
    if (!title) {
      items.push({ status: 'skipped', reason: 'untitled', acpSessionId, directory: entryDir });
      continue;
    }
    if (match && !testRegex(match, title)) {
      items.push({ status: 'skipped', reason: 'unmatched', acpSessionId, directory: entryDir, title });
      continue;
    }
    if (exclude && testRegex(exclude, title)) {
      items.push({ status: 'skipped', reason: 'excluded', acpSessionId, directory: entryDir, title });
      continue;
    }
    const updatedAt = parseRemoteUpdatedAt(remote.updatedAt);
    const dedupeKey = `${acpSessionId}\0${entryDir}`;
    const prev = deduped.get(dedupeKey);
    if (!prev || (updatedAt ?? 0) > (prev.updatedAt ?? 0)) {
      deduped.set(dedupeKey, { acpSessionId, directory: entryDir, title, updatedAt });
    }
  }

  const candidates = [...deduped.values()];
  candidates.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.acpSessionId.localeCompare(b.acpSessionId));
  const selected = limit !== undefined && limit > 0 ? candidates.slice(0, limit) : candidates;
  const deferred = limit !== undefined && limit > 0 ? candidates.slice(limit) : [];
  for (const c of deferred) {
    items.push({
      status: 'skipped',
      reason: 'limit',
      acpSessionId: c.acpSessionId,
      directory: c.directory,
      title: c.title,
      ...(c.updatedAt !== undefined ? { updatedAt: c.updatedAt } : {}),
    });
  }

  let imported = 0;
  let updated = 0;
  let unchanged = 0;
  const claimedVisibleIds = new Set(existingEntries.map(([id]) => id));

  for (const c of selected) {
    const existing = findExistingEntry(existingEntries, agentKey, c.acpSessionId, c.directory);
    const alias = importedVisibleId(agent, c.directory, c.acpSessionId);
    if (existing) {
      const [visibleId, entry] = existing;
      if (
        map.isTombstoned(visibleId, now, entry.updatedAt) ||
        map.isTombstoned(alias, now, entry.updatedAt)
      ) {
        items.push({
          status: 'skipped',
          reason: 'deleted',
          id: visibleId,
          acpSessionId: c.acpSessionId,
          directory: c.directory,
          title: c.title,
          ...(c.updatedAt !== undefined ? { updatedAt: c.updatedAt } : {}),
        });
        continue;
      }
      if (!entry.title && c.title) {
        if (!dryRun) {
          map.rememberImported(visibleId, {
            acpSessionId: c.acpSessionId,
            directory: entry.directory ?? c.directory,
            title: c.title,
            agent,
            updatedAt: entry.updatedAt,
          });
        }
        updated += 1;
        items.push({
          status: 'updated',
          id: visibleId,
          acpSessionId: c.acpSessionId,
          directory: entry.directory ?? c.directory,
          title: c.title,
          updatedAt: entry.updatedAt,
        });
      } else {
        unchanged += 1;
        items.push({
          status: 'unchanged',
          id: visibleId,
          acpSessionId: c.acpSessionId,
          directory: entry.directory ?? c.directory,
          title: entry.title ?? c.title,
          updatedAt: entry.updatedAt,
        });
      }
      continue;
    }

    // ★ `importedVisibleId` ends in an 8-hex (32-bit) hash, so a collision between two different
    // sessions is astronomically unlikely — but if it happens, NEVER clobber the occupant. Skip
    // this remote row and say why (a silent refusal inside `rememberImported` would still be
    // counted as "imported"). `claimedVisibleIds` is seeded with every existing map id and tracks
    // aliases claimed earlier in this batch, so it catches both existing-map and same-batch
    // collisions before checking tombstones.
    if (claimedVisibleIds.has(alias)) {
      items.push({
        status: 'skipped',
        reason: 'collision',
        id: alias,
        acpSessionId: c.acpSessionId,
        directory: c.directory,
        title: c.title,
        ...(c.updatedAt !== undefined ? { updatedAt: c.updatedAt } : {}),
      });
      continue;
    }
    if (map.isTombstoned(alias, now)) {
      items.push({
        status: 'skipped',
        reason: 'deleted',
        id: alias,
        acpSessionId: c.acpSessionId,
        directory: c.directory,
        title: c.title,
        ...(c.updatedAt !== undefined ? { updatedAt: c.updatedAt } : {}),
      });
      continue;
    }
    // Use 0 (unknown) rather than `now` when the agent omitted updatedAt, so undated old
    // conversations never jump ahead of actively used sessions in `-c` / `/resume`.
    const stamp = c.updatedAt ?? 0;
    claimedVisibleIds.add(alias);
    if (!dryRun) {
      map.rememberImported(alias, {
        acpSessionId: c.acpSessionId,
        directory: c.directory,
        title: c.title,
        agent,
        updatedAt: stamp,
      });
    }
    imported += 1;
    items.push({
      status: 'imported',
      id: alias,
      acpSessionId: c.acpSessionId,
      directory: c.directory,
      title: c.title,
      updatedAt: stamp,
    });
  }

  const skipped = items.filter((item) => item.status === 'skipped').length;
  return {
    directory: baseDirectory,
    agent: agentLabel,
    dryRun,
    imported,
    updated,
    unchanged,
    skipped,
    total: sessions.length,
    entries: items,
  };
}

export function renderSyncResult(result: SessionSyncResult, options: RenderOptions = {}): string {
  const now = options.now ?? Date.now();
  const lines: string[] = [];
  const prefix = result.dryRun ? 'dry run: ' : '';
  lines.push(
    `  ${prefix}imported ${result.imported}, updated ${result.updated}, unchanged ${result.unchanged}, skipped ${result.skipped} (of ${result.total} listed by ${result.agent})`,
  );
  for (const item of result.entries) {
    if (item.status === 'unchanged') continue;
    const tag = item.status === 'skipped' ? `skip:${item.reason ?? 'other'}` : item.status;
    const id = item.id ?? item.acpSessionId;
    const when = item.updatedAt ? `  ${relativeTime(item.updatedAt, now).trim()}` : '';
    const title = item.title ? truncateMiddle(item.title, 60) : '-';
    lines.push(`    ${tag.padEnd(14)} ${id}${when}  ${title}`);
  }
  return lines.join('\n');
}
