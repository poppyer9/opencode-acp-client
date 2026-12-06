/**
 * Scenario-engine assertions: session map, restore/load/resume, -c continue, session/list discovery, /cd, titles, export/rename/reload, pagination, and multi-tab hydration.
 *
 * These drive the **real** stack — the bridge spawns the fake agent over stdio,
 * the assertions read the HTTP surface the TUI reads — so a green run here means
 * the client behaved, not that the agent echoed what it was told.
 */
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { BridgeServer, canonicalPath, derivedTitle, markTitle, projectIdFor } from '../src/server.js';
import { resolveSessionId } from '../src/index.js';
import { removeDirSync } from './remove-dir.js';
import {
  createScenarioHarness,
  FAKE_AGENT,
  collectSse,
  createSession,
  messages,
  runTurn,
  sameDir,
  sseDuring,
  until,
  waitForCondition,
  waitForFallbackSession,
} from './helpers/scenario-harness.js';

const {
  servers,
  logs,
  deferredRemovals,
  start,
  startLaunched,
  cleanup,
  cleanupScripts,
} = createScenarioHarness();

afterAll(cleanupScripts);
afterEach(cleanup);

describe('paging a transcript the client keeps asking for', () => {
  it('lets a repeated request for the same cursor succeed after a bad one', async () => {
    const url = await start('rich-turn', { FAKE_ACP_REPLY: 'paged reply' });
    const session = await createSession(url);
    for (const text of ['one', 'two', 'three']) await runTurn(url, session, text);

    // The official suite has a case for this (`cli/tui/session-history.test.ts:33`, "releases the
    // history load after a failed request"): a page that failed must not poison the next request
    // for the same cursor. That test drives the client's own retry gate, so what it constrains
    // here is that the server side stays usable across a failure — the route must not remember a
    // broken attempt, hold a lock, or advance a cursor of its own.
    const first = (await (await fetch(`${url}/api/session/${session}/message?limit=2`)).json()) as {
      data: Array<{ id: string }>;
      cursor: { next: string | null };
    };
    const cursor = first.cursor.next;
    expect(cursor).toBeTruthy();

    // A request the client could not have meant — measured, the route answers 200 and treats it as
    // "start from the top" rather than failing. That is the honest reading of "a failed request
    // must not poison the next one": this route cannot fail on a cursor, so there is nothing to
    // leak into the next attempt.
    const nonsense = await fetch(`${url}/api/session/${session}/message?limit=2&cursor=%00%00nonsense`);
    expect(nonsense.status).toBe(200);
    const nonsensePage = (await nonsense.json()) as { data: unknown[] };
    expect(nonsensePage.data.length).toBeGreaterThan(0);

    // A cursor past the end is a clean empty page with no continuation, not an error.
    const past = (await (
      await fetch(`${url}/api/session/${session}/message?limit=2&cursor=99999`)
    ).json()) as { data: unknown[]; cursor: { next: string | null } };
    expect(past.data).toEqual([]);
    expect(past.cursor.next).toBeNull();

    // And the real cursor still works immediately afterwards.
    const retry = (await (
      await fetch(`${url}/api/session/${session}/message?limit=2&cursor=${encodeURIComponent(cursor!)}`)
    ).json()) as { data: Array<{ id: string }>; cursor: { next: string | null } };
    expect(retry.data).toHaveLength(2);
    // The second page continues from the first rather than repeating it.
    const firstIds = new Set(first.data.map((m) => m.id));
    for (const row of retry.data) expect(firstIds.has(row.id)).toBe(false);
    // And the same cursor asked twice returns the same page, rather than drifting.
    const again = (await (
      await fetch(`${url}/api/session/${session}/message?limit=2&cursor=${encodeURIComponent(cursor!)}`)
    ).json()) as { data: Array<{ id: string }> };
    expect(again.data.map((m) => m.id)).toEqual(retry.data.map((m) => m.id));
  });

  it("keeps two sessions' pagination independent while both are being paged", async () => {
    const url = await start('rich-turn', { FAKE_ACP_REPLY: 'paged reply' });
    const a = await createSession(url);
    const b = await createSession(url);
    for (const text of ['a-one', 'a-two', 'a-three']) await runTurn(url, a, text);
    for (const text of ['b-one', 'b-two']) await runTurn(url, b, text);

    // `cli/tui/session-history.test.ts:55` ("does not move a different session after history
    // loads") guards the client's scroll anchor when the session changes mid-load. The server-side
    // half of that contract is that a cursor belongs to one session and paging them together never
    // mixes rows — so page both, interleaved, and check every row is the right session's.
    const pageOf = async (session: string, cursor: string | null) => {
      const query = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}` : '?limit=2';
      return (await (await fetch(`${url}/api/session/${session}/message${query}`)).json()) as {
        data: Array<{ id: string; sessionID?: string }>;
        cursor: { next: string | null };
      };
    };

    const a1 = await pageOf(a, null);
    const b1 = await pageOf(b, null);
    const a2 = await pageOf(a, a1.cursor.next);
    const b2 = await pageOf(b, b1.cursor.next);

    for (const [session, pages] of [[a, [a1, a2]], [b, [b1, b2]]] as const) {
      const ids = pages.flatMap((page) => page.data.map((row) => row.id));
      expect(new Set(ids).size, `${session} repeated a row`).toBe(ids.length);
      for (const page of pages) {
        for (const row of page.data) expect(row.sessionID ?? session).toBe(session);
      }
    }
    // Both sessions were really paged: the second page of `a` is not empty.
    expect(a2.data.length).toBeGreaterThan(0);
  });
});

describe('transcript cursor pagination', () => {
  it('returns newest-first pages without duplicates and reaches a null cursor', async () => {
    const url = await start('rich-turn', { FAKE_ACP_REPLY: 'paged reply' });
    const session = await createSession(url);
    const prompts = ['page one', 'page two', 'page three'];
    for (const text of prompts) await runTurn(url, session, text);

    const seen: Array<{ id: string; text?: string; role?: string }> = [];
    let cursor: string | null = null;
    do {
      const query = cursor === null ? '?limit=2' : `?limit=2&cursor=${cursor}`;
      const page = (await (await fetch(`${url}/api/session/${session}/message${query}`)).json()) as {
        data: Array<{ id: string; text?: string; role?: string }>;
        cursor: { next: string | null };
      };
      expect(page.data).toHaveLength(2);
      seen.push(...page.data);
      cursor = page.cursor.next;
    } while (cursor !== null);

    expect(seen).toHaveLength(6); // one user and one assistant message per turn
    expect(new Set(seen.map((message) => message.id)).size).toBe(seen.length);
    expect(seen.filter((message) => message.role === 'user').map((message) => message.text)).toEqual([
      'page three',
      'page two',
      'page one',
    ]);
  });
});

describe('which session the agent thinks this is', () => {
  it('exposes the agent session id on the session, alongside ours', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    await runTurn(url, session);

    const info = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data: { id: string; acpSessionId?: string };
    };
    // Ours must satisfy the published `^ses` pattern; the agent's is reported as-is.
    expect(info.data.id).toMatch(/^ses/);
    expect(info.data.acpSessionId).toBeTruthy();
    expect(info.data.acpSessionId).not.toBe(info.data.id);
  });
});

describe('resuming with whichever id you copied', () => {
  it('finds the session by the agent id as well as by ours', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    await runTurn(url, session);

    const info = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data: { acpSessionId?: string };
    };
    const agentId = info.data.acpSessionId;
    expect(agentId).toBeTruthy();

    // The alias is what makes "the id you copied" usable without knowing whose it
    // is — the bridge's (`ses_…`, or a launcher's choice) or the agent's.
    const viaAlias = (await (
      await fetch(`${url}/api/session/${encodeURIComponent(agentId as string)}`)
    ).json()) as { data: { id: string } };
    expect(viaAlias.data.id).toBe(session);
  });
});

describe('resuming on an agent that advertises neither load nor resume', () => {
  it('says exactly that, instead of calling a method the agent never advertised', async () => {
    // ACP forbids `session/resume` without `sessionCapabilities.resume` and
    // `session/load` without `loadSession`. We used to call resume regardless; a
    // strict agent answered method-not-found, the rejection escaped the session
    // startup, and the user got a session that did not exist with no explanation.
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_LOAD_SESSION: '0' },
      resumeSession: 'a-session-this-agent-never-had',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    // Touch the session so the resume path runs.
    await fetch(`${url}/api/session`).catch(() => undefined);
    await until("the refusal line in the bridge log", () =>
      logs.some((line) => /cannot resume 'a-session-this-agent-never-had'/.test(line)),
    );

    const log = logs.join('\n');
    expect(log).toMatch(/cannot resume 'a-session-this-agent-never-had'/);
    expect(log).toMatch(/neither session\/load nor sessionCapabilities\.resume/);
    // And no forbidden call went out: the fake agent answers -32601 to both, which
    // would show up as a failed request.
    expect(log).not.toMatch(/session\/resume\('a-session-this-agent-never-had'\) failed/);
    // The tab is honest about what it holds, and it holds something usable.
    const info = (await (
      await fetch(`${url}/api/session/a-session-this-agent-never-had`)
    ).json()) as { data: { title?: string; acpSessionId?: string } };
    expect(info.data.title).toMatch(/^\[new conversation\] /);
    expect(info.data.acpSessionId).toBeTruthy();
    expect(info.data.acpSessionId).not.toBe('a-session-this-agent-never-had');

    // And the transcript says why the old conversation is not here (a `system` notice,
    // rendered by the TUI as `◈ …`), rather than leaving an unexplained blank tab.
    const listed = (await (
      await fetch(`${url}/api/session/a-session-this-agent-never-had/message`)
    ).json()) as { data: Array<{ type: string; description?: string }> };
    const notice = listed.data.find((message) => message.type === 'system');
    expect(notice?.description).toBe(
      'Cannot resume: this agent has no session/resume capability, so a new conversation was started here',
    );
  });
});

describe('resuming on an agent that advertises session/resume', () => {
  it('resumes WITHOUT replaying history, and says so instead of "not resumed"', async () => {
    // The backend's plain ACP profile: `session/resume` keeps the agent's context
    // but carries no transcript, so the screen legitimately starts empty. The
    // bridge used to log "NOT resumed … started a new session under that id" here
    // — describing an action it never took — and prefixed the title with
    // `[not resumed]`, which the client persisted into its tab layout.
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_RESUME: '1' },
      resumeSession: 'resume-me',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    await fetch(`${url}/api/session`).catch(() => undefined);
    await until("the resume line in the bridge log", () =>
      logs.some((line) => /resumed 'resume-me' without replay/.test(line)),
    );

    const log = logs.join('\n');
    expect(log).toMatch(/resumed 'resume-me' without replay/);
    // The wording is the contract: it may neither claim the context survived nor claim
    // it was lost — the same profile answered both ways under different models.
    expect(log).not.toMatch(/keeps? the context/);
    expect(log).toMatch(/whether the model still has the earlier conversation is up to the agent/);
    // The lie this replaces: nothing was started, so nothing may say it was.
    expect(log).not.toMatch(/NOT resumed/);
    expect(log).not.toMatch(/started a new session under that id/);

    const info = (await (await fetch(`${url}/api/session/resume-me`)).json()) as {
      data: { title?: string; acpSessionId?: string };
    };
    // It IS the same agent session — that is the whole point of resume.
    expect(info.data.acpSessionId).toBe('resume-me');
    // …and the tab keeps the conversation's real name: no marker, because the notice in
    // the transcript already explains the missing history (owner's call).
    expect(info.data.title).not.toMatch(/no history|not resumed|no transcript/);
    expect(info.data.title?.trim()).not.toBe('');

    // ★ The explanation the user actually reads: a `system` notice (rendered by the TUI
    // as `◈ Notice`), not a fake user/assistant row. It names the missing capability.
    type Projected = { type: string; text?: string; description?: string };
    const listed = (await (await fetch(`${url}/api/session/resume-me/message`)).json()) as {
      data: Projected[];
    };
    const notice = listed.data.find((message) => message.type === 'system');
    // ★ It NAMES the agent. "this agent" left the reader guessing which one — and the answer is
    // the command they typed after `--`, the only part they can act on. The label is the
    // binding's basename plus its arguments (`dsh --profile acp`), which is what this test's
    // agent is: `node <path>/fake-acp-agent.mjs`.
    // The binding is the whole command as it was launched — `agentBindingLabel` takes the
    // command's BASENAME and the arguments verbatim, and the notice prints that.
    //
    // ★ Derived, not hard-coded. This suite starts the bridge with `process.execPath`, whose
    // basename is `node` on macOS/Linux and `node.exe` on Windows — and a literal `"node …"`
    // passed here for exactly as long as CI happened to run on Linux. The assertion is the whole
    // sentence, built from the same rule the bridge applies, so a change to either half still
    // fails here.
    const launched = basename(process.execPath);
    const expected =
      `Resumed without showing history: this agent "${launched} ${FAKE_AGENT}" ` +
      'has no session/load capability';
    expect(notice?.text).toBe(expected);
    // `description` is the field the TUI DRAWS, and an absent one is not "no text":
    // the client falls back to "Instructions updated" (measured in the real TUI).
    expect(notice?.description).toBe(expected);
    // A notice is not conversation content: it must not be projected as a turn.
    expect(listed.data.some((message) => message.type === 'user')).toBe(false);
  });
});

describe('a title the agent announces', () => {
  it('also reaches the map, so a restore shows the agent\'s latest name', async () => {
    // The title is bidirectional: the agent can rename the conversation at any time
    // (`session_info_update`). Whichever source wins in memory, the map must keep the
    // LATEST name — otherwise a restore resurrects a stale one.
    const dir = mkdtempSync(join(tmpdir(), 'oac-agent-title-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: process.cwd(),
        port: 0,
        env: { FAKE_ACP_SCENARIO: 'rich-turn', FAKE_ACP_MODELS: '1', FAKE_ACP_TITLE: 'Named by the agent' },
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const url = `http://${host}:${port}`;
      const session = await createSession(url);
      await runTurn(url, session, 'please name this session');
      await new Promise((resolve) => setTimeout(resolve, 400));

      const saved = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<
        string,
        { title?: string }
      >;
      expect(saved[session]?.title).toBe('Named by the agent');
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});

describe('the message list query', () => {
  it('filters by `type` before paging', async () => {
    // The 2.0.32 schema added `?type=`; the projection already carries the type, so
    // a filtered read must return only those rows (not the whole transcript).
    const url = await start('rich-turn');
    const session = await createSession(url);
    await runTurn(url, session, 'Explain the session map');
    await new Promise((resolve) => setTimeout(resolve, 400));

    const read = async (type: string) =>
      ((await (await fetch(`${url}/api/session/${session}/message?type=${type}`)).json()) as {
        data: Array<{ type?: string }>;
      }).data;
    const users = await read('user');
    const assistants = await read('assistant');
    expect(users.length).toBeGreaterThan(0);
    expect(users.every((message) => message.type === 'user')).toBe(true);
    expect(assistants.every((message) => message.type === 'assistant')).toBe(true);
    expect(assistants.length).toBeGreaterThan(0);
  });
});

describe('the title a restored tab shows', () => {
  it('is the name the conversation got, not the directory the tab opened in', async () => {
    // The owner's flow: prompt once in a plain-ACP session (the agent publishes no
    // titles at all), quit, `-s <id>` — and the tab came back as `tau`, the directory
    // basename, because the derived title never reached the map. The map now keeps the
    // latest name from ANY source (derived / agent / user rename).
    const dir = mkdtempSync(join(tmpdir(), 'oac-title-restore-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    type Entry = { acpSessionId?: string; title?: string };
    try {
      // --- run 1: a turn names the conversation ---------------------------------
      const first = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: process.cwd(),
        port: 0,
        env: { FAKE_ACP_SCENARIO: 'rich-turn', FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_RESUME: '1' },
        onLog: (line) => logs.push(line),
      });
      servers.push(first);
      const firstUrl = `http://${await first.listen().then((r) => `${r.host}:${r.port}`)}`;
      const visible = await createSession(firstUrl);
      await runTurn(firstUrl, visible, 'Explain the session map');
      await new Promise((resolve) => setTimeout(resolve, 400));
      const acpId = ((await (await fetch(`${firstUrl}/api/session/${visible}`)).json()) as {
        data: { acpSessionId?: string };
      }).data.acpSessionId;
      expect(acpId).toBeTruthy();

      // The map holds the derived name under the visible id — that is what a restore reads.
      const saved = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<string, Entry>;
      expect(saved[visible]?.title).toBe('Explain the session map');
      expect(saved[visible]?.acpSessionId).toBe(acpId);

      // --- run 2: `-s <visible>` on the same map --------------------------------
      const second = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: process.cwd(),
        port: 0,
        env: { FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_RESUME: '1' },
        resumeSession: acpId,
        resumeVisibleSessionId: visible,
        onLog: (line) => logs.push(line),
      });
      servers.push(second);
      const secondUrl = `http://${await second.listen().then((r) => `${r.host}:${r.port}`)}`;
      // GET /api/session runs the pre-created resume path.
      await fetch(`${secondUrl}/api/session`).catch(() => undefined);

      // ★ The resume is asynchronous: poll the record's own pairing instead of sleeping 600 ms.
      let restored!: { data: { title?: string; acpSessionId?: string } };
      const deadline = Date.now() + 8000;
      for (;;) {
        restored = (await (await fetch(`${secondUrl}/api/session/${visible}`)).json()) as typeof restored;
        if (restored.data.acpSessionId === acpId || Date.now() > deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(restored.data.acpSessionId).toBe(acpId);
      // The REAL name — no marker (the notice in the transcript explains the empty
      // history), and not the directory.
      expect(restored.data.title).toBe('Explain the session map');
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});

describe('a restore whose load is refused', () => {
  it('quotes the agent and names the usual cause (another writer holding it)', async () => {
    // Measured with dsh: `session/load` answers "Internal error" while another
    // process still holds the session, then succeeds once it exits. The tab falls
    // back to a new conversation; the notice must make it obvious that the AGENT
    // refused, and that a lock is the usual reason.
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_LOAD_FAILS: '1' },
      resumeSession: 'held-by-another-process',
      loadRetryDelayMs: 50,
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    await fetch(`${url}/api/session`).catch(() => undefined);
    const info = await waitForFallbackSession(url, 'held-by-another-process');
    expect(info?.data.title).toMatch(/^\[new conversation\] /);

    const listed = (await (
      await fetch(`${url}/api/session/held-by-another-process/message`)
    ).json()) as { data: Array<{ type: string; description?: string }> };
    const notice = listed.data.find((message) => message.type === 'system');
    expect(notice?.description).toMatch(/^Agent could not load this session: /);
    expect(notice?.description).toMatch(/session\/load failed/);
    expect(notice?.description).toMatch(/one writer per session/);
  });
});

describe('a `-c` with nothing to continue', () => {
  it('names the missing capability instead of leaving a blank new tab', async () => {
    // The launcher resolved `-c` to nothing because the agent has no `session/list`.
    // The tab is a new conversation; the notice says the agent is why, not the bridge.
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1' },
      continueMode: true,
      continueModeReason: 'no-list',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    const list = (await (await fetch(`${url}/api/session`)).json()) as { data: Array<{ id: string }> };
    const session = list.data[0]?.id ?? '';
    expect(session).toBeTruthy();
    const listed = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
      data: Array<{ type: string; description?: string }>;
    };
    const notice = listed.data.find((message) => message.type === 'system');
    expect(notice?.description).toBe(
      'Cannot continue: this agent has no sessionCapabilities.list capability, so a new conversation was started here',
    );
  });
});

describe('a restore whose resume is refused', () => {
  it('opens a new conversation and says so in the transcript', async () => {
    // The other failure shape: the agent advertises `resume`, the call still fails (the
    // usual real cause is another process holding the session). The tab is usable but it
    // is a NEW conversation, and the notice must say that instead of leaving a blank.
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_RESUME_FAILS: '1' },
      resumeSession: 'held-by-another-process',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    await fetch(`${url}/api/session`).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 600));

    const info = (await (
      await fetch(`${url}/api/session/held-by-another-process`)
    ).json()) as { data: { title?: string; acpSessionId?: string } };
    expect(info.data.title).toMatch(/^\[new conversation\] /);
    // It really is a different agent session — the old one stayed untouched.
    expect(info.data.acpSessionId).toBeTruthy();
    expect(info.data.acpSessionId).not.toBe('held-by-another-process');

    const listed = (await (
      await fetch(`${url}/api/session/held-by-another-process/message`)
    ).json()) as { data: Array<{ type: string; description?: string }> };
    const notice = listed.data.find((message) => message.type === 'system');
    expect(notice?.description).toMatch(/^Agent resume failed: so a new conversation was started here\. The agent said: /);
    // The agent's own error must be quoted: that is what makes it read as "the agent
    // refused" rather than "the bridge is broken".
    expect(notice?.description).toMatch(/session\/resume failed/);
  });
});

describe('a restore that succeeds teaches the session map', () => {
  it('files the pairing a synthesised visible id had no entry for', async () => {
    // `-c` synthesises `ses_acp_<agent id>` from the agent's own session list, so
    // the pair exists only in this process. Without writing it, the exit epilogue
    // handed back a `-s ses_acp_…` line the next run rejected as unknown — the
    // user's "Continue line does not resume" in a different disguise.
    const dir = mkdtempSync(join(tmpdir(), 'oac-pairing-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: process.cwd(),
        port: 0,
        env: { FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_RESUME: '1' },
        resumeSession: 'the-agent-session',
        resumeVisibleSessionId: 'ses_acp_theagentsession',
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const url = `http://${host}:${port}`;
      // `GET /api/session` is the route that calls `ensureSession()`, and that is
      // what runs the pre-created resume path (the singular GET would 404: the id
      // is not in the map yet, which is the point of this test).
      await fetch(`${url}/api/session`).catch(() => undefined);
      const pairingSaved = (): boolean => {
        try {
          const rows = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<string, { acpSessionId?: string }>;
          return rows['ses_acp_theagentsession']?.acpSessionId === 'the-agent-session';
        } catch {
          return false;
        }
      };
      await until('the pairing to reach the session map', pairingSaved);

      const saved = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<
        string,
        { acpSessionId?: string }
      >;
      expect(saved['ses_acp_theagentsession']?.acpSessionId).toBe('the-agent-session');
      // And the map is the whole point: the id on the Continue line now resolves.
      expect(resolveSessionId('ses_acp_theagentsession')).toBe('the-agent-session');
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});

describe('an agent that promises a resume and then fails it', () => {
  it('recovers with a working session, without pretending it was the old one', async () => {
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_RESUME_FAILS: '1' },
      resumeSession: 'resume-promised-but-broken',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    await fetch(`http://${host}:${port}/api/session`).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 600));

    expect(logs.join('\n')).toMatch(/session\/resume\('resume-promised-but-broken'\) failed/);
    const info = (await (
      await fetch(`http://${host}:${port}/api/session/resume-promised-but-broken`)
    ).json()) as { data: { id: string; title?: string; acpSessionId?: string } };
    expect(info.data.id).toBe('resume-promised-but-broken');
    expect(info.data.title).toMatch(/^\[new conversation\] /);
    expect(info.data.acpSessionId).toBeTruthy();
    expect(info.data.acpSessionId).not.toBe('resume-promised-but-broken');
  });
});

describe('an agent that promises a load and then fails it', () => {
  it('recovers with a working session, and says it did not resume', async () => {
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      // Advertises loadSession, then answers session/load with an error.
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_LOAD_FAILS: '1' },
      resumeSession: 'promised-but-broken',
      loadRetryDelayMs: 50,
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    // `GET /api/session` is the route that calls `ensureSession()`, and that is what
    // runs the resume path in server mode. A `POST` create does not, which is why an
    // earlier version of this test saw no `[bridge]` line at all.
    await fetch(`http://${host}:${port}/api/session`).catch(() => undefined);
    const info = await waitForFallbackSession(`http://${host}:${port}`, 'promised-but-broken');

    expect(logs.join('\n')).toMatch(/could not load 'promised-but-broken'/);
    // And the point of catching it: the session comes up under that id, marked, with
    // a real agent session behind it. Before the catch there was no session at all.
    // The marker says NEW CONVERSATION — the old one was not opened, and claiming
    // "not resumed" made the user think their context was gone when it was intact.
    expect(info?.data.id).toBe('promised-but-broken');
    expect(info?.data.title).toMatch(/^\[new conversation\] /);
    expect(info?.data.acpSessionId).toBeTruthy();
    expect(info?.data.acpSessionId).not.toBe('promised-but-broken');
  });
});

describe('the transcript export routes', () => {
  it('answers /rename with the declared 204, on both spellings', async () => {
    // `/rename <title>` PATCHes here; the client declares `successStatus: 204, empty: true`.
    // Answering 200 with the session JSON made the command toast `UnexpectedStatus: 200`
    // even though the rename had worked (the tab title had changed) — found by MODE=patrol.
    const url = await start('rich-turn');
    const session = await createSession(url);
    const patch = await fetch(`${url}/api/session/${session}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'renamed-by-test' }),
    });
    expect(patch.status).toBe(204);
    const legacy = await fetch(`${url}/api/session/${session}/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'renamed-again' }),
    });
    expect(legacy.status).toBe(204);
    const info = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data: { title?: string };
    };
    expect(info.data.title).toBe('renamed-again');
  });

  it('serves /reload with the declared 204, not the generic 200 array', async () => {
    // `/reload` posts here; the declaration is `successStatus: 204`. The generic fallback
    // answered 200 with an array — outside the declared set — which the client surfaced as
    // UnexpectedStatus right after its "Reloading configuration…" toast.
    const url = await start('rich-turn');
    const response = await fetch(`${url}/api/location/reload`, { method: 'POST' });
    expect(response.status).toBe(204);
  });

  it('exports the transcript as one object so /copy and /export actually work', async () => {
    // `/copy` and `/export` fetch the whole conversation here and feed it to
    // `formatSessionTranscript(data.info, data.messages)`. The route was unimplemented, so
    // the generic array fallback made the client dereference `.info` on an Array and every
    // copy failed with "Failed to copy session transcript".
    const url = await start('rich-turn');
    const session = await createSession(url);
    await runTurn(url, session, 'exported turn');

    const response = await fetch(`${url}/api/experimental/session/${session}/export`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: { info: { id: string }; messages: Array<{ type?: string }> };
    };
    expect(body.data.info.id).toBe(session);
    const types = body.data.messages.map((message) => message.type).sort();
    expect(types).toContain('user');
    expect(types).toContain('assistant');
  });
});

describe('the /cd move', () => {
  it('moves the session: the record, the session object and the agent all follow', async () => {
    const target = mkdtempSync(join(tmpdir(), 'oac-move-'));
    const url = await start('rich-turn', {
      FAKE_ACP_CAPS_LOAD_SESSION: '1',
      FAKE_ACP_CWD_IN_REPLY: '1',
      FAKE_ACP_REPLAY_ON_LOAD: '1',
    });
    const session = await createSession(url);
    // One turn first, so a live transcript exists. The re-load replays a frame (the flag
    // makes every session/load replay one), so this regression bites: without the mute,
    // the translator runs the replay through ensureMessage and the history renders twice.
    await runTurn(url, session, 'first turn');
    const before = await messages(url, session);

    const moved = await fetch(`${url}/api/session/${session}/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directory: target }),
    });
    expect(moved.status).toBe(204);

    // The session surface says the new directory: the footer and the sidebar read
    // `session.location.directory`, and the bridge must agree with itself before the
    // client ever sees the event.
    const info = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data: { location: { directory: string }; directory: string };
    };
    expect(info.data.location.directory).toBe(target);
    expect(info.data.directory).toBe(target);

    // The transcript gained nothing from the replay the re-load triggered: the row count
    // holds AND the replayed frame's text appears nowhere. Counting rows alone let the
    // first version of this regression pass with the mute removed - the replay had been
    // appended into an existing assistant row, which changes no count.
    const after = await messages(url, session);
    expect(after).toHaveLength(before.length);
    expect(JSON.stringify(after)).not.toContain('replayed-from-agent');

    // The next turn answers from the new directory: the re-load is what makes /cd real,
    // because the agent's own tool calls must follow the directory the UI now claims.
    await runTurn(url, session, 'after the move');
    const reply = (await messages(url, session)).find((item) => item.type === 'assistant');
    const text = JSON.stringify((reply?.content ?? []).filter((entry) => entry.type === 'text'));
    // ★ Compare the directory's own name, not the whole path. On Windows the temp directory
    // comes back in its 8.3 short form (`C:\Users\RUNNER~1\…` while `target` is the long
    // one), so an exact match failed there for a correct answer. The name is the part this
    // asserts — that the turn ran in the directory /cd moved to.
    // ★ Compare the directory, not its spelling. The same path has several: Windows may hand
    // back the 8.3 short form (`RUNNER~1`), and on macOS `/var` is a symlink to
    // `/private/var` so the bridge's cwd and `mkdtempSync`'s answer differ by that prefix.
    // Pulling the bridge's own `cwd: …` value out and canonicalising both sides compares what
    // the assertion is about — that the turn ran in the directory /cd moved to.
    // The reply is JSON, so a Windows path arrives with its separators escaped (`C:\\Users`);
    // match up to the closing quote and put the escapes back before comparing.
    const reported = /cwd: (.*?)\)/.exec(text)?.[1]?.replace(/\\\\/g, '\\');
    expect(reported, `no cwd in the reply: ${text.slice(0, 200)}`).toBeDefined();
    expect(sameDir(reported!)).toBe(sameDir(target));
  });

  it('keeps the replayed config after a restart, so the catalog is not wiped empty', async () => {
    // A `session/load` whose config arrives as a config_option_update NOTIFICATION before
    // the response (the fixture's shape; real agents vary) had it applied by the update
    // listener, then the bare response's `?? []` wiped sessionConfig back to empty —
    // measured end to end: after a restart the catalog served only the placeholder, the
    // client rendered `model-1 (unavailable)` and refused every submission. The response
    // wins when it carries options; notifications already applied stand otherwise.
    const mapPath = join(mkdtempSync(join(tmpdir(), 'oac-cfg-')), 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const env = {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_REPLAY_ON_LOAD: '1',
      };
      const first = await start('rich-turn', env);
      const session = await createSession(first);
      await runTurn(first, session);
      // ★ Wait for what the next step NEEDS — the map entry the second bridge will look up —
      // rather than 300 ms of hope. A fixed sleep here failed intermittently on a loaded machine,
      // and the failure read as "the replayed config was lost" when it was really "the map had not
      // been flushed yet". `waitForCondition` cannot be too early.
      await waitForCondition(async () => {
        const listed = (await (await fetch(`${first}/api/session`)).json()) as {
          data: Array<{ id: string }>;
        };
        return listed.data.some((row) => row.id === session) ? true : undefined;
      }, 5_000);

      // Reopen over the same map; the load replays the config. The catalog must become
      // real — the user-visible symptom of it not doing so is the locked composer.
      const second = await start('rich-turn', env);
      await fetch(`${second}/api/session/${session}`);
      await fetch(`${second}/api/session/${session}/message`);
      const deadline = Date.now() + 5000;
      let real = 0;
      while (Date.now() < deadline) {
        const catalog = (await (await fetch(`${second}/api/model`)).json()) as {
          data: Array<{ providerID?: string }>;
        };
        real = catalog.data.filter((m) => m.providerID !== 'acp').length;
        if (real > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(real).toBeGreaterThan(0);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
    }
  });

  it('serves a restored transcript even when the message list races the agent startup', async () => {
    // The startup sequence is agents.set() (synchronous) → initialize → session/load → the
    // replay lands in record.history. The /message guard only checked `agents.has()`, so a
    // second request arriving between the set and the load found the half-built agent,
    // skipped the wait, and served an empty transcript — exactly the reopened tab's blank
    // screen, hit when the client's tab prefetch fires both GETs in parallel. The route now
    // awaits ensureAgent unconditionally for a session with an ACP id.
    const mapPath = join(mkdtempSync(join(tmpdir(), 'oac-race-')), 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const env = {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_REPLAY_ON_LOAD: '1',
        FAKE_ACP_DELAY_SESSION_LOAD_MS: '300',
      };
      const first = await start('rich-turn', env);
      const session = await createSession(first);
      await runTurn(first, session);
      await new Promise((resolve) => setTimeout(resolve, 300));

      // Reopen: hit the transcript before anything else has had a chance to start the
      // agent — the prefetch shape, compressed to its racing core. With the load delayed
      // 300ms the first request lands inside the window where the OLD guard
      // (`agents.has()` true, load not finished) served an empty transcript; the route
      // must await ensureAgent and serve the replay instead.
      const second = await start('rich-turn', env);
      // Adopt the session (that request does not start the agent), then reproduce the
      // real racing pair: `/api/model` kicks off the agent startup (its handlers ensureAgent
      // for a session with an ACP id) and the transcript list arrives while that startup is
      // still in flight — `agents.set()` is synchronous, the 300ms load is not. The old
      // guard saw `agents.has() === true` and served an empty transcript; the route must
      // join the in-flight startup and serve the replay it produced.
      await fetch(`${second}/api/session/${session}`);
      const model = fetch(`${second}/api/model`);
      const transcript = await fetch(`${second}/api/session/${session}/message?limit=20&order=desc`);
      await model;
      const body = (await transcript.json()) as { data: Array<{ type?: string }> };
      expect(body.data.length).toBeGreaterThan(0);
      expect(body.data.some((item) => item.type === 'assistant')).toBe(true);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
    }
  });

  it('keeps the moved directory across a restart: the map, not the launch directory, wins', async () => {
    // The owner moved a session with /cd, closed the TUI, reopened it, switched to the tab —
    // and the session was back in the launch directory. The move itself is durable (it is
    // written to the session map), but the adoption path on restart built the record from the
    // bridge's own location and never read the map's directory back: a write without a
    // reader, the same family as the self-mapping bug. Worse than cosmetic — the load's cwd
    // comes from record.directory, so the agent went back to working in the old directory.
    const mapPath = join(mkdtempSync(join(tmpdir(), 'oac-move-map-')), 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const target = mkdtempSync(join(tmpdir(), 'oac-move-target-'));
      const env = {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_CWD_IN_REPLY: '1',
      };
      // Run one: a turn, then the move. The map file now records the pair AND the target.
      const first = await start('rich-turn', env);
      const session = await createSession(first);
      await runTurn(first, session);
      const moved = await fetch(`${first}/api/session/${session}/move`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ directory: target }),
      });
      expect(moved.status).toBe(204);

      // Run two: a fresh bridge, same map — what closing and reopening the TUI does. The
      // client asks for the id it remembers; the adopted session must carry the moved
      // directory, not the new bridge's launch directory (this process's cwd).
      logs.length = 0;
      const second = await start('rich-turn', env);
      const adopted = (await (await fetch(`${second}/api/session/${session}`)).json()) as {
        data: { location: { directory: string } };
      };
      expect(adopted.data.location.directory).toBe(target);

      // And the agent follows: the re-load's cwd is the restored directory, so the next
      // turn reports the session as running in the moved-to directory.
      await runTurn(second, session, 'after the restart');
      const reply = (await messages(second, session)).find((item) => item.type === 'assistant');
      const text = JSON.stringify((reply?.content ?? []).filter((entry) => entry.type === 'text'));
      // Same JSON-escaping trap as the skill test above: `text` is stringified, so a Windows
      // path arrives with `\\` in it and the raw comparison cannot match.
      expect(text).toContain(JSON.stringify(`cwd: ${target}`).slice(1, -1));
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
    }
  });

  it('refuses honestly when the agent cannot re-load a session in a new directory', async () => {
    // The fixture does not advertise `loadSession` by default, so a move would leave the
    // agent working in the old directory while the UI claims the new one — the exact lie
    // this bridge must not tell. The refusal names the real cause.
    const url = await start('rich-turn');
    const session = await createSession(url);
    await runTurn(url, session, 'first turn');
    const target = mkdtempSync(join(tmpdir(), 'oac-move-'));
    const refused = await fetch(`${url}/api/session/${session}/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directory: target }),
    });
    expect(refused.status).toBe(400);
    const body = (await refused.json()) as { _tag?: string; message?: string };
    expect(body._tag).toBe('InvalidRequestError');
    expect(body.message).toContain('cannot change a session directory');
  });

  it('refuses a target that is not a directory, with the official message', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    const missing = join(tmpdir(), 'oac-no-such-dir-9d3f');
    const refused = await fetch(`${url}/api/session/${session}/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directory: missing }),
    });
    expect(refused.status).toBe(400);
    const body = (await refused.json()) as { _tag?: string; message?: string };
    expect(body._tag).toBe('InvalidRequestError');
    expect(body.message).toContain('Directory does not exist');
    // Nothing moved.
    const info = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data: { location: { directory: string } };
    };
    expect(info.data.location.directory).not.toBe(missing);
  });
});

describe('the two session verbs the current client actually sends', () => {
  it('renames on POST /rename with 204, so the title does not revert', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);

    // The published spec spells this PATCH on the session; the web/desktop client
    // sends POST to /rename and requires 204 (successStatus in the generated client).
    // A 200 or a 204-from-the-wrong-branch both showed up as "the title reverts".
    const response = await fetch(`${url}/api/session/${session}/rename`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'renamed by the client' }),
    });
    expect(response.status).toBe(204);

    const info = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data: { title?: string };
    };
    expect(info.data.title).toBe('renamed by the client');
  });

  it('deletes a session on DELETE with 204 instead of 404', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);

    // Give it an agent session first, so there is something to release.
    await runTurn(url, session);

    const response = await fetch(`${url}/api/session/${session}`, { method: 'DELETE' });
    expect(response.status).toBe(204);
    // Gone, not merely hidden: reading it back 404s.
    expect((await fetch(`${url}/api/session/${session}`)).status).toBe(404);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(logs.join('\n')).toMatch(/agent released session/);

    // And the agent was told, so its own store does not keep growing. This is the ACP
    // `session/delete`: it is only logged once the request succeeded. It failed before
    // because the request and `dispose()` were fired separately and dispose won —
    // `AcpError: client disposed`, with the agent never hearing anything.
  });
});

describe('what the bridge writes to disk', () => {
  it('does not touch a state directory when renaming, unless asked to', async () => {
    const state = mkdtempSync(join(tmpdir(), 'oac-state-'));
    const previousXdg = process.env['XDG_STATE_HOME'];
    const previousDir = process.env['OPENCODE_ACP_CLIENT_TITLE_REQUESTS'];
    process.env['XDG_STATE_HOME'] = state;
    delete process.env['OPENCODE_ACP_CLIENT_TITLE_REQUESTS'];
    try {
      const url = await start('rich-turn');
      const session = await createSession(url);
      await fetch(`${url}/api/session/${session}/rename`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'still no file' }),
      });
      // The rename works (that is asserted above); the point here is that it left
      // nothing behind. This used to default into $XDG_STATE_HOME/<app>/title-requests.
      expect(existsSync(join(state, 'opencode-acp-client'))).toBe(false);
    } finally {
      if (previousXdg === undefined) delete process.env['XDG_STATE_HOME'];
      else process.env['XDG_STATE_HOME'] = previousXdg;
      if (previousDir !== undefined) process.env['OPENCODE_ACP_CLIENT_TITLE_REQUESTS'] = previousDir;
      deferredRemovals.push(state);
    }
  });
});

// NOT asserted, deliberately: whether `/api/fs/read/:path` should answer 404 instead of
// the generic empty envelope. The route audit of the web/desktop UI recommended 404
// (the client reads that body as *binary*, so it renders our envelope as the file's
// contents — visibly wrong), but `src/server.ts` documents the opposite rule for
// unsupported routes: a well-formed envelope, because clients read `.location` off these
// bodies unconditionally and a bare 404 crashes them. Which one `/fs/read` tolerates is
// not something either of us has measured. Settle it by opening a file in the real
// desktop app against the bridge, then change it with the evidence.

describe('the workspace a session belongs to', () => {
  it('runs the agent in the directory the client asked about', async () => {
    const url = await start('rich-turn');
    const asked = mkdtempSync(join(tmpdir(), 'oac-workdir-'));
    try {
      // The desktop is multi-workspace: it names the directory on every request, and
      // the agent has to run there — not in the bridge's own directory.
      const created = (await (
        await fetch(`${url}/api/session?location[directory]=${encodeURIComponent(asked)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      ).json()) as { data: { id: string } };
      await runTurn(url, created.data.id);

      // The bridge's own line: it names the directory the session runs in, which is
      // the same value it hands the agent as `cwd` on session/new.
      const line = logs.find((entry) => entry.includes('-> acp') && entry.includes(' in '));
      expect(line).toBeDefined();
      expect(line).toContain(asked);
    } finally {
      deferredRemovals.push(asked);
    }
  });
});

describe('the workspace a session runs in', () => {
  it('uses the directory the client named, and the bridge\'s own when it names none', async () => {
    const url = await start('rich-turn');
    const named = mkdtempSync(join(tmpdir(), 'oac-workspace-'));
    try {
      // ACP requires `cwd` on session/new, so a per-session directory is the protocol's
      // own model. The desktop names one; the single-workspace TUI names none and must
      // keep the bridge's directory, because it also checks that a session's location
      // matches the directory it is working in.
      const withDir = (await (
        await fetch(`${url}/api/session?location[directory]=${encodeURIComponent(named)}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
      ).json()) as { data: { id: string } };
      await runTurn(url, withDir.data.id);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(logs.some((line) => line.includes(`in ${named}`))).toBe(true);

      const bare = await createSession(url);
      await runTurn(url, bare);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const bareLine = logs.find((line) => line.includes(bare) && line.includes('-> acp'));
      expect(bareLine).toBeDefined();
      expect(bareLine).toContain(`in ${process.cwd()}`);
    } finally {
      deferredRemovals.push(named);
    }
  });
});

describe('a session the client remembers but this bridge has never seen', () => {
  it('adopts an agent-native UUID the map never saw — the dsh-web-ui id case', async () => {
    const url = await start('rich-turn');
    // The client keeps its own session list across runs, and a UUID it remembers can be
    // the AGENT's own id (copied from dsh's web UI, or a native run): `session/load` is
    // the stable way to pick those up, so they are adopted with the id as-is.
    const remembered = '9b7f6d52-1c3e-4f8a-9d2b-6e5c8a1b2d34';
    const response = await fetch(`${url}/api/session/${remembered}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data?: { id?: string } };
    expect(body.data?.id).toBe(remembered);
    expect(logs.some((line) => line.includes(`adopting session ${remembered}`))).toBe(true);
    // And it is in the list afterwards, so a reload finds it too.
    const listed = (await (await fetch(`${url}/api/session`)).json()) as { data: Array<{ id: string }> };
    expect(listed.data.some((entry) => entry.id === remembered)).toBe(true);
  });

  it('refuses to adopt a bridge-minted id the map lost — fabricating a session under it lied to the user', async () => {
    const url = await start('rich-turn');
    // A `ses_…` id is bridge-minted; agents mint UUIDs. If the map lost the pairing,
    // loading the visible id as an agent id can only fail — and the NOT-resumed
    // fallback used to start a BRAND-NEW session under that id: a working, empty
    // tab wearing a real conversation's name (the owner's "切过去后也是空的").
    // 404 is the honest answer; the client drops the tab instead of pretending.
    const lost = 'ses_remembered_but_unmapped';
    const response = await fetch(`${url}/api/session/${lost}`);
    expect(response.status).toBe(404);
    expect(logs.some((line) => line.includes(`refusing to adopt '${lost}'`))).toBe(true);
    // Garbage the client remembered gets the same 404.
    const garbage = await fetch(`${url}/api/session/dummy`);
    expect(garbage.status).toBe(404);
  });
});

describe('the transcript of a session adopted from the client', () => {
  it('loads it before answering, so the history is there and not blank', async () => {
    // The map must know the pairing for a `ses_…` adoption (a bridge-minted id is
    // never an agent id on its own); seed it the way a previous run would have.
    const mapPath = join(mkdtempSync(join(tmpdir(), 'oac-adopt-')), 'sessions.json');
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_adopted_for_history: {
          acpSessionId: 'adopted-for-history',
          directory: process.cwd(),
          // Every entry a current run writes carries the binding; an entry without it is
          // refused (its owner is unknown), which is a different test.
          agent: { command: process.execPath, args: [FAKE_AGENT] },
          updatedAt: Date.now(),
        },
      }),
    );
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
    const url = await start('rich-turn');
    const remembered = 'ses_adopted_for_history';
    // First the session itself is adopted (that is what a remembered tab does)...
    expect((await fetch(`${url}/api/session/${remembered}`)).status).toBe(200);
    // ...then the transcript is asked for. The agent is lazy, so this is the moment its
    // `session/load` has to happen; without it the answer is an empty list and the tab
    // opens blank.
    const messages = (await (await fetch(`${url}/api/session/${remembered}/message`)).json()) as {
      data: unknown[];
    };
    expect(Array.isArray(messages.data)).toBe(true);
    // The visible id was translated to the agent's, and THAT id was loaded (or
    // honestly refused) — the map is the pairing, the load is the pickup.
    expect(logs.some((line) => line.includes(`session map: ${remembered} is the agent's adopted-for-history`))).toBe(true);
    // The restore branch always names the agent id it took, whatever the outcome:
    // loading (this fixture has no capability, so normally not), resuming without a
    // replay, or an honest "cannot resume". What matters: the AGENT's id is the one
    // on the wire, translated from the map's pairing.
    expect(
      logs.some(
        (line) =>
          line.includes("'adopted-for-history'") &&
          (line.includes('asking the agent to load') ||
            line.includes('without replay') ||
            line.includes('cannot resume')),
      ),
    ).toBe(true);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
    }
  });
});

describe('the marker a restored tab carries in its title', () => {
  // The title is the only surface that says WHAT a restored tab is, and the client
  // persists it — so it has to be idempotent, and a legacy marker must not nest.
  it('replaces a previous marker instead of stacking one', () => {
    expect(markTitle('tau', 'tau', '[no transcript]')).toBe('[no transcript] tau');
    expect(markTitle('[new conversation] tau', 'tau', '[no transcript]')).toBe('[no transcript] tau');
    expect(markTitle('[not resumed] tau', 'tau', '[new conversation]')).toBe('[new conversation] tau');
  });

  it('strips the legacy `[not resumed]` marker, which the client may still have stored', () => {
    expect(markTitle('[not resumed] [not resumed] tau', 'tau', '[new conversation]')).toBe(
      '[new conversation] tau',
    );
  });

  it('falls back to the id when there is no title at all', () => {
    expect(markTitle(undefined, 'ses_eb6a', '[no transcript]')).toBe('[no transcript] ses_eb6a');
    expect(markTitle('   ', 'ses_eb6a', '[new conversation]')).toBe('[new conversation] ses_eb6a');
  });
});

describe('a fresh conversation is one session, not two', () => {
  it('adopts the pre-created shell instead of creating a duplicate', async () => {
    // Measured: a fresh TUI run ended with two sessions (an empty one titled after the
    // directory) and two agent processes — the shell's (warmed for the catalog) and the
    // record the client's POST created. The shell is not a conversation; the client's POST
    // adopts it, re-keyed to the id the client chose, keeping its warm agent.
    const dir = mkdtempSync(join(tmpdir(), 'oac-r7-'));
    const mapPath = join(dir, 'sessions.json');
    const previousMap = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: dir,
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_SCENARIO: 'rich-turn' },
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    try {

    // What the TUI does before the user types: a session route and the catalog.
    await fetch(`${url}/api/session/active`);
    await fetch(`${url}/api/model`);
    const before = (await (await fetch(`${url}/api/session`)).json()) as { data: Array<{ id: string }> };
    expect(before.data).toHaveLength(1);
    const shell = before.data[0]!.id;

    const created = (await (
      await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'ses_clientchosen', location: { directory: dir } }),
      })
    ).json()) as { data: { id: string } };
    expect(created.data.id).toBe('ses_clientchosen');

    await fetch(`${url}/api/session/ses_clientchosen/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello there' }),
    });
    await new Promise((resolve) => setTimeout(resolve, 300));

    const after = (await (await fetch(`${url}/api/session`)).json()) as { data: Array<{ id: string; title?: string }> };
    expect(after.data).toHaveLength(1);
    expect(after.data[0]!.id).toBe('ses_clientchosen');
    const log = logs.join('\n');
    expect(log).toMatch(new RegExp(`adopted the pre-created session as ses_clientchosen`));
    expect(log).toContain(`pre-created session ${shell}`);
    // The warm agent is reused: no second agent, so no "cannot resume … new conversation".
    expect(log).not.toMatch(/cannot resume/);

      // ★ The map pairing moves with the record, or the id the exit epilogue prints has no
      // entry and `-s <it>` answers "unknown session id" (measured by the owner, 2026-10-18).
      const map = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<string, { acpSessionId: string }>;
      expect(map['ses_clientchosen']).toBeDefined();
      expect(map[shell]).toBeUndefined();
      expect(resolveSessionId('ses_clientchosen')).toBe(map['ses_clientchosen']!.acpSessionId);
    } finally {
      if (previousMap === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previousMap;
      deferredRemovals.push(dir);
    }
  });
});

describe('a session remembers which agent created it', () => {
  const withMap = async (
    makeEntries: (dir: string) => Record<string, unknown>,
    body: (url: string, logs: string[]) => Promise<void>,
  ): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-agent-id-'));
    const mapPath = join(dir, 'sessions.json');
    // The session's directory must exist: the agent is spawned with it as cwd.
    writeFileSync(mapPath, JSON.stringify(makeEntries(dir)));
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const logs: string[] = [];
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_SCENARIO: 'rich-turn',
          // A restored tab's transcript can only come from `session/load`'s replay.
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_REPLAY_ON_LOAD: '1',
        },
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      await body(`http://${host}:${port}`, logs);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  };

  it("refuses a session created by another agent (one client drives one agent)", async () => {
    // ACP has no "this session belongs to that agent": a remembered id would be handed to
    // whatever agent the current run launched. The map records the binding; the bridge used
    // to spawn THAT agent for the tab, which let an opencode tab live inside a dsh launch
    // and leak its model catalog into the new tab. Owner's decision (2026-10-19): one client
    // drives one agent, so the foreign tab is refused (the TUI's state is per agent too).
    const other = { command: process.execPath, args: [FAKE_AGENT, '--from-map'] };
    await withMap(
      (dir) => ({
        ses_foreign: { acpSessionId: 'other-1', directory: dir, agent: other, updatedAt: 1 },
        ses_legacy: { acpSessionId: 'other-2', directory: dir, updatedAt: 1 },
      }),
      async (url, logs) => {
        const foreign = await fetch(`${url}/api/session/ses_foreign`);
        expect(foreign.status).toBe(404);
        expect(logs.join('\n')).toMatch(/refusing 'ses_foreign': it belongs to/);
        // An entry from before the field existed has no owner: refuse instead of guessing
        // (it may have been created by any agent), and say what to do.
        const legacy = await fetch(`${url}/api/session/ses_legacy`);
        expect(legacy.status).toBe(404);
        expect(logs.join('\n')).toMatch(/its map entry predates the agent binding/);
      },
    );
  });

  it('stamps the identity when a session is created', async () => {
    await withMap(() => ({}), async (url) => {
      const created = await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      const session = ((await created.json()) as { data: { id: string } }).data.id;
      await fetch(`${url}/api/session/${session}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'hi' }),
      });
      const mapPath = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP']!;
      const deadline = Date.now() + 5_000;
      let entry: { agent?: { command: string; args: string[] } } | undefined;
      while (Date.now() < deadline) {
        try {
          const data = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<
            string,
            { agent?: { command: string; args: string[] } }
          >;
          entry = data[session];
          if (entry?.agent) break;
        } catch {
          // The bridge writes the file when the pairing is learned; retry.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(entry?.agent).toEqual({ command: process.execPath, args: [FAKE_AGENT] });
    });
  });
});

describe('hydrating several remembered tabs at once', () => {
  it('serializes concurrent transcript reads so no tab receives a cached empty []', async () => {
    // opencode v2.4.3 caches `state.set("session.message:" + id, true)` on any HTTP 200
    // response to `/message` (even `200 []`) and never re-reads when the user switches tabs.
    // Concurrent `/message` reads must serialize single-flight behind `readLoad` (protecting
    // workspace-locking backends) and return each tab's real transcript.
    const dir = mkdtempSync(join(tmpdir(), 'oac-serial-tabs-'));
    const mapPath = join(dir, 'sessions.json');
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_tab_first: {
          acpSessionId: 'agent-first',
          directory: dir,
          agent: { command: process.execPath, args: [FAKE_AGENT] },
          updatedAt: Date.now(),
        },
        ses_tab_background: {
          acpSessionId: 'agent-background',
          directory: dir,
          agent: { command: process.execPath, args: [FAKE_AGENT] },
          updatedAt: Date.now(),
        },
      }),
    );
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const logs: string[] = [];
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_REPLAY_ON_LOAD: '1',
          FAKE_ACP_DELAY_SESSION_LOAD_MS: '500',
        },
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;

      await fetch(`${base}/api/session/ses_tab_first`);
      await fetch(`${base}/api/session/ses_tab_background`);

      // Start the visible tab's load, then send the background tab's read mid-load.
      const first = fetch(`${base}/api/session/ses_tab_first/message`);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const second = fetch(`${base}/api/session/ses_tab_background/message`);

      const [visible, background] = (await Promise.all([
        first.then((r) => r.json()),
        second.then((r) => r.json()),
      ])) as [{ data: unknown[] }, { data: unknown[] }];

      expect(visible.data.length).toBeGreaterThan(0);
      expect(background.data.length).toBeGreaterThan(0);

      // Single-flight guarantee: the second `session/load` starts only after the first answers.
      const firstDone = logs.findIndex((l) => l.includes('history: load answered'));
      const secondStart = logs.findIndex((l) => l.includes("asking the agent to load 'agent-background'"));
      expect(firstDone).toBeGreaterThanOrEqual(0);
      expect(secondStart).toBeGreaterThan(firstDone);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});

describe('session/list discovery SSE contract', () => {
  it('imports remembered sessions from session/list without emitting session.created over SSE', async () => {
    // opencode's `createData` store handles `session.created` by calling
    // `sync.complete("session.message:" + id)` (assuming a brand-new empty session),
    // which permanently suppresses `/message` fetches and leaves resumed/switched tabs blank.
    const dir = mkdtempSync(join(tmpdir(), 'oac-list-no-created-'));
    const mapPath = join(dir, 'sessions.json');
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_listed_hist: {
          acpSessionId: 'listed-agent-session-1',
          directory: dir,
          title: 'Imported old conversation',
          agent: { command: process.execPath, args: [FAKE_AGENT] },
          updatedAt: Date.now() - 60_000,
        },
      }),
    );
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_CAPS_LIST_SESSIONS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_REPLAY_ON_LOAD: '1',
        },
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;

      const stream = collectSse(`${base}/api/event`, 3000);
      await stream.ready;

      const listed = (await (await fetch(`${base}/api/session`)).json()) as {
        data: Array<{ id: string; title?: string }>;
      };
      expect(listed.data.some((s) => s.id === 'ses_listed_hist')).toBe(true);

      await new Promise((resolve) => setTimeout(resolve, 150));
      stream.stop();
      const events = stream.frames.map(
        (frame) => JSON.parse(frame) as { type: string; data?: { sessionID?: string } },
      );
      expect(events.some((e) => e.type === 'server.connected')).toBe(true);
      const poisoned = events.filter(
        (e) => e.type === 'session.created' && e.data?.sessionID === 'ses_listed_hist',
      );
      expect(poisoned).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});

describe('adopting a remembered session whose directory is spelled differently', () => {
  it('reports the workspace the client is showing (macOS /var vs /private/var)', async () => {
    // The map stores what the client sent when it created the session (the physical
    // spelling on macOS); the bridge was launched with the logical one, and that is the
    // workspace the client learns from `/api/project`. Reporting the map's spelling made
    // the client treat the restored session as another workspace and drop the tab —
    // measured: a restart lost the very tab it had just restored.
    const dir = mkdtempSync(join(tmpdir(), 'oac-adopt-spelling-'));
    const physical = realpathSync(dir);
    const mapPath = join(dir, 'sessions.json');
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_spelling: {
          acpSessionId: 'agent-1',
          directory: physical,
          agent: { command: process.execPath, args: [FAKE_AGENT] },
          updatedAt: Date.now(),
        },
      }),
    );
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: { FAKE_ACP_MODELS: '1' },
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const info = (await (
        await fetch(`http://${host}:${port}/api/session/ses_spelling`)
      ).json()) as { data: { location?: { directory?: string } } };
      expect(info.data.location?.directory).toBe(dir);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});

describe('a workspace keeps one project id', () => {
  it('hashes the canonical path, so /var and /private/var agree', () => {
    // macOS: the bridge's launch directory is the logical spelling while the client's
    // cwd is the physical one. Hashing the raw string split one workspace into two
    // project ids, and the client's session list — filtered by project — could hide the
    // session it had just restored (measured on a TMPDIR workspace).
    const logical = tmpdir();
    const physical = realpathSync(logical);
    expect(projectIdFor(logical)).toBe(projectIdFor(physical));
    // Different directories still differ, and a path that does not exist keeps its text.
    expect(projectIdFor(logical)).not.toBe(projectIdFor(process.cwd()));
    expect(projectIdFor('/no/such/dir/here')).toMatch(/^proj_[0-9a-f]{12}$/);
  });
});

describe('the fallback title from the first message', () => {
  // ACP has no client-side title method, and the plain ACP profile publishes no
  // titles at all — without a fallback every such session is stuck on the client's
  // "New session" (the owner's first report). The first prompt is the only
  // deterministic, local source of a name; an agent title still wins.
  it('flattens to one line, truncates, and refuses an empty prompt', () => {
    expect(derivedTitle('  hello\n\n   world  ')).toBe('hello world');
    expect(derivedTitle('')).toBeUndefined();
    expect(derivedTitle(' \n\t ')).toBeUndefined();
    expect(derivedTitle('x'.repeat(60))).toBe(`${'x'.repeat(48)}…`);
    // Code points, not UTF-16 units: a CJK prompt must not be cut mid-character.
    const cjk = derivedTitle('汉'.repeat(60));
    expect(Array.from(cjk!).length).toBe(49);
    expect(cjk!.endsWith('…')).toBe(true);
  });

  it('titles the session from its first prompt and never re-derives', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    const stream = collectSse(`${url}/api/event`, 6000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await runTurn(url, session, 'Explain the session map');
    await new Promise((resolve) => setTimeout(resolve, 400));

    const info = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data: { title?: string };
    };
    expect(info.data.title).toBe('Explain the session map');
    // The frame that actually moves the tab: the client's store has no case for
    // `session.updated`.
    stream.stop();
    const renamed = stream.frames
      .map((frame) => JSON.parse(frame) as { type: string; data?: { sessionID?: string; title?: string } })
      .filter((event) => event.type === 'session.renamed' && event.data?.sessionID === session);
    expect(renamed.some((event) => event.data?.title === 'Explain the session map')).toBe(true);

    // A later prompt does not rename it again: a title is an identity, not a log.
    await runTurn(url, session, 'Something completely different');
    const after = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data: { title?: string };
    };
    expect(after.data.title).toBe('Explain the session map');
  });

  it('does not re-title a session restored from the map (-s)', async () => {
    // Reported 2026-10-20: `-s ses_acp_…` restored the real title, then the FIRST
    // prompt renamed the tab and the sidebar to the prompt text; a restart restored
    // it. The remembered title is not a default, so the derive fallback must not run.
    const dir = mkdtempSync(join(tmpdir(), 'oac-restored-title-'));
    const mapPath = join(dir, 'sessions.json');
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_keep: {
          acpSessionId: 'agent-keep',
          directory: dir,
          title: 'Original title',
          agent: { command: process.execPath, args: [FAKE_AGENT] },
          updatedAt: 1,
        },
      }),
    );
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: { FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_RESUME: '1' },
        resumeVisibleSessionId: 'ses_keep',
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const url = `http://${host}:${port}`;
      await server.waitForCatalog(5_000);

      const stream = collectSse(`${url}/api/event`, 6000);
      await new Promise((resolve) => setTimeout(resolve, 250));
      await runTurn(url, 'ses_keep', 'this prompt must not rename the restored session');
      await new Promise((resolve) => setTimeout(resolve, 400));

      const info = (await (await fetch(`${url}/api/session/ses_keep`)).json()) as {
        data: { title?: string };
      };
      expect(info.data.title).toBe('Original title');
      stream.stop();
      const renamed = stream.frames
        .map((frame) => JSON.parse(frame) as { type: string; data?: { sessionID?: string; title?: string } })
        .filter((event) => event.type === 'session.renamed' && event.data?.sessionID === 'ses_keep');
      expect(renamed.some((event) => event.data?.title?.includes('must not rename'))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });

  it('keeps the remembered title when a tab is adopted', async () => {
    // The same protection for the tab path (GET /api/session/<id> adoption): the
    // remembered title is written at creation, so the first prompt cannot replace it.
    const dir = mkdtempSync(join(tmpdir(), 'oac-adopted-title-'));
    const mapPath = join(dir, 'sessions.json');
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_keep: {
          acpSessionId: 'agent-keep',
          directory: dir,
          title: 'Adopted title',
          agent: { command: process.execPath, args: [FAKE_AGENT] },
          updatedAt: 1,
        },
      }),
    );
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: { FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_RESUME: '1' },
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const url = `http://${host}:${port}`;
      expect((await fetch(`${url}/api/session/ses_keep`)).status).toBe(200);
      await runTurn(url, 'ses_keep', 'adoption prompt must not rename');
      const info = (await (await fetch(`${url}/api/session/ses_keep`)).json()) as {
        data: { title?: string };
      };
      expect(info.data.title).toBe('Adopted title');
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });

  it('lets the agent title win when it arrives', async () => {
    const url = await start('rich-turn', { FAKE_ACP_TITLE: 'Named by the agent' });
    const session = await createSession(url);
    await runTurn(url, session, 'please name this session');
    await new Promise((resolve) => setTimeout(resolve, 400));
    const info = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data: { title?: string };
    };
    expect(info.data.title).toBe('Named by the agent');
  });

  it('lets a user rename win over the fallback', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    await fetch(`${url}/api/session/${session}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'mine' }),
    });
    await runTurn(url, session, 'this prompt must not rename it');
    const info = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data: { title?: string };
    };
    expect(info.data.title).toBe('mine');
  });
});

describe('continue-mode with nothing to continue', () => {
  it('marks the pre-created record as a NEW conversation, not a lost continuation', async () => {
    // `-c` asks for the previous conversation. When the agent cannot list sessions
    // (or lists none for this directory) the launcher resolves nothing and the
    // client's own `-c` lands on an empty record; unmarked, it looks like a
    // continuation whose history silently vanished.
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1' },
      continueMode: true,
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const listed = (await (await fetch(`http://${host}:${port}/api/session`)).json()) as {
      data: Array<{ title?: string }>;
    };
    expect(listed.data[0]?.title).toMatch(/^\[new conversation\] /);
    expect(logs.some((line) => line.includes('nothing to continue'))).toBe(true);
  });
});

describe('the session map, the one file the bridge writes', () => {
  it('turns a remembered id into the agent id, so session/load can find it', async () => {
    const mapPath = join(mkdtempSync(join(tmpdir(), 'oac-map-')), 'sessions.json');
    // The bridge runs inside this process, so the path has to be in process.env — passing it
    // as bridge env reached only the spawned agent, and the first version of this test wrote
    // to the real state directory instead.
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      // First run: create a session, let the agent answer, and learn the pair.
      const first = await start('rich-turn', {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
      });
      const visible = await createSession(first);
      await runTurn(first, visible);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(existsSync(mapPath)).toBe(true);
      const stored = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<string, { acpSessionId: string }>;
      expect(stored[visible]?.acpSessionId).toBeTruthy();

      // Second run, fresh server, same map: the client asks for the id it remembers and
      // then reads its transcript. The transcript route is what starts lazy ACP loading.
      logs.length = 0;
      const second = await start('rich-turn', {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
      });
      await fetch(`${second}/api/session/${visible}`);
      await fetch(`${second}/api/session/${visible}/message`);
      await new Promise((resolve) => setTimeout(resolve, 200));
      // It resolved the remembered id to the agent's, then actually sent session/load using
      // that id. Before the fix ensureAgent looked only at --session, ignored record.acpSessionId
      // from the map, and silently called session/new instead.
      const storedId = stored[visible]!.acpSessionId;
      expect(logs.some((line) => line.includes(`session map: ${visible} is the agent's ${storedId}`))).toBe(true);
      expect(logs.some((line) => line.includes(`history: asking the agent to load '${storedId}'`))).toBe(true);
      expect(logs.some((line) => line.includes('new agent session'))).toBe(false);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      removeDirSync(dirname(mapPath));
    }
  });
});

describe('a transcript rebuilt by an ACP replay', () => {
  it('names a real model on every replayed message, not the placeholder', async () => {
    const mapPath = join(mkdtempSync(join(tmpdir(), 'oac-replay-')), 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      // Run one: a real turn, with the agent advertising both models and session/load.
      const first = await start('rich-turn', {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
      });
      const visible = await createSession(first);
      await runTurn(first, visible);
      await new Promise((resolve) => setTimeout(resolve, 300));

      const catalog = (await (await fetch(`${first}/api/model`)).json()) as {
        data: Array<{ id?: string; modelID?: string; providerID?: string }>;
      };
      const real = catalog.data.filter((model) => model.providerID !== 'acp');
      expect(real.length).toBeGreaterThan(0);

      // Run two: a fresh bridge over the same map. Closing and reopening the client does exactly
      // this, and the transcript then comes from the agent's `session/load` replay — where entries
      // carry no per-message model and the session has not adopted one yet. Without a real
      // fallback the card footer resolved to `acp/unknown`, even though the live turn was fine.
      logs.length = 0;
      const second = await startLaunched('rich-turn', {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_REPLAY_ON_LOAD: '1',
      });
      expect((await fetch(`${second}/api/session/${visible}`)).status).toBe(200);
      // A launched client resolves the model catalog before the transcript is read (that is what
      // `waitForCatalog()` does for the single-entry launch). Without it this bridge is still on
      // the `acp/default` placeholder, and the point of the test — that a *replayed* entry names a
      // real model — could not be observed at all.
      const items = (await (await fetch(`${second}/api/session/${visible}/message`)).json()) as {
        data: Array<{ type?: string; model?: { providerID?: string; id?: string } }>;
      };
      const assistants = items.data.filter((item) => item.type === 'assistant');
      // eslint-disable-next-line no-console
      expect(assistants.length).toBeGreaterThan(0);
      const keys = new Set(real.map((model) => `${model.providerID}/${model.modelID ?? model.id}`));
      for (const assistant of assistants) {
        expect(assistant.model?.providerID).not.toBe('acp');
        expect(assistant.model?.id).not.toBe('unknown');
        expect(keys.has(`${assistant.model?.providerID}/${assistant.model?.id}`)).toBe(true);
      }
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      removeDirSync(dirname(mapPath));
    }
  });
});

describe('the session map file', () => {
  it('holds only visible-id pairs, with no agent-id self-mappings', async () => {
    const mapPath = join(mkdtempSync(join(tmpdir(), 'oac-selfmap-')), 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const url = await start('rich-turn', {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_MODELS: '1',
      });
      const visible = await createSession(url);
      await runTurn(url, visible);
      await new Promise((resolve) => setTimeout(resolve, 300));

      const stored = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<
        string,
        { acpSessionId?: string }
      >;
      // The pair is what makes `session/load` find the conversation.
      expect(stored[visible]?.acpSessionId).toBeTruthy();
      expect(stored[visible]?.acpSessionId).not.toBe(visible);

      // And nothing maps an id to itself. Measured on the owner's real file: these were 79 of 153
      // rows (52%), dead weight that `flush()`'s `MAX_ENTRIES` truncation could let crowd out real
      // mappings. No client asks for the agent's own id, and the only reverse lookup requires a
      // `ses_` prefix, so a self-mapping could never be read.
      const selfMapped = Object.entries(stored)
        .filter(([key, entry]) => key === entry.acpSessionId)
        .map(([key]) => key);
      expect(selfMapped).toEqual([]);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      removeDirSync(dirname(mapPath));
    }
  });
});

describe('titled sessions discovered from stable ACP session/list', () => {
  it('does not adopt a titled agent session the map has never paired', async () => {
    // The list is still REQUESTED — a resumed session needs it to find its agent id — but
    // nothing is adopted: every launch used to re-import the agent's own sessions as
    // `ses_acp_…` ghosts, so a restore showed tabs nobody opened.
    const url = await start('rich-turn', {
      FAKE_ACP_CAPS_LIST_SESSIONS: '1',
      FAKE_ACP_CAPS_LOAD_SESSION: '1',
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const listed = (await (await fetch(`${url}/api/session`)).json()) as {
      data: Array<{ id: string; title?: string; acpSessionId?: string }>;
    };
    // The title is the fixture's own: `session/list` offered it with that name, and the
    // bridge used to adopt it under a `ses_acp_…` alias.
    expect(listed.data.find((session) => session.title === 'Imported old conversation')).toBeUndefined();
  });

  it('preserves ACP session/list updatedAt on GET /api/session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-list-time-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    const acpUpdatedAt = '2026-01-15T10:00:00Z';
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_old_listed: {
          acpSessionId: 'listed-agent-session-1',
          directory: process.cwd(),
          title: 'Imported old conversation',
          updatedAt: Date.parse('2026-01-10T08:00:00Z'),
          createdAt: Date.parse('2026-01-09T08:00:00Z'),
        },
      }),
      'utf8',
    );
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const url = await start('rich-turn', {
        FAKE_ACP_CAPS_LIST_SESSIONS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_LIST_UPDATED_AT: acpUpdatedAt,
      });
      const listed = (await (await fetch(`${url}/api/session`)).json()) as {
        data: Array<{ id: string; time: { created: number; updated: number } }>;
      };
      const row = listed.data.find((session) => session.id === 'ses_old_listed');
      expect(row).toBeDefined();
      expect(row!.time.updated).toBe(Date.parse(acpUpdatedAt));
      expect(row!.time.created).toBe(Date.parse('2026-01-09T08:00:00Z'));
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });

  it('falls back to SessionMap timestamps when ACP session/list omits or sends invalid updatedAt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-list-fallback-time-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    const mapCreated = Date.parse('2026-02-01T09:00:00Z');
    const mapUpdated = Date.parse('2026-02-03T14:30:00Z');
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_map_dated: {
          acpSessionId: 'listed-agent-session-1',
          directory: process.cwd(),
          title: 'Imported old conversation',
          createdAt: mapCreated,
          updatedAt: mapUpdated,
        },
      }),
      'utf8',
    );
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const urlInvalid = await start('rich-turn', {
        FAKE_ACP_CAPS_LIST_SESSIONS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_LIST_UPDATED_AT: 'not-a-date',
      });
      const listedInvalid = (await (await fetch(`${urlInvalid}/api/session`)).json()) as {
        data: Array<{ id: string; time: { created: number; updated: number } }>;
      };
      const rowInvalid = listedInvalid.data.find((session) => session.id === 'ses_map_dated');
      expect(rowInvalid).toBeDefined();
      expect(rowInvalid!.time.created).toBe(mapCreated);
      expect(rowInvalid!.time.updated).toBe(mapUpdated);

      const urlOmitted = await start('rich-turn', {
        FAKE_ACP_CAPS_LIST_SESSIONS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
      });
      const listedOmitted = (await (await fetch(`${urlOmitted}/api/session`)).json()) as {
        data: Array<{ id: string; time: { created: number; updated: number } }>;
      };
      const rowOmitted = listedOmitted.data.find((session) => session.id === 'ses_map_dated');
      expect(rowOmitted).toBeDefined();
      expect(rowOmitted!.time.created).toBe(mapCreated);
      expect(rowOmitted!.time.updated).toBe(mapUpdated);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });

  const withTempSessionMap = async (
    prefix: string,
    entries: Record<string, unknown>,
    run: () => Promise<void>,
  ): Promise<void> => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    writeFileSync(mapPath, JSON.stringify(entries), 'utf8');
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      await run();
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  };

  const fetchListedTime = async (
    url: string,
    sessionId: string,
  ): Promise<{ created: number; updated: number }> => {
    const listed = (await (await fetch(`${url}/api/session`)).json()) as {
      data: Array<{ id: string; time: { created: number; updated: number } }>;
    };
    const row = listed.data.find((session) => session.id === sessionId);
    expect(row).toBeDefined();
    return row!.time;
  };

  it('preserves historical updatedAt across GET /api/session/:id/message session/load replay', async () => {
    const acpUpdatedAt = '2026-01-15T10:00:00Z';
    const mapCreated = Date.parse('2026-01-09T08:00:00Z');
    const mapUpdated = Date.parse('2026-01-10T08:00:00Z');
    const cases = [
      {
        name: 'discovered via session/list then hydrated via /message',
        sessionId: 'ses_old_listed',
        entries: {
          ses_old_listed: {
            acpSessionId: 'listed-agent-session-1',
            directory: process.cwd(),
            title: 'Imported old conversation',
            createdAt: mapCreated,
            updatedAt: mapUpdated,
            agent: { command: process.execPath, args: [FAKE_AGENT] },
          },
        },
        extra: {
          FAKE_ACP_CAPS_LIST_SESSIONS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_LIST_UPDATED_AT: acpUpdatedAt,
        },
        beforeMessages: async (url: string) => {
          expect((await fetch(`${url}/api/session`)).status).toBe(200);
        },
        expectedCreated: mapCreated,
        expectedUpdated: Date.parse(acpUpdatedAt),
      },
      {
        name: 'adopted directly via GET /api/session/:id then hydrated via /message',
        sessionId: 'ses_old_listed',
        entries: {
          ses_old_listed: {
            acpSessionId: 'listed-agent-session-1',
            directory: process.cwd(),
            title: 'Imported old conversation',
            createdAt: mapCreated,
            updatedAt: mapUpdated,
            agent: { command: process.execPath, args: [FAKE_AGENT] },
          },
        },
        extra: { FAKE_ACP_CAPS_LOAD_SESSION: '1' },
        beforeMessages: async (url: string) => {
          expect((await fetch(`${url}/api/session/ses_old_listed`)).status).toBe(200);
        },
        expectedCreated: mapCreated,
        expectedUpdated: mapUpdated,
      },
      {
        name: 'adopted with updatedAt=0, hydrated via /message first, then repaired by session/list',
        sessionId: 'ses_undated_adopted',
        entries: {
          ses_undated_adopted: {
            acpSessionId: 'listed-agent-session-1',
            directory: process.cwd(),
            title: 'Imported old conversation',
            updatedAt: 0,
            agent: { command: process.execPath, args: [FAKE_AGENT] },
          },
        },
        extra: {
          FAKE_ACP_CAPS_LIST_SESSIONS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_LIST_UPDATED_AT: acpUpdatedAt,
        },
        beforeMessages: async (url: string) => {
          expect((await fetch(`${url}/api/session/ses_undated_adopted`)).status).toBe(200);
        },
        expectedCreated: Date.parse(acpUpdatedAt),
        expectedUpdated: Date.parse(acpUpdatedAt),
      },
    ];

    for (const c of cases) {
      await withTempSessionMap('oac-load-time-', c.entries, async () => {
        const url = await start('rich-turn', c.extra);
        await c.beforeMessages(url);
        expect((await fetch(`${url}/api/session/${c.sessionId}/message?limit=20&order=desc`)).status).toBe(200);
        const time = await fetchListedTime(url, c.sessionId);
        expect(time.created, c.name).toBe(c.expectedCreated);
        expect(time.updated, c.name).toBe(c.expectedUpdated);
      });
    }
  });

  it('clamps created to updated when ACP updatedAt is earlier than SessionMap createdAt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-list-clamp-time-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    const acpUpdatedAt = '2026-01-05T10:00:00Z';
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_clamped: {
          acpSessionId: 'listed-agent-session-1',
          directory: process.cwd(),
          title: 'Imported old conversation',
          createdAt: Date.parse('2026-02-01T09:00:00Z'),
          updatedAt: Date.parse('2026-02-03T14:30:00Z'),
        },
      }),
      'utf8',
    );
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const url = await start('rich-turn', {
        FAKE_ACP_CAPS_LIST_SESSIONS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_LIST_UPDATED_AT: acpUpdatedAt,
      });
      const listed = (await (await fetch(`${url}/api/session`)).json()) as {
        data: Array<{ id: string; time: { created: number; updated: number } }>;
      };
      const row = listed.data.find((session) => session.id === 'ses_clamped');
      expect(row).toBeDefined();
      expect(row!.time.updated).toBe(Date.parse(acpUpdatedAt));
      expect(row!.time.created).toBe(Date.parse(acpUpdatedAt));
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});

describe('remembered session timestamps on adoption and resume', () => {
  it('preserves SessionMap createdAt and updatedAt on GET /api/session/:id adoption and pre-created resume', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-adopt-time-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    const mapCreated = Date.parse('2026-03-01T10:00:00Z');
    const mapUpdated = Date.parse('2026-03-05T16:00:00Z');
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_adopted_old: {
          acpSessionId: 'agent-old-1',
          directory: process.cwd(),
          title: 'Old adopted chat',
          agent: { command: process.execPath, args: [FAKE_AGENT] },
          createdAt: mapCreated,
          updatedAt: mapUpdated,
        },
      }),
      'utf8',
    );
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const urlAdopt = await start('rich-turn');
      const adopted = (await (await fetch(`${urlAdopt}/api/session/ses_adopted_old`)).json()) as {
        data: { id: string; time: { created: number; updated: number } };
      };
      expect(adopted.data.id).toBe('ses_adopted_old');
      expect(adopted.data.time.created).toBe(mapCreated);
      expect(adopted.data.time.updated).toBe(mapUpdated);

      const resumedServer = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: process.cwd(),
        port: 0,
        env: { FAKE_ACP_SCENARIO: 'rich-turn', FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_RESUME: '1' },
        resumeSession: 'agent-old-1',
        resumeVisibleSessionId: 'ses_adopted_old',
        onLog: (line) => logs.push(line),
      });
      servers.push(resumedServer);
      const { host, port } = await resumedServer.listen();
      const urlResume = `http://${host}:${port}`;
      await fetch(`${urlResume}/api/session`);
      const resumed = (await (await fetch(`${urlResume}/api/session/ses_adopted_old`)).json()) as {
        data: { id: string; time: { created: number; updated: number } };
      };
      expect(resumed.data.id).toBe('ses_adopted_old');
      expect(resumed.data.time.created).toBe(mapCreated);
      expect(resumed.data.time.updated).toBe(mapUpdated);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});

describe('post-load session metadata updates', () => {
  it('applies usage and title updates sent after session/load without leaving the session busy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-post-load-meta-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const baseEnv = {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
      };
      const first = await start('rich-turn', baseEnv);
      const warmup = await createSession(first);
      await runTurn(first, warmup);
      const session = await createSession(first);
      await runTurn(first, session);

      const second = await startLaunched('rich-turn', {
        ...baseEnv,
        FAKE_ACP_REPLAY_TOOLS: '1',
        FAKE_ACP_POST_LOAD_META: '1',
      });

      const stream = await sseDuring(second, async () => {
        await fetch(`${second}/api/session/${session}`);
        await messages(second, session);
      });

      const events = stream
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)) as { type: string; data: Record<string, unknown> });

      const active = (await (await fetch(`${second}/api/session/active`)).json()) as {
        data: Record<string, unknown>;
      };
      expect(active.data).toEqual({});

      expect(events.some((event) => event.type === 'session.usage.updated')).toBe(true);
      expect(
        events.some(
          (event) => event.type === 'session.renamed' && event.data['title'] === 'Today News',
        ),
      ).toBe(true);
      expect(events.some((event) => event.type === 'session.execution.started')).toBe(false);
      expect(events.some((event) => event.type === 'turn.wait')).toBe(false);
      expect(
        events.some(
          (event) => event.type === 'session.status' && event.data['status'] === 'busy',
        ),
      ).toBe(false);

      const items = await messages(second, session);
      expect(items).toHaveLength(2);
      const assistant = items.find((item) => item.type === 'assistant') as
        | { time?: { completed?: unknown } }
        | undefined;
      expect(typeof assistant?.time?.completed).toBe('number');
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});

describe('the project surfaces a client builds its sidebar from', () => {
  // ★ Two defects, one symptom: a client asks `/api/location` and `/api/project`, builds a sidebar
  // from them, and only then asks for sessions. Either one answering with nothing — or with an id
  // the other does not agree on — leaves the app with no project and NO conversation at all,
  // which looks exactly like a broken bridge. Measured on opencode desktop.
  it('lists real projects, and the location names the same one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-project-route-'));
    servers.push(
      Object.assign(
        new BridgeServer({
          command: process.execPath,
          args: [FAKE_AGENT],
          directory: dir,
          port: 0,
          env: { FAKE_ACP_MODELS: '1' },
          onLog: () => undefined,
        }),
        {},
      ),
    );
    const server = servers[servers.length - 1]!;
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;

    // An empty list was the old answer; it is what made a client stop before asking for sessions.
    const projects = ((await (await fetch(`${url}/api/project`)).json()) as Array<Record<string, unknown>>);
    expect(Array.isArray(projects)).toBe(true);
    expect(projects.length).toBeGreaterThan(0);
    expect(typeof projects[0]!['id']).toBe('string');

    const location = (await (await fetch(`${url}/api/location`)).json()) as {
      project?: { id?: string; directory?: string };
    };
    // ★ The two must agree. `/var/...` and `/private/var/...` hash differently, and the location
    // used to hash the raw launch string while this route hashed the realpath: same workspace,
    // two ids, and a client looking up the location's id found no project.
    // ★ Look the location's project UP rather than assuming it is first. The list also carries the
    // directories the session map remembers — offering only the ones with a live session made the
    // desktop's project tree empty whenever it was remembering a different directory — so the
    // launch directory is no longer guaranteed to sort first.
    // ★ Match on `canonical`: the published `Project` schema has no `directory`, and the list now
    // answers exactly that schema (`id`, `canonical`, `sandboxes`, `time`). The location's inline
    // project still REQUIRES `directory` — the two shapes differ on purpose, per the spec.
    const matching = projects.find(
      (project) => canonicalPath(String(project['canonical'])) === canonicalPath(dir),
    );
    expect(matching).toBeDefined();
    expect(location.project?.id).toBe(matching!['id']);
    expect(canonicalPath(String(location.project?.directory))).toBe(canonicalPath(dir));
  });
});
