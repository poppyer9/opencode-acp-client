import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  countSessions,
  DEFAULT_PAGE,
  importedVisibleId,
  listSessions,
  matchesAgent,
  matchesDirectory,
  relativeTime,
  renderSessions,
  renderSyncResult,
  syncSessions,
  truncateMiddle,
} from '../src/sessions-command.js';
import { SessionMap, type SessionMapEntry } from '../src/session-map.js';

/** The listing only reads `entries()`, so the map can be a stub. */
const fakeMap = (rows: Record<string, Partial<SessionMapEntry>>): SessionMap =>
  ({
    entries: () =>
      Object.entries(rows).map(([id, entry]) => [
        id,
        { acpSessionId: `acp-${id}`, updatedAt: 0, ...entry } as SessionMapEntry,
      ]),
  }) as unknown as SessionMap;

describe('the sessions list', () => {
  const map = fakeMap({
    ses_old: { directory: '/w/a', title: 'older', updatedAt: 1_000, agent: { command: 'dsh', args: ['--profile', 'acp'] } },
    ses_new: { directory: '/w/b', title: 'newer', updatedAt: 3_000 },
    ses_mid: { directory: '/w/others', updatedAt: 2_000 },
  });

  it('lists newest first, whatever order the file is in', () => {
    expect(listSessions(map).map((row) => row.id)).toEqual(['ses_new', 'ses_mid', 'ses_old']);
  });

  it('pages with limit and offset, and counts the whole map', () => {
    expect(listSessions(map, { limit: 2, offset: 1 }).map((row) => row.id)).toEqual(['ses_mid', 'ses_old']);
    expect(countSessions(map)).toBe(3);
    expect(DEFAULT_PAGE).toBeGreaterThan(0);
  });

  it('filters by directory, and the count follows the filter', () => {
    // A bare word is a fragment; a path is compared whole (see `matchesDirectory`).
    expect(listSessions(map, { directory: 'a' }).map((row) => row.id)).toEqual(['ses_old']);
    expect(countSessions(map, { directory: 'a' })).toBe(1);
    expect(listSessions(map, { directory: '/w/a' }).map((row) => row.id)).toEqual(['ses_old']);
    expect(listSessions(map, { directory: '/w' })).toEqual([]);
  });

  it('names the agent from the command that created the session', () => {
    const [newest] = listSessions(map);
    expect(newest?.agent).toBeUndefined(); // the entry carried no binding
    const old = listSessions(map).find((row) => row.id === 'ses_old');
    expect(old?.agent).toBe('dsh --profile acp');
  });
});

describe('the sessions table', () => {
  it('puts the bounded agent column before the title, which takes the rest', () => {
    const text = renderSessions(
      [
        {
          id: 'ses_abcdefgh12345678',
          acpSessionId: 'x',
          directory: '/Users/x/projects/thing',
          title: 'a title',
          agent: 'dsh --profile acp',
          updatedAt: 0,
        },
      ],
      { width: 120, now: 60_000 },
    );
    const [header, row] = text.split('\n');
    // Two stamps, then the agent BEFORE the title: the title is what a person reads, so
    // it gets the slack and the agent column is capped.
    // The session id is shown in full (people copy it for `-s`), and the title is last
    // so it takes whatever the terminal has left over.
    expect(header).toMatch(/^CREATED\s+UPDATED\s+SESSION\s+DIRECTORY\s+AGENT\s+TITLE$/);
    // 12 columns, middle-truncated: the head and the tail both survive.
    expect(row).toContain('ses_abcdefgh12345678');
    expect(row).toContain('dsh --profile acp');
    expect(row).toContain('a title');
  });

  it('leaves the creation column blank rather than inventing one', () => {
    const text = renderSessions(
      [{ id: 'ses_a', acpSessionId: 'x', directory: '/w', updatedAt: 1_000, agent: 'a' }],
      { width: 120, now: 121_000 },
    );
    const row = text.split('\n')[1]!;
    // Rows written before the field existed have no creation time. Deriving one from
    // `updatedAt` would claim something nobody measured, so the cell stays empty.
    expect(row.startsWith('-')).toBe(true);
    expect(row).toContain('2m ago');
  });

  it('cuts a long path in the middle, because its tail is what identifies it', () => {
    expect(truncateMiddle('/Users/x/very/long/path/webapp', 20)).toMatch(/^\/Users.*webapp$/);
    expect(truncateMiddle('short', 20)).toBe('short');
  });

  it('stamps times relatively, and never invents one', () => {
    const now = 100_000_000;
    expect(relativeTime(now - 30_000, now)).toBe('30s ago');
    expect(relativeTime(now - 5 * 60_000, now)).toBe('5m ago');
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe('3h ago');
    expect(relativeTime(now - 2 * 86_400_000, now)).toBe('2d ago');
    // An entry written before `updatedAt` existed sorts last and says so.
    expect(relativeTime(0, now)).toBe('      ?');
  });
});

describe('the directory and agent filters', () => {
  // Windows sets USERPROFILE, not HOME (measured in CI).
  const home = process.env['HOME'] ?? process.env['USERPROFILE'] ?? '/Users/x';
  const sessionDirectory = `${home}/projects/webapp`;

  it('accepts an absolute path, a ~ path, and a path relative to where we run', () => {
    expect(matchesDirectory(sessionDirectory, sessionDirectory)).toBe(true);
    expect(matchesDirectory(sessionDirectory, `~${sessionDirectory.slice(home.length)}`)).toBe(true);
    // A bare relative name resolves against the CURRENT directory, so it only matches when
    // the session lives there — that is what "relative" has to mean.
    expect(matchesDirectory(sessionDirectory, '.')).toBe(false);
  });

  it('takes a bare word as a fragment, which is how people actually type it', () => {
    expect(matchesDirectory(sessionDirectory, 'webapp')).toBe(true);
    expect(matchesDirectory(sessionDirectory, 'Webapp')).toBe(true);
    expect(matchesDirectory(sessionDirectory, 'other')).toBe(false);
  });

  it('does NOT treat a path-shaped query as a fragment', () => {
    // `a/b` must not match `/x/a/bc`: once a query has a separator it is a path, and a
    // path is compared whole.
    expect(matchesDirectory('/x/a/bc', 'a/b')).toBe(false);
    expect(matchesDirectory('/x/a/bc', '/x/a/bc')).toBe(true);
  });

  it('ignores the filter when nothing was asked for', () => {
    expect(matchesDirectory('/anything', '')).toBe(true);
    expect(matchesAgent('dsh --profile acp', '')).toBe(true);
  });

  it('matches the agent exactly, not by a fragment', () => {
    // ★ This used to accept a fragment (`my-profile` finding `dsh --profile my-profile`). It was
    // removed because the same rule made `acp` match `kimi acp`, `qwen --acp` and
    // `dsh --profile acp` at once, with no way to tell which rows had been asked for. `grep` does
    // partial matching better, and says what it matched.
    expect(matchesAgent('dsh --profile my-profile', 'dsh --profile my-profile')).toBe(true);
    expect(matchesAgent('dsh --profile my-profile', 'my-profile')).toBe(false);
    expect(matchesAgent('kimi acp', 'acp')).toBe(false);
    expect(matchesAgent('dsh --profile my-profile', 'opencode')).toBe(false);
    // A session with no recorded agent never matches a filter.
    expect(matchesAgent(undefined, 'dsh')).toBe(false);
  });

  it('normalises whitespace, because a hand-typed filter may not match argv', () => {
    expect(matchesAgent('kimi acp', 'kimi   acp')).toBe(true);
    expect(matchesAgent('kimi acp', '  kimi acp  ')).toBe(true);
  });
});

describe('syncing remote sessions into the map', () => {
  const sample = { command: 'sample-agent', args: ['acp'] };
  const other = { command: 'dsh', args: ['--profile', 'acp'] };
  const now = Date.parse('2026-12-30T10:00:00Z');
  const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

  const inMemoryMap = (
    rows: Record<string, SessionMapEntry> = {},
    tombstones: string[] = [],
    tombstoneAt = now,
  ) => {
    const data = new Map(Object.entries(rows));
    const dead = new Map(tombstones.map((id) => [id, tombstoneAt]));
    return {
      entries: () => [...data.entries()],
      isTombstoned: (id: string, at = now) => {
        const ts = dead.get(id);
        return ts !== undefined && ts >= at - TOMBSTONE_TTL_MS;
      },
      rememberImported: (
        visibleId: string,
        input: {
          acpSessionId: string;
          directory?: string;
          title?: string;
          agent: { command: string; args: string[] };
          updatedAt: number;
        },
      ) => {
        const existing = data.get(visibleId);
        if (existing) {
          if (existing.acpSessionId !== input.acpSessionId) return;
          if (
            existing.agent &&
            (existing.agent.command !== input.agent.command ||
              JSON.stringify(existing.agent.args) !== JSON.stringify(input.agent.args))
          ) {
            return;
          }
          if (!existing.title && input.title) existing.title = input.title;
          return;
        }
        data.set(visibleId, {
          acpSessionId: input.acpSessionId,
          ...(input.directory ? { directory: input.directory } : {}),
          ...(input.title ? { title: input.title } : {}),
          agent: input.agent,
          updatedAt: input.updatedAt,
        });
      },
      data,
    };
  };

  it('mints deterministic, collision-free visible aliases per agent, directory, and session id', () => {
    const a = importedVisibleId(sample, '/w', 'main');
    const b = importedVisibleId(sample, '/w', 'main');
    const c = importedVisibleId(other, '/w', 'main');
    const d = importedVisibleId(sample, '/other', 'main');
    expect(a).toMatch(/^ses_acp_main_[0-9a-f]{8}$/);
    expect(a).toBe(b);
    expect(c).not.toBe(a);
    expect(d).not.toBe(a);
  });

  it('imports titled remote sessions newest-first with agent timestamps and skips untitled/filtered ones', () => {
    const mem = inMemoryMap();
    const res = syncSessions({
      map: mem as unknown as SessionMap,
      agent: sample,
      directory: '/w',
      now,
      exclude: /careful implementer/i,
      sessions: [
        { sessionId: 'old', cwd: '/w', title: 'Old side chat', updatedAt: '2026-12-01T00:00:00Z' },
        { sessionId: 'main', cwd: '/w', title: 'main chat', updatedAt: '2026-12-29T00:00:00Z' },
        { sessionId: 'noise', cwd: '/w', title: 'You are a careful implementer.', updatedAt: '2026-12-30T00:00:00Z' },
        { sessionId: 'blank', cwd: '/w', title: '   ', updatedAt: '2026-12-30T00:00:00Z' },
      ],
    });
    expect(res.imported).toBe(2);
    expect(res.updated).toBe(0);
    expect(res.unchanged).toBe(0);
    expect(res.skipped).toBe(2);
    expect(mem.data.size).toBe(2);
    const mainRow = [...mem.data.values()].find((r) => r.acpSessionId === 'main')!;
    expect(mainRow.updatedAt).toBe(Date.parse('2026-12-29T00:00:00Z'));
    expect(mainRow.createdAt).toBeUndefined();
    expect(renderSyncResult(res)).toContain('imported 2');
  });

  it('supports --match, --limit, and --dry-run without mutating the map', () => {
    const mem = inMemoryMap();
    const res = syncSessions({
      map: mem as unknown as SessionMap,
      agent: sample,
      directory: '/w',
      now,
      dryRun: true,
      match: /chat/gi,
      limit: 1,
      sessions: [
        { sessionId: 's1', cwd: '/w', title: 'Older chat', updatedAt: '2026-12-10T00:00:00Z' },
        { sessionId: 's2', cwd: '/w', title: 'Newer chat', updatedAt: '2026-12-20T00:00:00Z' },
        { sessionId: 's3', cwd: '/w', title: 'Unrelated note', updatedAt: '2026-12-25T00:00:00Z' },
      ],
    });
    expect(res.dryRun).toBe(true);
    expect(res.imported).toBe(1);
    expect(res.entries.find((e) => e.status === 'imported')?.acpSessionId).toBe('s2');
    expect(mem.data.size).toBe(0);
    expect(renderSyncResult(res)).toContain('dry run');
  });

  it('skips entries from other directories even when the agent ignores cwd filtering', () => {
    const mem = inMemoryMap();
    const res = syncSessions({
      map: mem as unknown as SessionMap,
      agent: sample,
      directory: '/w',
      now,
      sessions: [
        { sessionId: 'mine', cwd: '/w', title: 'In workspace', updatedAt: '2026-12-29T00:00:00Z' },
        { sessionId: 'other', cwd: '/elsewhere', title: 'Other workspace', updatedAt: '2026-12-30T00:00:00Z' },
      ],
    });
    expect(res.imported).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.entries.find((e) => e.acpSessionId === 'other')?.reason).toBe('directory');
  });

  it('reuses existing visible ids for the same agent, ignores other agents with the same id, and skips tombstones', () => {
    const tombId = importedVisibleId(sample, '/w', 'deleted-side');
    const mem = inMemoryMap(
      {
        ses_existing: {
          acpSessionId: 'main',
          directory: '/w',
          title: 'My renamed main',
          agent: sample,
          updatedAt: 1000,
        },
        ses_untitled: {
          acpSessionId: 'side-1',
          directory: '/w',
          agent: sample,
          updatedAt: 2000,
        },
        ses_other_agent: {
          acpSessionId: 'side-2',
          directory: '/w',
          title: 'Other agent chat',
          agent: other,
          updatedAt: 3000,
        },
      },
      [tombId],
    );
    const res = syncSessions({
      map: mem as unknown as SessionMap,
      agent: sample,
      directory: '/w',
      now,
      sessions: [
        { sessionId: 'main', cwd: '/w', title: 'main chat', updatedAt: '2026-12-29T00:00:00Z' },
        { sessionId: 'side-1', cwd: '/w', title: 'Backfilled title', updatedAt: '2026-12-28T00:00:00Z' },
        { sessionId: 'side-2', cwd: '/w', title: 'Sample side 2', updatedAt: '2026-12-27T00:00:00Z' },
        { sessionId: 'deleted-side', cwd: '/w', title: 'Old deleted', updatedAt: '2026-12-26T00:00:00Z' },
      ],
    });
    expect(res.unchanged).toBe(1);
    expect(res.updated).toBe(1);
    expect(res.imported).toBe(1);
    expect(res.skipped).toBe(1);
    expect(mem.data.get('ses_existing')?.title).toBe('My renamed main');
    expect(mem.data.get('ses_existing')?.updatedAt).toBe(1000);
    expect(mem.data.get('ses_untitled')?.title).toBe('Backfilled title');
    expect(mem.data.get('ses_untitled')?.updatedAt).toBe(2000);
    expect(mem.data.has(importedVisibleId(sample, '/w', 'side-2'))).toBe(true);
    expect(mem.data.has(tombId)).toBe(false);
  });

  it('skips an alias collision without overwriting the occupant or counting it as imported', () => {
    // The deterministic alias ends in an 8-hex hash; pin what happens if it ever lands on a row
    // that belongs to a different session: the occupant keeps its row, the incoming session is
    // reported as skipped (not silently "imported"), and the summary names the reason.
    const alias = importedVisibleId(sample, '/w', 'incoming');
    const mem = inMemoryMap({
      [alias]: {
        acpSessionId: 'occupant',
        directory: '/w',
        title: 'Occupant row',
        agent: sample,
        updatedAt: 5000,
      },
    });
    const res = syncSessions({
      map: mem as unknown as SessionMap,
      agent: sample,
      directory: '/w',
      now,
      sessions: [{ sessionId: 'incoming', cwd: '/w', title: 'Incoming chat', updatedAt: '2026-12-29T00:00:00Z' }],
    });
    expect(res.imported).toBe(0);
    expect(res.skipped).toBe(1);
    const item = res.entries.find((entry) => entry.acpSessionId === 'incoming');
    expect(item?.status).toBe('skipped');
    expect(item?.reason).toBe('collision');
    expect(mem.data.get(alias)?.acpSessionId).toBe('occupant');
    expect(renderSyncResult(res)).toContain('skip:collision');
  });

  it('deduplicates duplicate remote ids before limit, uses updatedAt 0 for undated rows, and normalises trailing slashes', () => {
    const mem = inMemoryMap({
      ses_trail: {
        acpSessionId: 'existing-1',
        directory: '/w',
        title: 'Existing',
        agent: sample,
        updatedAt: 5000,
      },
    });
    expect(importedVisibleId(sample, '/w/', 'same')).toBe(importedVisibleId(sample, '/w', 'same'));
    const res = syncSessions({
      map: mem as unknown as SessionMap,
      agent: sample,
      directory: '/w/',
      now,
      limit: 2,
      sessions: [
        { sessionId: 'dup', cwd: '/w/', title: 'Dup older', updatedAt: '2026-12-01T00:00:00Z' },
        { sessionId: 'dup', cwd: '/w', title: 'Dup newer', updatedAt: '2026-12-20T00:00:00Z' },
        { sessionId: 'existing-1', cwd: '/w/', title: 'Existing remote', updatedAt: '2026-12-10T00:00:00Z' },
        { sessionId: 'undated', cwd: '/w', title: 'No timestamp' },
      ],
    });
    expect(res.imported).toBe(1);
    expect(res.unchanged).toBe(1);
    expect(res.skipped).toBe(1);
    expect(res.entries.find((e) => e.acpSessionId === 'dup')?.title).toBe('Dup newer');
    expect(res.entries.find((e) => e.acpSessionId === 'undated')?.reason).toBe('limit');

    const mem2 = inMemoryMap();
    const res2 = syncSessions({
      map: mem2 as unknown as SessionMap,
      agent: sample,
      directory: '/w',
      now,
      sessions: [{ sessionId: 'undated', cwd: '/w', title: 'Undated chat' }],
    });
    expect(res2.imported).toBe(1);
    expect([...mem2.data.values()][0]?.updatedAt).toBe(0);
  });

  it('scopes deleted tombstones to (agent, directory, acpSessionId) without poisoning other agents or directories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-sync-scope-'));
    const prev = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = join(dir, 'sessions.json');
    try {
      const agentA = { command: 'agent-a', args: ['acp'] };
      const agentB = { command: 'agent-b', args: ['acp'] };
      const deletedAlias = importedVisibleId(agentA, '/w1', 'shared-1');

      const map = new SessionMap(() => {});
      map.remember('ses_a1', 'shared-1', '/w1', 'Agent A chat', agentA, true);
      map.remember('ses_b1', 'shared-1', '/w1', undefined, agentB, true);
      map.remember('ses_a2', 'shared-1', '/w2', 'Agent A w2', agentA, true);
      // Simulate TUI delete for (agentA, /w1, shared-1): forgets visible id, raw id, and scoped alias.
      map.forget('ses_a1', 'shared-1', deletedAlias);
      map.flush();

      const reloaded = new SessionMap(() => {});
      // Same (agentA, /w1, shared-1) must be skipped as deleted.
      const resA1 = syncSessions({
        map: reloaded,
        agent: agentA,
        directory: '/w1',
        sessions: [{ sessionId: 'shared-1', cwd: '/w1', title: 'Agent A chat', updatedAt: '2026-12-29T00:00:00Z' }],
      });
      expect(resA1.imported).toBe(0);
      expect(resA1.skipped).toBe(1);
      expect(resA1.entries[0]?.reason).toBe('deleted');

      // Different agent (agentB, /w1, shared-1) must still backfill its title.
      const resB1 = syncSessions({
        map: reloaded,
        agent: agentB,
        directory: '/w1',
        sessions: [{ sessionId: 'shared-1', cwd: '/w1', title: 'Agent B live chat', updatedAt: '2026-12-29T00:00:00Z' }],
      });
      expect(resB1.updated).toBe(1);
      expect(resB1.skipped).toBe(0);

      // Different directory (agentA, /w2, shared-1) must remain unchanged (not deleted).
      const resA2 = syncSessions({
        map: reloaded,
        agent: agentA,
        directory: '/w2',
        sessions: [{ sessionId: 'shared-1', cwd: '/w2', title: 'Agent A w2', updatedAt: '2026-12-29T00:00:00Z' }],
      });
      expect(resA2.unchanged).toBe(1);
      expect(resA2.skipped).toBe(0);
    } finally {
      if (prev === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('skips an existing entry when its visible id or scoped alias has a newer tombstone, but allows re-opened live entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-sync-fresh-'));
    const prev = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = join(dir, 'sessions.json');
    try {
      const aliasStale = importedVisibleId(sample, '/w', 'acp-stale');
      const aliasReopened = importedVisibleId(sample, '/w', 'acp-reopened');
      // 1) Existing untitled entry whose scoped alias tombstone is >= entry.updatedAt -> skip:deleted.
      writeFileSync(
        join(dir, 'sessions.json'),
        JSON.stringify({
          ses_stale: {
            acpSessionId: 'acp-stale',
            directory: '/w',
            agent: sample,
            updatedAt: now - 5_000,
          },
          __tombstones: {
            [aliasStale]: now - 1_000,
          },
        }),
      );
      const map1 = new SessionMap(() => {});
      const res1 = syncSessions({
        map: map1,
        agent: sample,
        directory: '/w',
        now,
        sessions: [{ sessionId: 'acp-stale', cwd: '/w', title: 'Deleted remotely', updatedAt: '2026-12-29T00:00:00Z' }],
      });
      expect(res1.updated).toBe(0);
      expect(res1.skipped).toBe(1);
      expect(res1.entries[0]?.reason).toBe('deleted');
      expect(map1.entries().find(([id]) => id === 'ses_stale')?.[1].title).toBeUndefined();

      // 2) Session deleted then re-opened via remember() under a new visible id -> updated, not deleted.
      const map2 = new SessionMap(() => {});
      map2.remember('ses_old', 'acp-reopened', '/w', 'Old', sample, true);
      map2.forget('ses_old', 'acp-reopened', aliasReopened);
      map2.flush();
      map2.remember('ses_new', 'acp-reopened', '/w', undefined, sample, true);
      map2.flush();

      const reloaded = new SessionMap(() => {});
      const res2 = syncSessions({
        map: reloaded,
        agent: sample,
        directory: '/w',
        sessions: [{ sessionId: 'acp-reopened', cwd: '/w', title: 'Recovered Title', updatedAt: '2026-12-29T00:00:00Z' }],
      });
      expect(res2.updated).toBe(1);
      expect(res2.skipped).toBe(0);
      expect(reloaded.entries().find(([id]) => id === 'ses_new')?.[1].title).toBe('Recovered Title');
    } finally {
      if (prev === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports collision rather than deleted when a live occupant holds the alias alongside an older tombstone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-sync-col-'));
    const prev = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = join(dir, 'sessions.json');
    try {
      const alias = importedVisibleId(sample, '/w', 'incoming');
      writeFileSync(
        join(dir, 'sessions.json'),
        JSON.stringify({
          [alias]: {
            acpSessionId: 'occupant',
            directory: '/w',
            title: 'Live occupant',
            agent: sample,
            updatedAt: now - 1_000,
          },
          __tombstones: {
            [alias]: now - 5_000,
          },
        }),
      );
      const map = new SessionMap(() => {});
      const res = syncSessions({
        map,
        agent: sample,
        directory: '/w',
        now,
        sessions: [{ sessionId: 'incoming', cwd: '/w', title: 'Incoming', updatedAt: '2026-12-29T00:00:00Z' }],
      });
      expect(res.imported).toBe(0);
      expect(res.skipped).toBe(1);
      expect(res.entries[0]?.reason).toBe('collision');
    } finally {
      if (prev === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
