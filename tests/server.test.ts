import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';

import { get as httpGet, type IncomingMessage } from 'node:http';

import { BridgeServer } from '../src/server.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));

const servers: BridgeServer[] = [];

async function start(
  env: Record<string, string> = {},
  resumeSession?: string,
  extra: Record<string, unknown> = {},
): Promise<{ url: string; server: BridgeServer }> {
  const server = new BridgeServer({
    command: process.execPath,
    args: [FAKE_AGENT],
    directory: process.cwd(),
    port: 0,
    env,
    onLog: () => {},
    ...(resumeSession ? { resumeSession } : {}),
    ...extra,
  });
  servers.push(server);
  const { host, port } = await server.listen();
  return { url: `http://${host}:${port}`, server };
}

afterEach(async () => {
  while (servers.length) {
    const server = servers.pop();
    await server?.close();
  }
});

/**
 * A live SSE subscription over `node:http`.
 *
 * `fetch` is deliberately not used here: inside vitest a `text/event-stream`
 * body does not stream chunk by chunk — the reads never resolve, so every
 * assertion times out no matter how correct the bridge is. That is why these
 * cases were skipped while `scripts/e2e-smoke.sh` (raw sockets through curl)
 * passed the same flows. `http.get` gives a real socket, so the gap closes
 * instead of being worked around, and the assertions do not change.
 */
interface StreamEvent {
  id: string;
  type: string;
  data: unknown;
}

function subscribe(url: string, lastEventId?: string): {
  events: StreamEvent[];
  /** Resolves once the hub has registered us — see the note on `ready` below. */
  ready: Promise<void>;
  until: (predicate: (types: string[]) => boolean, timeoutMs?: number) => Promise<StreamEvent[]>;
  close: () => void;
} {
  const events: StreamEvent[] = [];
  const waiters: Array<() => void> = [];
  let buffer = '';
  let response: IncomingMessage | undefined;
  // `httpGet` connects asynchronously: without this, a test that subscribes and
  // immediately acts can lose the very first events to a subscription that is
  // not registered yet. The handler runs `hub.connect()` before writing the
  // response head, so headers arriving means we are in the fan-out list.
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  const request = httpGet(
    `${url}/api/event`,
    lastEventId ? { headers: { 'Last-Event-ID': lastEventId } } : {},
    (incoming) => {
      response = incoming;
      markReady();
      incoming.setEncoding('utf8');
    incoming.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const line = frame.split('\n').find((l) => l.startsWith('data: '));
        if (line) {
          try {
            events.push(JSON.parse(line.slice(6)) as StreamEvent);
          } catch {
            /* a frame split across chunks: the next read completes it */
          }
        }
        for (const wake of waiters.splice(0)) wake();
        index = buffer.indexOf('\n\n');
      }
    });
    },
  );
  // The test closes this on purpose; an error afterwards is not a failure.
  request.on('error', () => {});

  return {
    events,
    ready,
    async until(predicate, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(events.map((event) => event.type)) && Date.now() < deadline) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 25);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      return events;
    },
    close() {
      response?.destroy();
      request.destroy();
    },
  };
}

function openStream(url: string, lastEventId?: string) {
  return subscribe(url, lastEventId);
}

/** Read SSE frames until `predicate` matches or the deadline passes. */
async function readEvents(
  url: string,
  predicate: (types: string[]) => boolean,
  timeoutMs = 10_000,
): Promise<StreamEvent[]> {
  const stream = subscribe(url);
  try {
    return await stream.until(predicate, timeoutMs);
  } finally {
    stream.close();
  }
}

describe('SSE-driven flows', () => {
  it('serves the handshake the client waits for on /api/event', async () => {
    const { url } = await start();
    const events = await readEvents(url, (types) => types.includes('server.connected'));
    expect(events[0]).toMatchObject({ type: 'server.connected' });
  });

  it('replays missed durable events after reconnecting with Last-Event-ID', async () => {
    const { url } = await start();
    const first = openStream(url);
    try {
      await first.ready;
      const firstSession = await createSession(url);
      await first.until((types) => types.includes('session.created'));
      const seen = first.events.find(
        (event) => event.type === 'session.created' && JSON.stringify(event.data).includes(firstSession),
      );
      expect(seen).toBeDefined();

      // The official TUI reconnects its event stream and re-synchronizes active state. The
      // bridge side of that contract is: handshake again, then replay only frames after the
      // supplied event id, in order. Create the next session while no client is connected.
      first.close();
      const missedSession = await createSession(url);
      const second = openStream(url, seen!.id);
      try {
        await second.ready;
        await second.until((types) => types.includes('session.created'));
        expect(second.events[0]).toMatchObject({ type: 'server.connected' });
        const replayed = second.events.find(
          (event) => event.type === 'session.created' && JSON.stringify(event.data).includes(missedSession),
        );
        expect(replayed).toBeDefined();
        expect(second.events.some((event) => event.id === seen!.id)).toBe(false);

        const sessions = (await (await fetch(`${url}/api/session`)).json()) as {
          data: Array<{ id: string }>;
        };
        expect(sessions.data.map((session) => session.id)).toContain(missedSession);
      } finally {
        second.close();
      }
    } finally {
      first.close();
    }
  });

  it('broadcasts one turn to every client attached at the same time', async () => {
    // ★ The TUI, a browser page and the desktop can all sit on one bridge at once — opencode's own
    // server fans events out to a `Set` of subscribers (`packages/server/src/event-feed.ts`), and
    // nothing about one client's presence is supposed to change what another one sees. Measured:
    // two subscribers of one turn received identical event lists.
    const { url } = await start({ FAKE_ACP_MODELS: '1', FAKE_ACP_REPLY: 'everyone-sees-this' });
    const first = openStream(url);
    const second = openStream(url);
    try {
      await first.ready;
      await second.ready;
      const session = await createSession(url);
      await prompt(url, session, 'one turn, two clients');
      await first.until((types) => types.includes('session.execution.succeeded'));
      await second.until((types) => types.includes('session.execution.succeeded'));

      // Both saw the creator event and the turn's end — not "whoever was listening first".
      for (const stream of [first, second]) {
        const types = stream.events.map((event) => event.type);
        expect(types).toContain('session.created');
        expect(types).toContain('session.execution.succeeded');
      }
    } finally {
      first.close();
      second.close();
    }
  });

  it('does not leave a spinner running when the agent ends a turn with a tool open', async () => {
    // ★ kimi's shape, measured against its own wire log: `Bash(detached: true)` reports the START as
    // a completed action, answers `end_turn` immediately, and the real work keeps running with no
    // channel to report back — ACP has no post-turn event and `session/prompt` answers once.
    //
    // We cannot invent that channel. What we must not do is hand the client a tool that stays
    // `in_progress` forever: the person sees a spinner that will never stop, next to a turn that
    // produced nothing, and only finds out by typing another message.
    const { url } = await start({ FAKE_ACP_LEAVE_TOOL_OPEN: '1' });
    const session = await createSession(url);
    const stream = openStream(url);
    try {
      await stream.ready;
      await prompt(url, session, 'start a background task');
      await stream.until((types) => types.includes('session.execution.succeeded'), 20_000);
      const messages = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
        data: Array<{ id?: string }>;
      };
      const statuses: string[] = [];
      for (const info of messages.data ?? []) {
        if (!info.id) continue;
        const detail = (await (await fetch(`${url}/api/session/${session}/message/${info.id}`)).json()) as {
          data?: { content?: Array<{ type?: string; state?: { status?: string } }> };
        };
        for (const part of detail.data?.content ?? []) {
          if (part.type === 'tool' && part.state?.status) statuses.push(part.state.status);
        }
      }
      // It must not be rewritten to a success either: the agent said the turn ended, and inventing
      // "completed" for a task we know nothing about would be a lie the UI cannot take back.
      expect(statuses).not.toContain('pending');
      expect(statuses).not.toContain('in_progress');
    } finally {
      stream.close();
    }
  });

  it('answers every client from the same session state', async () => {
    // There is one copy of the state: whoever asks sees the same sessions, titles and models. That
    // is what makes a browser page and a TUI the same conversation rather than two.
    const { url } = await start({ FAKE_ACP_MODELS: '1', FAKE_ACP_REPLY: 'shared-state' });
    const session = await createSession(url);
    await prompt(url, session, 'same everywhere');
    const [one, two] = await Promise.all([
      (await fetch(`${url}/api/session`)).json(),
      (await fetch(`${url}/api/session`)).json(),
    ]);
    // Two concurrent reads of a SETTLED session must be byte-identical — that is the claim, and
    // `prompt()` above is what makes it hold (it waits for the turn, not for the HTTP response).
    expect(JSON.stringify(one)).toBe(JSON.stringify(two));
    expect((one as { data: Array<{ id: string }> }).data[0].id).toBe(session);
  });

  it('replays a permission settlement and leaves no stale pending permission after reconnect', async () => {
    const { url } = await start({ FAKE_ACP_PERMISSION: 'allow', FAKE_ACP_REPLY: 'done' });
    const session = await createSession(url);
    const first = openStream(url);
    try {
      await first.ready;
      await prompt(url, session, 'needs permission');
      await first.until((types) => types.includes('permission.asked'));
      const asked = first.events.find((event) => event.type === 'permission.asked');
      expect(asked).toBeDefined();
      const requestId = (asked!.data as { id: string }).id;
      first.close();

      const reply = await fetch(`${url}/api/session/${session}/permission/${requestId}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ optionId: 'allow-once' }),
      });
      expect(reply.status).toBe(204);

      const second = openStream(url, asked!.id);
      try {
        await second.ready;
        await second.until((types) => types.includes('permission.replied'));
        expect(second.events.some((event) => event.type === 'permission.replied')).toBe(true);
        const pending = (await (await fetch(`${url}/api/permission/request`)).json()) as { data: unknown[] };
        expect(pending.data).toEqual([]);
      } finally {
        second.close();
      }
    } finally {
      first.close();
    }
  });

  it('replays a form cancellation and leaves no stale pending form after reconnect', async () => {
    const { url } = await start({ FAKE_ACP_ELICIT: 'form' });
    const session = await createSession(url);
    const first = openStream(url);
    try {
      await first.ready;
      await prompt(url, session, 'needs a form');
      await first.until((types) => types.includes('form.created'));
      const created = first.events.find((event) => event.type === 'form.created');
      expect(created).toBeDefined();
      const formId = (created!.data as { form: { id: string } }).form.id;
      first.close();

      const cancel = await fetch(`${url}/api/session/${session}/form/${formId}/cancel`, { method: 'POST' });
      expect(cancel.status).toBe(204);
      const second = openStream(url, created!.id);
      try {
        await second.ready;
        await second.until((types) => types.includes('form.cancelled'));
        expect(second.events.some((event) => event.type === 'form.cancelled')).toBe(true);
        const global = (await (await fetch(`${url}/api/form`)).json()) as { data: unknown[] };
        const scoped = (await (await fetch(`${url}/api/session/${session}/form`)).json()) as { data: unknown[] };
        expect(global.data).toEqual([]);
        expect(scoped.data).toEqual([]);
      } finally {
        second.close();
      }
    } finally {
      first.close();
    }
  });

  it('answers the routes the client needs to start', async () => {
    const { url } = await start();
    const path = await (await fetch(`${url}/path`)).json();
    expect(path).toHaveProperty('directory');
    expect(path).toHaveProperty('worktree');

    const providers = await (await fetch(`${url}/config/providers`)).json();
    expect(providers).toHaveProperty('providers');

    // These must be arrays/objects, never 404: several client screens die on 404.
    for (const route of ['/agent', '/command', '/lsp', '/formatter']) {
      const res = await fetch(`${url}${route}`);
      expect(res.status, route).toBe(200);
      expect(Array.isArray(await res.json()), route).toBe(true);
    }
  });

  it('reports callbacks we never advertised as errors, not silence', async () => {
    const { url } = await start({ FAKE_ACP_CALLBACK: 'fs/read_text_file', FAKE_ACP_REPLY: 'ok' });
    const session = await createSession(url);
    // Subscribe before acting: the hub replays a bounded ring, and a subscriber
    // that arrives afterwards races the very events it means to assert on.
    const reader = openStream(url);
    try {
      await reader.ready;
      await prompt(url, session, 'go');
      // Wait for the turn to *finish*: a callback left unanswered hangs the
      // agent, so "turn.idle arrived" is the assertion that matters. Which frame
      // carries the echo is not: an early `part.updated` has no text yet, and
      // asserting on the first one was this test's own bug.
      const events = await reader.until((types) => types.includes('turn.idle'));
      expect(events.some((event) => JSON.stringify(event).includes('callback:'))).toBe(true);
    } finally {
      reader.close();
    }
  });
});

describe('bridge sessions', () => {
  it('creates a session and lists it back', async () => {
    const { url } = await start();
    const session = await createSession(url);
    expect(session).toMatch(/^ses_/);
    const list = await (await fetch(`${url}/api/session`)).json();
    expect(list.data.map((s: { id: string }) => s.id)).toContain(session);
  });



  it('announces a new session on the event stream', async () => {
    const { url } = await start();
    // Subscribe first so the creation event is observed live, then act.
    const reader = openStream(url);
    try {
      await reader.ready;
      const session = await createSession(url);
      const events = await reader.until((types) => types.includes('session.created'));
      const created = events.find((e) => e.type === 'session.created');
      expect(created).toBeTruthy();
      expect(JSON.stringify(created)).toContain(session);
    } finally {
      reader.close();
    }
  });

  it('records terminal outcome and acknowledges only the observed idle watermark', async () => {
    const { url } = await start({ FAKE_ACP_REPLY: 'done' });
    const session = await createSession(url);
    const reader = openStream(url);
    try {
      await reader.ready;
      await prompt(url, session, 'finish me');
      await reader.until((types) => types.includes('session.execution.succeeded'));
      const info = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
        data: { outcome?: string; time: { idle?: number; viewed?: number } };
      };
      expect(info.data.outcome).toBe('succeeded');
      expect(info.data.time.idle).toEqual(expect.any(Number));

      const view = await fetch(`${url}/api/session/${session}/view`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idle: info.data.time.idle }),
      });
      expect(view.status).toBe(204);
      const events = await reader.until((types) => types.includes('session.viewed'));
      const viewed = events.find((event) => event.type === 'session.viewed');
      expect(viewed?.data).toMatchObject({ sessionID: session, idle: info.data.time.idle });
      const acknowledged = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
        data: { time: { idle?: number; viewed?: number } };
      };
      expect(acknowledged.data.time.viewed).toBe(acknowledged.data.time.idle);

      // A stale acknowledgement is a harmless 204 but must not claim a newer terminal
      // transition has been viewed.
      const stale = await fetch(`${url}/api/session/${session}/view`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idle: (info.data.time.idle ?? 0) - 1 }),
      });
      expect(stale.status).toBe(204);
      const afterStale = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
        data: { time: { idle?: number; viewed?: number } };
      };
      expect(afterStale.data.time.viewed).toBe(info.data.time.idle);
    } finally {
      reader.close();
    }
  });

  it('streams a reply as deltas and finishes the turn', async () => {
    const { url } = await start({ FAKE_ACP_REPLY: 'hello world', FAKE_ACP_CHUNK_SIZE: '5' });
    const session = await createSession(url);
    const reader = openStream(url);
    try {
      await reader.ready;
      await prompt(url, session, 'hi');
      const events = await reader.until((types) => types.includes('turn.idle'), 10_000);
      expect(events.filter((e) => e.type === 'message.part.delta').length).toBeGreaterThan(0);
      expect(events.some((e) => e.type === 'turn.wait')).toBe(true);
      expect(events.some((e) => e.type === 'turn.idle')).toBe(true);
    } finally {
      reader.close();
    }
  });

  it('surfaces a permission request and accepts a reply', async () => {
    const { url } = await start({ FAKE_ACP_PERMISSION: 'allow', FAKE_ACP_REPLY: 'done' });
    const session = await createSession(url);
    // One subscription for the whole flow: the hub does not replay its ring to a
    // subscriber that arrives later, so a second `readEvents` after the reply
    // could never see the earlier `permission.replied` — which is exactly how
    // this test used to fail.
    const reader = openStream(url);
    try {
      await reader.ready;
      await prompt(url, session, 'do it');

      const asked = await reader.until((types) => types.includes('permission.asked'));
      const event = asked.find((e) => e.type === 'permission.asked');
      expect(event).toBeTruthy();
      const requestId = (event!.data as { id: string }).id;

      const reply = await fetch(`${url}/api/session/${session}/permission/${requestId}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ optionId: 'allow-once' }),
      });
      expect(reply.status).toBe(204);

      // A second reply is an expired request. The official TUI suite has a case for a
      // permission that expired before its reply, and it needs a terminal answer: a silent
      // 204 leaves the dialog believing it answered. The form route already answers 404 here.
      const expired = await fetch(`${url}/api/session/${session}/permission/${requestId}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ optionId: 'allow-once' }),
      });
      expect(expired.status).toBe(404);

      const settled = await reader.until((types) => types.includes('turn.idle'));
      expect(settled.some((e) => e.type === 'permission.replied')).toBe(true);
    } finally {
      reader.close();
    }
  });

  it('answers with a 400 when a prompt has no parts', async () => {
    const { url } = await start();
    const session = await createSession(url);
    const res = await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
  });

  it('adopts an unknown session instead of pretending — and says so if the agent cannot', async () => {
    const { url } = await start();
    const res = await fetch(`${url}/api/session/does-not-exist/message`);
    expect(res.status).toBe(404);
  });
});

// ------------------------------------------------------------------ helpers

/**
 * Wait until the bridge reports this session as running. A fixed sleep before an interrupt
 * guessed how fast a turn starts, and under a full-suite load the guess lost: the interrupt
 * landed before the turn was busy and was answered `{interrupted: false}` — a failure that
 * appeared only when the whole suite ran, never alone.
 */
async function waitUntilRunning(url: string, sessionId: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const active = (await (await fetch(`${url}/api/session/active`)).json()) as { data?: Record<string, unknown> };
    if (active.data && sessionId in active.data) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`session ${sessionId} never became active`);
}

async function createSession(url: string): Promise<string> {
  const res = await fetch(`${url}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'test' }),
  });
  const body = (await res.json()) as { data: { id: string } };
  return body.data.id;
}

/**
 * Send a prompt and wait until the TURN is over, not just the HTTP response.
 *
 * The response to `POST …/prompt` is a placeholder that comes back when the turn starts — the
 * agent is still working. Reading session state right after it therefore races the turn's own
 * writes: `outcome` and `time.idle` appear a moment later, and two reads a few milliseconds apart
 * disagree. Measured: "answers every client from the same session state" failed one run in three
 * because one read landed before the turn closed and one after.
 */
async function prompt(url: string, sessionId: string, text: string): Promise<void> {
  await fetch(`${url}/api/session/${sessionId}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ parts: [{ type: 'text', text }] }),
  });
  // ★ A turn that stops for PERMISSION or a FORM never settles without help, and several tests
  // here rely on exactly that — so this waits only briefly and never fails. It is enough for the
  // case it exists for: a turn that runs to completion settles in milliseconds, and the tests that
  // block on a dialog were already waiting on it through their own stream.
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const body = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
      data?: { outcome?: unknown };
    };
    if (body.data?.outcome !== undefined) return;
    await new Promise((done) => setTimeout(done, 20));
  }
}

describe('session.interrupt', () => {
  /**
   * The client decodes `{interrupted: boolean}` here and treats anything else as
   * a protocol error — the real TUI logged `UnexpectedStatus: 204` on every
   * cancel while this route answered `noContent()`.
   */
  const createSession = async (url: string): Promise<string> => {
    const response = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    return ((await response.json()) as { data: { id: string } }).data.id;
  };

  it('does not leave an optimistic user row after a rejected prompt', async () => {
    const { url } = await start();
    const session = await createSession(url);
    const rejected = await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'msg_rejected_prompt', parts: [] }),
    });
    expect(rejected.status).toBe(400);
    const transcript = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
      data: Array<{ id: string }>;
    };
    expect(transcript.data.map((message) => message.id)).not.toContain('msg_rejected_prompt');
  });

  it('answers 200 with a body, and an idle session is not "interrupted"', async () => {
    const { url } = await start();
    const sessionID = await createSession(url);

    const interrupted = await fetch(`${url}/api/session/${sessionID}/interrupt`, { method: 'POST' });
    expect(interrupted.status).toBe(200);
    expect(await interrupted.json()).toEqual({ interrupted: false });

    // The older spelling keeps working, with the same body.
    const legacy = await fetch(`${url}/api/session/${sessionID}/abort`, { method: 'POST' });
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toEqual({ interrupted: false });
  });

  it('reports true while a turn is running, and settles it', async () => {
    const { url } = await start({ FAKE_ACP_HANG: '1' });
    const sessionID = await createSession(url);

    // Not awaited yet: this turn never ends on its own.
    const pending = fetch(`${url}/api/session/${sessionID}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hold this open' }),
    });
    await waitUntilRunning(url, sessionID);

    const interrupted = await fetch(`${url}/api/session/${sessionID}/interrupt`, { method: 'POST' });
    expect(interrupted.status).toBe(200);
    expect(await interrupted.json()).toEqual({ interrupted: true });

    // Cancelling is what lets the prompt request finish at all.
    expect((await pending).status).toBe(200);
  });

  it('interrupts only the targeted session while another session remains active', async () => {
    const { url } = await start({ FAKE_ACP_HANG: '1' });
    const first = await createSession(url);
    const second = await createSession(url);
    const firstPrompt = fetch(`${url}/api/session/${first}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hold first' }),
    });
    const secondPrompt = fetch(`${url}/api/session/${second}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hold second' }),
    });
    await waitUntilRunning(url, first);
    await waitUntilRunning(url, second);

    const before = (await (await fetch(`${url}/api/session/active`)).json()) as { data: Record<string, unknown> };
    expect(before.data).toHaveProperty(first);
    expect(before.data).toHaveProperty(second);

    const interrupted = await fetch(`${url}/api/session/${first}/interrupt`, { method: 'POST' });
    expect(await interrupted.json()).toEqual({ interrupted: true });
    // Prompt HTTP is only an acknowledgement; wait for the agent cancellation callback to
    // run translator.endTurn and remove the first session from the active snapshot.
    expect((await firstPrompt).status).toBe(200);
    let after: { data: Record<string, unknown> } | undefined;
    for (let attempt = 0; attempt < 30; attempt++) {
      after = (await (await fetch(`${url}/api/session/active`)).json()) as { data: Record<string, unknown> };
      if (!(first in after.data)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(after!.data).not.toHaveProperty(first);
    expect(after!.data).toHaveProperty(second);

    await fetch(`${url}/api/session/${second}/interrupt`, { method: 'POST' });
    expect((await secondPrompt).status).toBe(200);
  });
});

describe('permission reply payloads', () => {
  async function runPermissionReply(
    env: Record<string, string>,
    replyBody: unknown,
  ): Promise<{ outcome: unknown; events: StreamEvent[] }> {
    const { url } = await start({ FAKE_ACP_PERMISSION: 'allow', FAKE_ACP_REPLY: 'done', ...env });
    const session = await createSession(url);
    const reader = openStream(url);
    try {
      await reader.ready;
      await prompt(url, session, 'risky op');
      const asked = await reader.until((types) => types.includes('permission.asked'));
      const requestId = (asked.find((e) => e.type === 'permission.asked')!.data as { id: string }).id;
      const reply = await fetch(`${url}/api/session/${session}/permission/${requestId}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(replyBody),
      });
      expect(reply.status).toBe(204);
      const events = await reader.until((types) => types.includes('turn.idle'));
      const text = events
        .filter((e) => e.type === 'session.text.delta')
        .map((e) => String((e.data as { delta?: string }).delta ?? ''))
        .join('');
      const match = /PERM (\{.*?\})/.exec(text);
      expect(match, `expected PERM outcome in text: ${text}`).toBeTruthy();
      return { outcome: JSON.parse(match![1]!), events };
    } finally {
      reader.close();
    }
  }

  it.each([
    {
      label: '{ decision: "once" } picks allow_once',
      env: { FAKE_ACP_PERMISSION_OPTIONS: 'always' },
      body: { decision: 'once' },
      expected: { outcome: 'selected', optionId: 'allow-once' },
      toolEvent: 'session.tool.success',
    },
    {
      label: '{ decision: "always" } picks allow_always when offered',
      env: { FAKE_ACP_PERMISSION_OPTIONS: 'always' },
      body: { decision: 'always' },
      expected: { outcome: 'selected', optionId: 'allow-always' },
      toolEvent: 'session.tool.success',
    },
    {
      label: '{ decision: "always" } falls back to allow_once when allow_always is absent',
      env: {},
      body: { decision: 'always' },
      expected: { outcome: 'selected', optionId: 'allow-once' },
      toolEvent: 'session.tool.success',
    },
    {
      label: '{ decision: "reject" } picks reject_once instead of allow_once',
      env: { FAKE_ACP_PERMISSION_OPTIONS: 'always' },
      body: { decision: 'reject', message: 'do not run' },
      expected: { outcome: 'selected', optionId: 'reject-once' },
      toolEvent: 'session.tool.failed',
    },
    {
      label: '{ decision: "reject" } falls back to reject_always when reject_once is absent',
      env: { FAKE_ACP_PERMISSION_OPTIONS: 'reject-always-only' },
      body: { decision: 'reject' },
      expected: { outcome: 'selected', optionId: 'reject-always' },
      toolEvent: 'session.tool.failed',
    },
    {
      label: '{ decision: "reject" } resolves cancelled (never options[0]) when no reject option is offered',
      env: { FAKE_ACP_PERMISSION_OPTIONS: 'allow-only' },
      body: { decision: 'reject' },
      expected: { outcome: 'cancelled' },
      toolEvent: 'session.tool.failed',
    },
    {
      label: 'legacy { reply: "always" } picks allow_always',
      env: { FAKE_ACP_PERMISSION_OPTIONS: 'always' },
      body: { reply: 'always' },
      expected: { outcome: 'selected', optionId: 'allow-always' },
      toolEvent: 'session.tool.success',
    },
    {
      label: 'legacy { response: "reject" } picks reject_once',
      env: {},
      body: { response: 'reject' },
      expected: { outcome: 'selected', optionId: 'reject-once' },
      toolEvent: 'session.tool.failed',
    },
    {
      label: 'legacy { outcome: "cancelled" } resolves cancelled (never options[0])',
      env: {},
      body: { outcome: 'cancelled' },
      expected: { outcome: 'cancelled' },
      toolEvent: 'session.tool.failed',
    },
    {
      label: 'unknown decision fails closed with cancelled instead of options[0]',
      env: {},
      body: { decision: 'something-unexpected' },
      expected: { outcome: 'cancelled' },
      toolEvent: 'session.tool.failed',
    },
    {
      label: 'empty body {} fails closed with cancelled instead of options[0]',
      env: {},
      body: {},
      expected: { outcome: 'cancelled' },
      toolEvent: 'session.tool.failed',
    },
  ])('$label', async ({ env, body, expected, toolEvent }) => {
    const { outcome, events } = await runPermissionReply(env, body);
    expect(outcome).toEqual(expected);
    expect(events.some((e) => e.type === toolEvent)).toBe(true);
  });
});

describe('rich permission prompts', () => {
  // ★ 60 s, not the suite's 20 s: this test opens an SSE stream, drives several HTTP routes and a
  // permission round trip. On the Windows VM under a loaded gate it crossed 20 s and failed as
  // "Test timed out" while every assertion passed on the next run — measured once in the 106ab5c
  // gate (the only failure in 784 tests).
  it('emits rich Permission.Request across SSE, GET routes, source linkage, save, and bridge logs', { timeout: 60_000 }, async () => {
    const logs: string[] = [];
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: {
        FAKE_ACP_PERMISSION: 'allow',
        FAKE_ACP_PERMISSION_OPTIONS: 'always',
        FAKE_ACP_PERMISSION_RICH: '1',
        FAKE_ACP_REPLY: 'done',
      },
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;

    const session = await createSession(url);
    const reader = openStream(url);
    try {
      await reader.ready;
      await prompt(url, session, 'edit demo.ts');
      const askedEvents = await reader.until((types) => types.includes('permission.asked'));
      const started = askedEvents.find((e) => e.type === 'session.tool.input.started')?.data as
        | { id: string; tool: string }
        | undefined;
      const partUpdated = askedEvents.find(
        (e) => e.type === 'message.part.updated' && (e.data as { part?: { id?: string } })?.part?.id === started?.id,
      )?.data as { part: { id: string; messageID: string } } | undefined;
      const asked = askedEvents.find((e) => e.type === 'permission.asked')!.data as Record<string, unknown>;

      expect(asked['action']).toBe('edit');
      expect(asked['save']).toEqual(['*']);
      expect(asked['resources']).toEqual([`${process.cwd()}/demo.ts`]);
      expect(asked['source']).toEqual({
        type: 'tool',
        id: started!.id,
        messageID: partUpdated!.part.messageID,
      });
      const files = (asked['metadata'] as Record<string, unknown>)?.['files'] as Array<Record<string, unknown>>;
      expect(files).toHaveLength(1);
      expect(files[0]).toMatchObject({ type: 'update', relativePath: 'demo.ts' });

      const globalRes = (await (await fetch(`${url}/api/permission/request`)).json()) as { data: unknown[] };
      const sessionRes = (await (await fetch(`${url}/api/session/${session}/permission`)).json()) as { data: unknown[] };
      expect(globalRes.data).toEqual([asked]);
      expect(sessionRes.data).toEqual([asked]);

      expect(
        logs.some((line) =>
          line.includes(`[bridge] permission ${String(asked['id'])}: action=edit options=[allow_once:allow-once, allow_always:allow-always, reject_once:reject-once]`),
        ),
      ).toBe(true);

      const reply = await fetch(`${url}/api/session/${session}/permission/${String(asked['id'])}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'always' }),
      });
      expect(reply.status).toBe(204);
      const settled = await reader.until((types) => types.includes('turn.idle'));
      const replyText = settled
        .filter((e) => e.type === 'session.text.delta')
        .map((e) => String((e.data as { delta?: string }).delta ?? ''))
        .join('');
      expect(replyText).toContain('"optionId":"allow-always"');

      const nextReader = openStream(url);
      try {
        await nextReader.ready;
        await prompt(url, session, 'shell echo hello');
        const shellAskedEvents = await nextReader.until((types) => types.includes('permission.asked'));
        const shellAsked = shellAskedEvents.find((e) => e.type === 'permission.asked')!.data as Record<string, unknown>;
        expect(shellAsked['action']).toBe('shell');
        expect(shellAsked['resources']).toEqual(['echo hello-perm']);
        expect(shellAsked['save']).toEqual(['*']);

        const shellReply = await fetch(`${url}/api/session/${session}/permission/${String(shellAsked['id'])}/reply`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision: 'once' }),
        });
        expect(shellReply.status).toBe(204);
        await nextReader.until((types) => types.includes('turn.idle'));
      } finally {
        nextReader.close();
      }
    } finally {
      reader.close();
    }
  });
});

describe('out-of-turn wakeups', () => {
  it('settles out-of-turn wakeup bursts to idle after tools finish and drains queued prompts', async () => {
    const { url } = await start(
      {
        FAKE_ACP_REPLY: 'TURN_ONE_OK',
        FAKE_ACP_OUT_OF_TURN_DELAY_MS: '40',
        FAKE_ACP_OUT_OF_TURN_TOOL_MS: '120',
        FAKE_ACP_OUT_OF_TURN_TEXT: 'TIMER_TICK_DONE',
      },
      undefined,
      { outOfTurnIdleMs: process.platform === 'win32' ? 200 : 60 },
    );
    const session = await createSession(url);
    const stream = openStream(url);
    await stream.ready;
    try {
      await prompt(url, session, 'turn one');
      await stream.until((types) => types.filter((t) => t === 'session.execution.succeeded').length >= 1);

      // Wait for the out-of-turn tool to start, then queue a user prompt mid-wakeup.
      await stream.until((types) => types.filter((t) => t === 'session.execution.started').length >= 2);
      await stream.until((types) => types.includes('session.tool.input.started'));

      // The out-of-turn turn must NOT settle while its tool is still running.
      expect(stream.events.filter((e) => e.type === 'session.execution.succeeded')).toHaveLength(1);

      await prompt(url, session, 'after timer');

      // Once the out-of-turn tool finishes + quiescence elapses, the wakeup settles (succeeded #2),
      // and the queued prompt automatically delivers and settles (succeeded #3).
      await stream.until((types) => types.filter((t) => t === 'session.execution.succeeded').length >= 3, 4_000);
      expect(stream.events.filter((e) => e.type === 'session.execution.succeeded').length).toBeGreaterThanOrEqual(3);

      const active = (await (await fetch(`${url}/api/session/active`)).json()) as { data: Record<string, unknown> };
      expect(active.data).toEqual({});

      const messages = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
        data: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
      };
      const allText = messages.data
        .flatMap((m) => m.content ?? [])
        .filter((p) => p.type === 'text')
        .map((p) => p.text ?? '')
        .join('\n');
      expect(allText).toContain('TIMER_TICK_DONE');
      expect(allText).toContain('TURN_ONE_OK');
    } finally {
      stream.close();
    }
  });

  it('interrupts an active out-of-turn wakeup immediately on POST /interrupt', async () => {
    const { url } = await start(
      {
        FAKE_ACP_REPLY: 'TURN_ONE_OK',
        FAKE_ACP_OUT_OF_TURN_DELAY_MS: '40',
        FAKE_ACP_OUT_OF_TURN_TOOL_MS: '4000',
        FAKE_ACP_OUT_OF_TURN_TEXT: 'SHOULD_NOT_ARRIVE',
      },
      undefined,
      { outOfTurnIdleMs: 60 },
    );
    const session = await createSession(url);
    const stream = openStream(url);
    await stream.ready;
    try {
      await prompt(url, session, 'turn one');
      await stream.until((types) => types.filter((t) => t === 'session.execution.succeeded').length >= 1);
      await stream.until((types) => types.includes('session.tool.input.started'));

      const interruptRes = await fetch(`${url}/api/session/${session}/interrupt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(interruptRes.status).toBe(200);
      expect(await interruptRes.json()).toMatchObject({ interrupted: true });

      await stream.until((types) => types.includes('session.execution.interrupted'), 4_000);
      expect(stream.events.some((e) => e.type === 'session.execution.interrupted')).toBe(true);
      // ★ Poll rather than read once: the interrupted event reaches SSE a moment before the bridge
      // clears its `active` entry, and on a loaded Windows VM the one-shot read saw `running`
      // (1 failure in 785, green in isolation three times). The assertion is still "the interrupt
      // cleared it", only with a deadline.
      let active: { data: Record<string, unknown> } = { data: {} };
      for (let attempt = 0; attempt < 40; attempt += 1) {
        active = (await (await fetch(`${url}/api/session/active`)).json()) as {
          data: Record<string, unknown>;
        };
        if (Object.keys(active.data).length === 0) break;
        await new Promise((done) => setTimeout(done, 125));
      }
      expect(active.data).toEqual({});
    } finally {
      stream.close();
    }
  });
});

interface ServerTestInternals {
  state: {
    createSession: (
      loc: unknown,
      title?: string,
      id?: string,
    ) => { session: { id: string; parentID?: string }; acpSessionId?: string };
  };
  location: unknown;
  agents: Map<string, { listenerCount: (event: string) => number }>;
  pools: Map<string, unknown>;
  translators: Map<string, unknown>;
  wiredTranslators: Map<string, unknown>;
  sessionMap: { acpIdFor: (id: string) => string | undefined };
  attachTranslator: (record: unknown, agent: unknown) => unknown;
}

function serverInternals(server: BridgeServer): ServerTestInternals {
  return server as unknown as ServerTestInternals;
}

function attachTestChildSession(
  internals: ServerTestInternals,
  parentId: string,
  childId: string,
  acpSessionId: string,
  agent: unknown,
): void {
  const child = internals.state.createSession(internals.location, childId, childId);
  child.session.parentID = parentId;
  child.acpSessionId = acpSessionId;
  internals.agents.set(childId, agent as { listenerCount: (event: string) => number });
  internals.attachTranslator(child, agent);
}

async function waitForLog(logs: string[], pattern: RegExp, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (logs.some((line) => pattern.test(line))) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for log matching ${pattern}; saw:\n${logs.join('\n')}`);
}

describe('pooled AcpClient disposal on DELETE /api/session/:id', () => {
  it('keeps the shared pooled AcpClient alive for sibling sessions and detaches deleted listeners', async () => {
    const logs: string[] = [];
    const { url, server } = await start({ FAKE_ACP_REPLY: 'POOLED_STILL_ALIVE' }, undefined, {
      onLog: (line) => logs.push(line),
    });
    const sessionA = await createSession(url);
    const sessionB = await createSession(url);

    const stream = openStream(url);
    await stream.ready;
    try {
      await prompt(url, sessionA, 'turn on A');
      await stream.until((types) => types.filter((t) => t === 'turn.idle').length >= 1);
      await prompt(url, sessionB, 'turn on B');
      await stream.until((types) => types.filter((t) => t === 'turn.idle').length >= 2);

      const internals = serverInternals(server);
      const pooledAgent = internals.agents.get(sessionB);
      expect(pooledAgent).toBeDefined();
      expect(internals.agents.get(sessionA)).toBe(pooledAgent);
      expect(pooledAgent!.listenerCount('update')).toBe(1);
      expect(pooledAgent!.listenerCount('child')).toBe(1);

      const infoA = (await (await fetch(`${url}/api/session/${sessionA}`)).json()) as {
        data: { acpSessionId?: string };
      };
      const infoB = (await (await fetch(`${url}/api/session/${sessionB}`)).json()) as {
        data: { acpSessionId?: string };
      };
      expect(infoA.data.acpSessionId).toBe('fake-session-1');
      expect(infoB.data.acpSessionId).toBe('fake-session-2');

      const del = await fetch(`${url}/api/session/${sessionA}`, { method: 'DELETE' });
      expect(del.status).toBe(204);
      expect((await fetch(`${url}/api/session/${sessionA}`)).status).toBe(404);
      expect(internals.agents.get(sessionB)).toBe(pooledAgent);
      expect(pooledAgent!.listenerCount('update')).toBe(1);
      expect(pooledAgent!.listenerCount('child')).toBe(1);
      await waitForLog(logs, /agent released session fake-session-1/);

      // Sibling B must continue running turns on the SAME pooled AcpClient without spawning or exiting.
      expect(logs.some((line) => line.includes('agent exited'))).toBe(false);

      await prompt(url, sessionB, 'second turn on B');
      await stream.until((types) => types.filter((t) => t === 'turn.idle').length >= 3, 5_000);

      expect(internals.agents.get(sessionB)).toBe(pooledAgent);
      const msgsB = (await (await fetch(`${url}/api/session/${sessionB}/message`)).json()) as {
        data: Array<{ role?: string; error?: unknown; content?: Array<{ text?: string }> }>;
      };
      const assistantsB = msgsB.data.filter((m) => m.role === 'assistant');
      expect(assistantsB).toHaveLength(2);
      expect(assistantsB.every((m) => !m.error && JSON.stringify(m.content).includes('POOLED_STILL_ALIVE'))).toBe(true);
      expect(logs.some((line) => line.includes('agent exited'))).toBe(false);
    } finally {
      stream.close();
    }
  });

  it('evicts this.pools synchronously and spawns a fresh AcpClient after deleting the last session', async () => {
    const logs: string[] = [];
    const { url, server } = await start({ FAKE_ACP_REPLY: 'POOLED_FRESH_SPAWN' }, undefined, {
      onLog: (line) => logs.push(line),
    });
    const sessionA = await createSession(url);
    const sessionB = await createSession(url);

    const stream = openStream(url);
    await stream.ready;
    try {
      await prompt(url, sessionA, 'turn on A');
      await stream.until((types) => types.filter((t) => t === 'turn.idle').length >= 1);
      await prompt(url, sessionB, 'turn on B');
      await stream.until((types) => types.filter((t) => t === 'turn.idle').length >= 2);

      const internals = serverInternals(server);
      const firstAgent = [...internals.pools.values()][0];
      expect(firstAgent).toBeDefined();

      expect((await fetch(`${url}/api/session/${sessionA}`, { method: 'DELETE' })).status).toBe(204);
      await waitForLog(logs, /agent released session fake-session-1/);
      expect(internals.pools.size).toBe(1);
      expect(logs.some((line) => line.includes('agent exited'))).toBe(false);

      // Delete the last reference, verify synchronous pool eviction, and immediately open a new session.
      expect((await fetch(`${url}/api/session/${sessionB}`, { method: 'DELETE' })).status).toBe(204);
      expect(internals.pools.size).toBe(0);

      const sessionC = await createSession(url);
      await prompt(url, sessionC, 'turn on C');
      await stream.until((types) => types.filter((t) => t === 'turn.idle').length >= 3, 5_000);

      await waitForLog(logs, /agent released session fake-session-2/);
      await waitForLog(logs, /agent exited code=/);

      expect(internals.pools.size).toBe(1);
      expect([...internals.pools.values()][0]).not.toBe(firstAgent);
      const infoC = (await (await fetch(`${url}/api/session/${sessionC}`)).json()) as {
        data: { acpSessionId?: string };
      };
      expect(infoC.data.acpSessionId).toBe('fake-session-1');

      const msgsC = (await (await fetch(`${url}/api/session/${sessionC}/message`)).json()) as {
        data: Array<{ role?: string; error?: unknown; content?: Array<{ text?: string }> }>;
      };
      const assistantsC = msgsC.data.filter((m) => m.role === 'assistant');
      expect(assistantsC).toHaveLength(1);
      expect(assistantsC[0]?.error).toBeUndefined();
      expect(JSON.stringify(assistantsC[0]?.content)).toContain('POOLED_FRESH_SPAWN');
    } finally {
      stream.close();
    }
  });

  it('cascades DELETE to parentID descendant SessionRecords and disposes the shared pooled AcpClient without leaking', async () => {
    const logs: string[] = [];
    const { url, server } = await start({ FAKE_ACP_REPLY: 'CASCADE_CLEAN_OK' }, undefined, {
      onLog: (line) => logs.push(line),
    });
    const parentId = await createSession(url);
    const stream = openStream(url);
    await stream.ready;
    try {
      await prompt(url, parentId, 'parent turn');
      await stream.until((types) => types.filter((t) => t === 'turn.idle').length >= 1);

      const internals = serverInternals(server);
      const pooledAgent = internals.agents.get(parentId);
      expect(pooledAgent).toBeDefined();

      attachTestChildSession(internals, parentId, 'ses_child_1', 'fake-child-1', pooledAgent);
      attachTestChildSession(internals, 'ses_child_1', 'ses_grandchild_1', 'fake-grandchild-1', pooledAgent);
      expect(pooledAgent!.listenerCount('update')).toBe(1);

      const childList = (await (await fetch(`${url}/api/session?parentID=${parentId}`)).json()) as {
        data: Array<{ id: string }>;
      };
      expect(childList.data.map((s) => s.id)).toEqual(['ses_child_1']);

      expect((await fetch(`${url}/api/session/${parentId}`, { method: 'DELETE' })).status).toBe(204);
      expect((await fetch(`${url}/api/session/${parentId}`)).status).toBe(404);
      expect((await fetch(`${url}/api/session/ses_child_1`)).status).toBe(404);
      expect((await fetch(`${url}/api/session/ses_grandchild_1`)).status).toBe(404);
      expect(internals.agents.size).toBe(0);
      expect(internals.pools.size).toBe(0);
      expect(internals.translators.size).toBe(0);
      expect(internals.wiredTranslators.size).toBe(0);
      expect(internals.sessionMap.acpIdFor(parentId)).toBeUndefined();
      expect(internals.sessionMap.acpIdFor('ses_child_1')).toBeUndefined();
      expect(pooledAgent!.listenerCount('update')).toBe(0);
      expect(pooledAgent!.listenerCount('child')).toBe(0);

      // `GET /api/session` recreates an empty pre-created shell when 0 sessions remain,
      // which must not include any deleted parent/descendant ids.
      const remaining = (await (await fetch(`${url}/api/session`)).json()) as { data: Array<{ id: string }> };
      expect(remaining.data.map((s) => s.id)).not.toContain(parentId);
      expect(remaining.data.map((s) => s.id)).not.toContain('ses_child_1');
      expect(remaining.data.map((s) => s.id)).not.toContain('ses_grandchild_1');

      await waitForLog(logs, /agent exited code=/);
      const releaseLines = logs.filter((line) => /agent (?:released session|could not release)/.test(line));
      expect(releaseLines.some((line) => line.includes('fake-grandchild-1'))).toBe(true);
      expect(releaseLines.some((line) => line.includes('fake-child-1'))).toBe(true);
      expect(releaseLines.some((line) => line.includes('fake-session-1'))).toBe(true);

      const nextId = await createSession(url);
      await prompt(url, nextId, 'after cascade');
      await stream.until((types) => types.filter((t) => t === 'turn.idle').length >= 2, 5_000);
      const nextInfo = (await (await fetch(`${url}/api/session/${nextId}`)).json()) as {
        data: { acpSessionId?: string };
      };
      expect(nextInfo.data.acpSessionId).toBe('fake-session-1');
    } finally {
      stream.close();
    }
  });

  it('keeps the parent and pooled AcpClient alive when deleting only a child session', async () => {
    const logs: string[] = [];
    const { url, server } = await start({ FAKE_ACP_REPLY: 'PARENT_SURVIVES_CHILD_DELETE' }, undefined, {
      onLog: (line) => logs.push(line),
    });
    const parentId = await createSession(url);
    const stream = openStream(url);
    await stream.ready;
    try {
      await prompt(url, parentId, 'parent turn 1');
      await stream.until((types) => types.filter((t) => t === 'turn.idle').length >= 1);

      const internals = serverInternals(server);
      const pooledAgent = internals.agents.get(parentId);
      attachTestChildSession(internals, parentId, 'ses_only_child', 'fake-only-child', pooledAgent);
      expect(pooledAgent!.listenerCount('update')).toBe(1);

      expect((await fetch(`${url}/api/session/ses_only_child`, { method: 'DELETE' })).status).toBe(204);
      expect((await fetch(`${url}/api/session/ses_only_child`)).status).toBe(404);
      expect((await fetch(`${url}/api/session/${parentId}`)).status).toBe(200);
      expect(internals.agents.get(parentId)).toBe(pooledAgent);
      expect(pooledAgent!.listenerCount('update')).toBe(1);
      expect(pooledAgent!.listenerCount('child')).toBe(1);
      expect(logs.some((line) => line.includes('agent exited'))).toBe(false);

      await prompt(url, parentId, 'parent turn 2');
      await stream.until((types) => types.filter((t) => t === 'turn.idle').length >= 2, 5_000);
      const msgs = (await (await fetch(`${url}/api/session/${parentId}/message`)).json()) as {
        data: Array<{ role?: string; error?: unknown }>;
      };
      expect(msgs.data.filter((m) => m.role === 'assistant' && !m.error)).toHaveLength(2);
      expect(logs.some((line) => line.includes('agent exited'))).toBe(false);
    } finally {
      stream.close();
    }
  });

  it('evicts and disposes AcpClient without leaking agents when DELETE races an in-flight session/new', async () => {
    const logs: string[] = [];
    const { url, server } = await start(
      { FAKE_ACP_DELAY_SESSION_NEW_MS: '200', FAKE_ACP_REPLY: 'RACE_CLEANUP_OK' },
      undefined,
      { onLog: (line) => logs.push(line) },
    );
    const racedId = await createSession(url);

    // Trigger ensureAgent via POST /prompt, wait until session/new is in flight, then DELETE before it resolves.
    await prompt(url, racedId, 'in flight');
    await waitForLog(logs, /session\/new/);
    expect((await fetch(`${url}/api/session/${racedId}`, { method: 'DELETE' })).status).toBe(204);

    await waitForLog(logs, /agent released session fake-session-1/);
    await waitForLog(logs, /agent exited code=/);

    const internals = serverInternals(server);
    expect(internals.agents.size).toBe(0);
    expect(internals.pools.size).toBe(0);
    expect(internals.sessionMap.acpIdFor(racedId)).toBeUndefined();
  });
});

describe('child SessionRecords and single AcpClient router (opencode/session/child_update)', () => {
  it('creates parentID child SessionRecords, emits session.created before child parts, serves child transcripts, and supports child steering & interrupt', async () => {
    const logs: string[] = [];
    const { url, server } = await start(
      {
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_SUBAGENT: 'dsh',
        FAKE_ACP_CAPS_CHILD_UPDATES: '1',
        FAKE_ACP_CHILD_UPDATES: '1',
        FAKE_ACP_CHILD_STAYS_RUNNING: '1',
        FAKE_ACP_REPLY: 'PARENT_DONE',
      },
      undefined,
      { onLog: (line) => logs.push(line) },
    );

    const parentId = await createSession(url);
    const stream = openStream(url);
    await stream.ready;
    try {
      await prompt(url, parentId, 'spawn subagent');
      await stream.until((types) => types.includes('session.execution.started') && types.includes('turn.idle'), 5_000);

      // Child session must appear under ?parentID=<parentId>, never under ?parentID=null, and never in SessionMap.
      const childList = (await (await fetch(`${url}/api/session?parentID=${parentId}`)).json()) as {
        data: Array<{
          id: string;
          parentID?: string;
          acpSessionId?: string;
          title?: string;
          model?: { id?: string; providerID?: string };
        }>;
      };
      expect(childList.data).toHaveLength(1);
      const childInfo = childList.data[0]!;
      const childId = childInfo.id;
      expect(childInfo.parentID).toBe(parentId);
      expect(childInfo.acpSessionId).toBe('child-1');
      expect(childInfo.model).toEqual({ id: 'model-1', providerID: 'fake' });

      const rootList = (await (await fetch(`${url}/api/session?parentID=null&archived=false`)).json()) as {
        data: Array<{ id: string }>;
      };
      expect(rootList.data.map((s) => s.id)).not.toContain(childId);

      const internals = serverInternals(server);
      expect(internals.sessionMap.acpIdFor(childId)).toBeUndefined();

      // Single AcpClient router: only 1 update & 1 child listener regardless of child count.
      const pooledAgent = internals.agents.get(parentId)!;
      expect(pooledAgent.listenerCount('update')).toBe(1);
      expect(pooledAgent.listenerCount('child')).toBe(1);

      // Parent <Subagent> card carries metadata.sessionID === childId and metadata.subagent === 'child-1'.
      const parentMsgs = (await (await fetch(`${url}/api/session/${parentId}/message`)).json()) as {
        data: Array<{ role?: string; content?: Array<{ type?: string; name?: string; state?: { metadata?: Record<string, unknown> } }> }>;
      };
      const parentTool = parentMsgs.data
        .flatMap((m) => m.content ?? [])
        .find((p) => p.type === 'tool' && p.name === 'task');
      expect(parentTool?.state?.metadata).toMatchObject({
        status: 'running',
        sessionID: childId,
        subagent: 'child-1',
      });

      // Stream another child update (reasoning + read tool + text) and verify event ordering:
      // session.created MUST precede session.execution.started and child parts.
      const createdIdx = stream.events.findIndex(
        (e) => e.type === 'session.created' && (e.data as { sessionID?: string }).sessionID === childId,
      );
      const execStartedIdx = stream.events.findIndex(
        (e) => e.type === 'session.execution.started' && (e.data as { sessionID?: string }).sessionID === childId,
      );
      const partIdx = stream.events.findIndex(
        (e) =>
          e.type === 'message.part.updated' &&
          (e.data as { sessionID?: string }).sessionID === childId,
      );
      expect(createdIdx).toBeGreaterThanOrEqual(0);
      expect(execStartedIdx).toBeGreaterThan(createdIdx);
      expect(partIdx).toBeGreaterThan(createdIdx);

      // Child /message must serve the child's full transcript (read, edit, shell, grep, reasoning, text)
      // without triggering session/load.
      const childMsgs = (await (await fetch(`${url}/api/session/${childId}/message`)).json()) as {
        data: Array<{ role?: string; content?: Array<{ type?: string; name?: string; text?: string }> }>;
      };
      expect(childMsgs.data.some((m) => m.role === 'assistant')).toBe(true);
      const childContent = childMsgs.data.flatMap((m) => m.content ?? []);
      const childTools = childContent.filter((p) => p.type === 'tool').map((p) => p.name);
      expect(childTools).toEqual(expect.arrayContaining(['grep', 'read', 'edit', 'shell']));
      expect(childContent.some((p) => p.type === 'reasoning' && p.text?.includes('Scanning workspace'))).toBe(true);
      expect(childContent.some((p) => p.type === 'text' && p.text?.includes('CHILD_TRANSCRIPT_OK'))).toBe(true);
      expect(logs.some((l) => l.includes(`load '${childInfo.acpSessionId}'`))).toBe(false);

      // Child is still running: POST /interrupt cancels child-1 and emits session.execution.interrupted.
      const interruptRes = await fetch(`${url}/api/session/${childId}/interrupt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(interruptRes.status).toBe(200);
      expect(await interruptRes.json()).toMatchObject({ interrupted: true });
      await stream.until(
        () =>
          stream.events.some(
            (e) =>
              e.type === 'session.execution.interrupted' &&
              (e.data as { sessionID?: string }).sessionID === childId,
          ),
        4_000,
      );

      // Child steering via POST /prompt works for full-ACP children (!readOnlyTap) without writing SessionMap.
      await prompt(url, childId, 'steer child');
      await stream.until(
        () =>
          stream.events.some(
            (e) =>
              e.type === 'session.execution.succeeded' &&
              (e.data as { sessionID?: string }).sessionID === childId,
          ),
        4_000,
      );
      expect(internals.sessionMap.acpIdFor(childId)).toBeUndefined();
      const afterSteer = (await (await fetch(`${url}/api/session/${childId}/message`)).json()) as {
        data: Array<{ role?: string; content?: Array<{ text?: string }> }>;
      };
      expect(JSON.stringify(afterSteer.data)).toContain('PARENT_DONE');
    } finally {
      stream.close();
    }
  });

  it('routes child permissions/elicitations via bridgeIdForAgentSession and enforces readOnlyTap on prompt/command/shell', async () => {
    const { url, server } = await start({ FAKE_ACP_REPLY: 'CHILD_STEER_OK' });
    const parentId = await createSession(url);
    const stream = openStream(url);
    await stream.ready;
    try {
      await prompt(url, parentId, 'init');
      await stream.until((types) => types.filter((t) => t === 'turn.idle').length >= 1);

      const internals = serverInternals(server) as unknown as ServerTestInternals & {
        bridgeIdForAgentSession: (acpId: string) => string | undefined;
        handleChildUpdate: (
          rootAcpSessionId: string,
          agent: unknown,
          event: Record<string, unknown>,
          opts?: { readOnlyTap?: boolean },
        ) => void;
      };
      const pooledAgent = internals.agents.get(parentId)!;
      expect(typeof internals.handleChildUpdate).toBe('function');

      internals.handleChildUpdate(
        'fake-session-1',
        pooledAgent,
        {
          rootSessionId: 'fake-session-1',
          childSessionId: 'acp-tap-child',
          parentSessionId: 'fake-session-1',
          title: 'Tapped Child',
          type: 'status',
          status: 'running',
        },
        { readOnlyTap: true },
      );

      const tapId = internals.bridgeIdForAgentSession('acp-tap-child');
      expect(tapId).toBeDefined();

      // readOnlyTap rejects /prompt with 409, /command with 400, /shell with 400.
      const promptRes = await fetch(`${url}/api/session/${tapId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parts: [{ type: 'text', text: 'steer' }] }),
      });
      expect(promptRes.status).toBe(409);

      const cmdRes = await fetch(`${url}/api/session/${tapId}/command`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'status', text: '' }),
      });
      expect(cmdRes.status).toBe(400);

      const shellRes = await fetch(`${url}/api/session/${tapId}/shell`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'echo hi' }),
      });
      expect(shellRes.status).toBe(400);

      // Interrupt still works on readOnlyTap child.
      const intRes = await fetch(`${url}/api/session/${tapId}/interrupt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(intRes.status).toBe(200);
      expect(await intRes.json()).toMatchObject({ interrupted: true });
    } finally {
      stream.close();
    }
  });

  it('routes live child permission & elicitation roundtrips without premature out-of-turn settle and flushes queued child steers on completion', async () => {
    const { url, server } = await start(
      {
        FAKE_ACP_SUBAGENT: 'dsh',
        FAKE_ACP_CAPS_CHILD_UPDATES: '1',
        FAKE_ACP_CHILD_UPDATES: '1',
        FAKE_ACP_CHILD_PERMISSION: '1',
        FAKE_ACP_CHILD_ELICIT: '1',
        FAKE_ACP_CHILD_STAYS_RUNNING: '1',
        FAKE_ACP_REPLY: 'QUEUED_STEER_DONE',
      },
      undefined,
      { outOfTurnIdleMs: 50 },
    );

    const parentId = await createSession(url);
    const stream = openStream(url);
    await stream.ready;
    try {
      await prompt(url, parentId, 'run child with perm and elicit');

      // Wait for permission.asked on the child session (not the parent).
      await stream.until(() => stream.events.some((e) => e.type === 'permission.asked'), 5_000);
      const permEv = stream.events.find((e) => e.type === 'permission.asked')!;
      const childId = (permEv.data as { sessionID: string; id: string }).sessionID;
      const permId = (permEv.data as { id: string }).id;
      expect(childId).not.toBe(parentId);

      // Queue a steering prompt on the busy child before answering permission/form.
      await prompt(url, childId, 'queued child follow-up');

      // Reply to child permission and wait >2x outOfTurnIdleMs before answering elicitation:
      // activeChildTurns must keep the child busy without prematurely settling to idle.
      const permReply = await fetch(`${url}/api/session/${childId}/permission/${permId}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'once' }),
      });
      expect(permReply.status).toBe(204);

      await stream.until(() => stream.events.some((e) => e.type === 'form.created'), 5_000);
      const formEv = stream.events.find((e) => e.type === 'form.created')!;
      const createdForm = (formEv.data as { form: { sessionID: string; id: string } }).form;
      expect(createdForm.sessionID).toBe(childId);
      const formId = createdForm.id;

      await new Promise((r) => setTimeout(r, 120));
      expect(
        stream.events.some(
          (e) =>
            (e.type === 'session.execution.succeeded' || e.type === 'session.idle') &&
            (e.data as { sessionID?: string }).sessionID === childId,
        ),
      ).toBe(false);

      const formReply = await fetch(`${url}/api/session/${childId}/form/${formId}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answer: { note: 'child-ok' } }),
      });
      expect(formReply.status).toBe(204);

      // Wait for parent turn completion and verify child transcript got permission & form results.
      await stream.until(
        () =>
          stream.events.some(
            (e) => e.type === 'turn.idle' && (e.data as { sessionID?: string }).sessionID === parentId,
          ),
        5_000,
      );

      // Complete the running child via child_update: queued child steer must flush automatically.
      const internals = serverInternals(server) as unknown as ServerTestInternals & {
        handleChildUpdate: (rootAcpSessionId: string, agent: unknown, event: Record<string, unknown>) => void;
      };
      const pooledAgent = internals.agents.get(parentId)!;
      internals.handleChildUpdate('fake-session-1', pooledAgent, {
        rootSessionId: 'fake-session-1',
        childSessionId: 'child-1',
        parentSessionId: 'fake-session-1',
        title: 'explore',
        type: 'status',
        status: 'completed',
      });

      await stream.until(
        () =>
          stream.events.filter(
            (e) =>
              e.type === 'session.execution.succeeded' &&
              (e.data as { sessionID?: string }).sessionID === childId,
          ).length >= 2,
        5_000,
      );

      const childMsgs = (await (await fetch(`${url}/api/session/${childId}/message`)).json()) as {
        data: Array<{ role?: string; content?: Array<{ text?: string }> }>;
      };
      const serialized = JSON.stringify(childMsgs.data);
      expect(serialized).toContain('CHILD_PERM');
      expect(serialized).toContain('CHILD_FORM');
      expect(serialized).toContain('child-ok');
      expect(serialized).toContain('QUEUED_STEER_DONE');
    } finally {
      stream.close();
    }
  });

  it('promotes matched parent task card title onto unnamed child SessionRecords and emits session.renamed', async () => {
    const { url, server } = await start({ FAKE_ACP_REPLY: 'PARENT_READY' });
    const parentId = await createSession(url);
    const stream = openStream(url);
    await stream.ready;
    try {
      await prompt(url, parentId, 'init');
      await stream.until((types) => types.filter((t) => t === 'turn.idle').length >= 1);

      const internals = serverInternals(server) as unknown as ServerTestInternals & {
        state: { get: (id: string) => unknown };
        applyAgentUpdate: (rec: unknown, agent: unknown, translator: unknown, update: Record<string, unknown>) => void;
        handleChildUpdate: (rootAcpSessionId: string, agent: unknown, event: Record<string, unknown>) => void;
        bridgeIdForAgentSession: (acpId: string) => string | undefined;
      };
      const pooledAgent = internals.agents.get(parentId)!;
      const parentRecord = internals.state.get(parentId);
      const translator = internals.attachTranslator(parentRecord, pooledAgent);
      (translator as { setChildSessionUpdates: (v: boolean) => void }).setChildSessionUpdates(true);

      // Simulate an active parent turn containing an invoke_subagent card titled 'Codebase Researcher'.
      (translator as { beginTurn: (rec: unknown) => void }).beginTurn(parentRecord);
      internals.applyAgentUpdate(parentRecord, pooledAgent, translator, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call-unnamed-child',
        name: 'invoke_subagent',
        title: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        rawInput: { Role: 'Codebase Researcher', TypeName: 'research', Prompt: 'Trace config loading' },
      });

      internals.handleChildUpdate('fake-session-1', pooledAgent, {
        rootSessionId: 'fake-session-1',
        childSessionId: 'child-unnamed-1',
        parentSessionId: 'fake-session-1',
        type: 'status',
        status: 'running',
        prompt: 'Trace config loading',
      });

      const childId = internals.bridgeIdForAgentSession('child-unnamed-1');
      expect(childId).toBeDefined();

      await stream.until(
        () =>
          stream.events.some(
            (e) =>
              e.type === 'session.renamed' &&
              (e.data as { sessionID?: string; title?: string }).sessionID === childId &&
              (e.data as { title?: string }).title === 'Codebase Researcher',
          ),
        2_000,
      );

      const childrenRes = await fetch(`${url}/api/session?parentID=${parentId}`);
      const childrenJson = (await childrenRes.json()) as { data: Array<{ id: string; title: string }> };
      expect(childrenJson.data.find((c) => c.id === childId)?.title).toBe('Codebase Researcher');
    } finally {
      stream.close();
    }
  });
});
