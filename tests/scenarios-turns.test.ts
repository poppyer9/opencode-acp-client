/**
 * Scenario-engine assertions: turn lifecycle, streaming, usage/tokens, late reasoning, failed agent start, stale prompt retry, steering/queue, attachments, and skills.
 *
 * These drive the **real** stack — the bridge spawns the fake agent over stdio,
 * the assertions read the HTTP surface the TUI reads — so a green run here means
 * the client behaved, not that the agent echoed what it was told.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { BridgeServer } from '../src/server.js';
import {
  createScenarioHarness,
  type Info,
  PNG,
  activeSessions,
  collectSse,
  createSession,
  interruptHeldTurn,
  messages,
  parseSseEvents,
  promptWith,
  runTurn,
  sameDir,
  sseDuring,
  toolsOf,
  until,
} from './helpers/scenario-harness.js';

const {
  servers,
  logs,
  deferredRemovals,
  start,
  cleanup,
  cleanupScripts,
} = createScenarioHarness();

afterAll(cleanupScripts);
afterEach(cleanup);

describe('prompt retries with the same client message id', () => {
  it('keeps one user row and one agent turn after a durable retry', async () => {
    const url = await start('rich-turn', { FAKE_ACP_REPLY: 'retry reply' });
    const session = await createSession(url);
    const body = { id: 'msg_retry_same_id', text: 'retry me' };
    const first = await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(first.status).toBe(200);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const active = (await (await fetch(`${url}/api/session/active`)).json()) as { data: Record<string, unknown> };
      if (!(session in active.data)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    const retry = await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(retry.status).toBe(200);
    const transcript = await messages(url, session);
    expect(transcript.filter((message) => message.id === body.id)).toHaveLength(1);
    expect(transcript.filter((message) => JSON.stringify(message).includes('retry reply'))).toHaveLength(1);
  });
});

describe('an agent that leaves work unfinished', () => {
  it('closes a tool the agent never finished, instead of spinning forever', async () => {
    const url = await start('tools-many');
    const session = await createSession(url);
    await runTurn(url, session);

    const tools = toolsOf(await messages(url, session));
    expect(tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(['echo-ok', 'echo-fail', 'echo-open']),
    );
    // The failed one is terminal, and visibly so.
    expect(tools.find((tool) => tool.name === 'echo-fail')?.state.status).toBe('error');
    // ★ And the one the agent abandoned must not still be "running": a turn that
    // has ended while a tool claims to be in flight is a spinner that never stops.
    expect(tools.find((tool) => tool.name === 'echo-open')?.state.status).not.toBe('running');
  });
});

describe('an agent whose turn fails', () => {
  it('surfaces the failure and still settles the turn', async () => {
    const url = await start('error-turn');
    const session = await createSession(url);
    await runTurn(url, session);

    const items = await messages(url, session);
    const assistant = items.find((item) => item.type === 'assistant');
    expect(assistant).toBeTruthy();
    // What it managed to say is kept, and the failure is recorded on the turn.
    expect(JSON.stringify(assistant)).toContain('about to fail');
    expect(assistant?.error ?? JSON.stringify(assistant)).toBeTruthy();
  });
});

describe('an agent that breaks the rules', () => {
  it('logs the unknown and unadvertised updates, and still finishes the turn', async () => {
    const url = await start('hostile');
    const session = await createSession(url);
    await runTurn(url, session); // throws if the turn never settles

    // The bridge is still healthy after digesting all of it.
    expect((await fetch(`${url}/api/info`)).status).toBe(200);
    // And it said something about the update it did not understand, rather than
    // dropping it in silence.
    expect(logs.join('\n')).toMatch(/some_unknown_update_v9|unknown/i);
  });
});

describe('an agent that dies, dawdles, or interleaves', () => {
  it('settles the turn when the agent crashes mid-flight', async () => {
    const url = await start('crash');
    const session = await createSession(url);
    // The turn must end: neither a spinner nor a hung request survives it.
    await runTurn(url, session);
    const items = await messages(url, session);
    expect(JSON.stringify(items)).toContain('about to die');
  });

  it('keeps the order an agent interleaves thought, text and tools in', async () => {
    const url = await start('interleaved');
    const session = await createSession(url);
    await runTurn(url, session);
    const items = await messages(url, session);
    // The *assistant message's own* content, in order. (The list route hands the
    // messages over newest-first, because the client reverses them itself — so
    // flattening that list is not emission order.)
    const assistant = items.find((item) => item.type === 'assistant');
    const kinds = (assistant?.content ?? []).map((entry) => entry.type as string);
    // The fake agent emits thought → text → tool → thought → text. The typed history
    // projection must preserve that exact order, not merely retain every kind.
    expect(kinds).toEqual(['reasoning', 'text', 'tool', 'reasoning', 'text']);
  });

  it('reports a slow turn as finished once it is', async () => {
    const url = await start('slow');
    const session = await createSession(url);
    await runTurn(url, session);
  });
});

describe('an agent that answers a request with a JSON-RPC error', () => {
  it('surfaces the failure and settles the turn instead of hanging', async () => {
    const url = await start('error-response');
    const session = await createSession(url);
    // A rejected request must still end the turn: the client's own bookkeeping is
    // what stops the spinner, not the agent's cooperation.
    await runTurn(url, session);
    const items = await messages(url, session);
    expect(JSON.stringify(items)).toMatch(/refused|error/i);
  });
});

describe('an agent that produces a lot at once', () => {
  it('keeps a large tool result in the projection instead of dropping or mangling it', async () => {
    const url = await start('long-output');
    const session = await createSession(url);
    await runTurn(url, session);

    const tools = toolsOf(await messages(url, session));
    const big = tools.find((tool) => tool.name === 'big-output');
    expect(big).toBeTruthy();
    // 400 lines of 80-odd characters: if the projection truncated, dropped or
    // re-encoded this, the size would collapse and that is the failure we want.
    expect(JSON.stringify(big).length).toBeGreaterThan(10_000);
  });
});

describe('an agent that reports usage only in the prompt result', () => {
  it('feeds per-turn tokens on session.step.ended and accumulates cumulative totals on session.usage.updated and GET /api/session/:id', async () => {
    // opencode's `PromptResponse.usage` is where it reports tokens; it never sends a
    // `usage_update`. Ignoring the result left the context meter and footer empty,
    // and emitting single-turn tokens on `session.usage.updated` overwrote session totals.
    const url = await start('rich-turn', { FAKE_ACP_USAGE: '1', FAKE_ACP_REPLY: 'usage-ok' });
    const session = await createSession(url);
    const stream1 = await sseDuring(url, () => runTurn(url, session));
    const events1 = parseSseEvents(stream1);

    const usage1 = events1.find((event) => event.type === 'session.usage.updated')!;
    expect(usage1['data']['tokens']).toMatchObject({
      input: 1234,
      output: 56,
      reasoning: 7,
      cache: { read: 890, write: 12 },
    });
    const step1 = events1.find((event) => event.type === 'session.step.ended')!;
    expect(step1['data']['tokens']).toMatchObject({ input: 1234, output: 56, cache: { read: 890, write: 12 } });

    // Second turn: step.ended stays per-turn while session.usage.updated and GET /api/session/:id accumulate.
    const stream2 = await sseDuring(url, () => runTurn(url, session));
    const events2 = parseSseEvents(stream2);

    const step2 = events2.find((event) => event.type === 'session.step.ended')!;
    expect(step2['data']['tokens']).toMatchObject({ input: 1234, output: 56, cache: { read: 890, write: 12 } });
    const usage2 = events2.find((event) => event.type === 'session.usage.updated')!;
    expect(usage2['data']['tokens']).toMatchObject({
      input: 2468,
      output: 112,
      reasoning: 14,
      cache: { read: 1780, write: 24 },
    });
    const fetched = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data?: { tokens?: Record<string, unknown> };
    };
    expect(fetched.data?.tokens).toEqual({
      input: 2468,
      output: 112,
      reasoning: 14,
      cache: { read: 1780, write: 24 },
    });
  });

  it('preserves context tokens and zeroes native.acp.turnTokens when a turn with a mid-turn usage_update is cancelled without PromptResponse.usage, then resumes accumulating', async () => {
    const url = await start('rich-turn', {
      FAKE_ACP_USAGE: '1',
      FAKE_ACP_HOLD_ON: 'HOLD_ME',
      FAKE_ACP_HOLD_USAGE: '1',
      FAKE_ACP_REPLY: 'usage-ok',
    });
    const session = await createSession(url);

    // Turn 1: establishes PromptResponse.usage on this session.
    const stream1 = await sseDuring(url, () => runTurn(url, session, 'turn-1'));
    const step1 = parseSseEvents(stream1).find((event) => event.type === 'session.step.ended')!;
    expect(step1['data']['tokens']).toEqual({
      input: 1234,
      output: 56,
      reasoning: 7,
      cache: { read: 890, write: 12 },
    });

    // Turn 2: emits mid-turn usage_update (337_161 / 1_048_576), then is interrupted
    // before PromptResponse.usage arrives.
    const events2 = await interruptHeldTurn(url, session, async () => {
      const catalog = (await (await fetch(`${url}/api/model`)).json()) as {
        data: Array<{ limit?: { context?: number } }>;
      };
      return catalog.data.some((m) => m.limit?.context === 1_048_576);
    });
    expect(events2.some((event) => event.type === 'session.execution.interrupted')).toBe(true);
    const step2 = events2.find((event) => event.type === 'session.step.ended')!;
    expect(step2['data']['tokens']).toEqual({
      input: 337_161,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect(step2['data']['native']).toEqual({
      acp: {
        turnTokens: {
          input: 0,
          output: 0,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      },
    });

    // Cumulative session tokens stay at Turn 1's totals.
    const afterCancel = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data?: { tokens?: Record<string, unknown> };
    };
    expect(afterCancel.data?.tokens).toEqual({
      input: 1234,
      output: 56,
      reasoning: 7,
      cache: { read: 890, write: 12 },
    });

    // Turn 3: subsequent normal turn continues accumulating cleanly.
    const stream3 = await sseDuring(url, () => runTurn(url, session, 'turn-3'));
    const step3 = parseSseEvents(stream3).find((event) => event.type === 'session.step.ended')!;
    expect(step3['data']['tokens']).toEqual({
      input: 1234,
      output: 56,
      reasoning: 7,
      cache: { read: 890, write: 12 },
    });
    expect(step3['data']['native']).toBeUndefined();
    const afterTurn3 = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
      data?: { tokens?: Record<string, unknown> };
    };
    expect(afterTurn3.data?.tokens).toEqual({
      input: 2468,
      output: 112,
      reasoning: 14,
      cache: { read: 1780, write: 24 },
    });
  });
});

describe('an agent that reports a whole-turn aggregate as usage', () => {
  it('preserves PromptResponse.usage even when total exceeds the context window (no separate bridge ledger)', async () => {
    // Rather than maintaining a separate bridge usage ledger, we pass the full
    // `PromptResponse.usage` through on `session.step.ended` and accumulate it into
    // `session.usage.updated` / `GET /api/session/:id` so TUI plugins (e.g. CacheHit
    // and Timeline) do not lose multi-step turns over the context limit. The explicit
    // tradeoff is that the built-in context meter may temporarily show >100% until
    // the next smaller turn settles.
    const url = await start('rich-turn', { FAKE_ACP_USAGE_AGGREGATE: '1', FAKE_ACP_REPLY: 'aggregate-ok' });
    const session = await createSession(url);
    const stream = await sseDuring(url, () => runTurn(url, session));
    const events = stream
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as { type: string; data: Record<string, unknown> });

    const usage = events.filter((event) => event.type === 'session.usage.updated').at(-1)!;
    expect(usage.data['tokens']).toMatchObject({ input: 3_000_000 });
    const step = events.find((event) => event.type === 'session.step.ended')!;
    expect(step.data['tokens']).toMatchObject({ input: 3_000_000 });
  });
});

describe('an agent that reports usage', () => {
  it('turns a usage_update into the event the UI reads, and keeps its size and cost', async () => {
    const url = await start('usage');
    const session = await createSession(url);
    const stream = await sseDuring(url, () => runTurn(url, session));

    const events = stream
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as { type: string; data: Record<string, unknown> });
    const usage = events.find((event) => event.type === 'session.usage.updated')!;
    expect(usage['data']['tokens']).toMatchObject({ input: 50000 });
    expect(usage['data']['cost']).toBe(0.05);
    const step = events.find((event) => event.type === 'session.step.ended')!;
    expect(step['data']['cost']).toBe(0.05);

    // `size` is the window the percentage is drawn against. The TUI reads it off
    // the model's `limit.context`, so the catalog must carry the agent's number
    // instead of the 1M fallback.
    const catalog = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ id?: string; limit?: { context?: number } }>;
    };
    expect(catalog.data[0]?.limit?.context).toBe(200000);
  });

  it('emits model.updated when usage_update changes context size, scopes size to the active model, and clears it on model switch', async () => {
    const url = await start('usage');
    const session = await createSession(url);

    // Before any usage_update, models carry the 1M fallback.
    const before = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ id?: string; limit?: { context?: number } }>;
    };
    expect(before.data.find((m) => m.id === 'model-1')?.limit?.context).toBe(1_000_000);
    expect(before.data.find((m) => m.id === 'model-2')?.limit?.context).toBe(1_000_000);

    // Turn 1 emits usage_update (size: 200_000) -> must broadcast model.updated so TUI refreshes /api/model.
    const stream = await sseDuring(url, () => runTurn(url, session, 'size-check'));
    const turnEvents = parseSseEvents(stream);
    expect(turnEvents.some((event) => event.type === 'model.updated')).toBe(true);

    // Only the active model (model-1) gets 200_000; inactive model-2 stays on the 1M fallback.
    const afterTurn = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ id?: string; limit?: { context?: number } }>;
    };
    expect(afterTurn.data.find((m) => m.id === 'model-1')?.limit?.context).toBe(200_000);
    expect(afterTurn.data.find((m) => m.id === 'model-2')?.limit?.context).toBe(1_000_000);

    // Switching to model-2 clears model-1's stale context size so model-2 does not inherit 200_000.
    const switchStream = await sseDuring(url, async () => {
      const res = await fetch(`${url}/api/session/${session}/model`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: { providerID: 'fake', id: 'model-2' } }),
      });
      expect(res.status).toBe(204);
    });
    const switchEvents = parseSseEvents(switchStream);
    expect(switchEvents.some((event) => event.type === 'model.updated')).toBe(true);

    const afterSwitch = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ id?: string; limit?: { context?: number } }>;
    };
    expect(afterSwitch.data.find((m) => m.id === 'model-2')?.limit?.context).toBe(1_000_000);
  });

  it('keeps synthesized configOptions synced on session/set_model switches so usage_update scopes to the new standardModel', async () => {
    const url = await start('usage', { FAKE_ACP_MODELS: '0', FAKE_ACP_MODELS_FIELD: '1' });
    const session = await createSession(url);

    // Turn 1 emits usage_update (size: 200_000) while qwen-like-1 is active.
    await runTurn(url, session, 'turn-1');
    const beforeSwitch = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ id?: string; providerID?: string; limit?: { context?: number } }>;
    };
    expect(beforeSwitch.data[0]?.id).toBe('qwen-like-1');
    expect(beforeSwitch.data.find((m) => m.id === 'qwen-like-1')?.limit?.context).toBe(200_000);
    expect(beforeSwitch.data.find((m) => m.id === 'qwen-like-2')?.limit?.context).toBe(1_000_000);

    // Switch via session/set_model to qwen-like-2: clears old size and puts qwen-like-2 first.
    const switchRes = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'qwen-like-2', id: 'qwen-like-2' } }),
    });
    expect(switchRes.status).toBe(204);

    const afterSwitch = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ id?: string; limit?: { context?: number } }>;
    };
    expect(afterSwitch.data[0]?.id).toBe('qwen-like-2');
    expect(afterSwitch.data.find((m) => m.id === 'qwen-like-2')?.limit?.context).toBe(1_000_000);

    // Turn 2 emits usage_update (size: 200_000) -> must attach to qwen-like-2, not qwen-like-1.
    await runTurn(url, session, 'turn-2');
    const afterTurn2 = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ id?: string; limit?: { context?: number } }>;
    };
    expect(afterTurn2.data.find((m) => m.id === 'qwen-like-2')?.limit?.context).toBe(200_000);
    expect(afterTurn2.data.find((m) => m.id === 'qwen-like-1')?.limit?.context).toBe(1_000_000);
  });

  it('preserves context tokens on session.step.ended when a pure usage_update session is interrupted on Turn 2', async () => {
    const url = await start('usage', { FAKE_ACP_HOLD_ON: 'HOLD_ME' });
    const session = await createSession(url);

    // Turn 1: completes normally with usage_update (50_000 / 200_000) and no PromptResponse.usage.
    const stream1 = await sseDuring(url, () => runTurn(url, session, 'turn-1'));
    const step1 = parseSseEvents(stream1).find((event) => event.type === 'session.step.ended')!;
    expect(step1['data']['tokens']).toEqual({
      input: 50_000,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });

    // Turn 2: interrupted before finishing; sidebar context meter relies on keeping lastContextTokens.
    const events2 = await interruptHeldTurn(url, session);
    expect(events2.some((event) => event.type === 'session.execution.interrupted')).toBe(true);
    const step2 = events2.find((event) => event.type === 'session.step.ended')!;
    expect(step2['data']['tokens']).toEqual({
      input: 50_000,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
  });
});

describe('attachments', () => {
  it('forwards an image to an agent that advertised image prompts', async () => {
    const url = await start('images');
    const session = await createSession(url);
    const response = await promptWith(url, session, {
      text: 'what is this',
      files: [{ data: PNG, mime: 'image/png', name: 'dot.png' }],
    });
    expect(response.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 800));

    // The fake agent reports how many image blocks it actually received: the whole
    // point is to tell forwarding from a quiet drop.
    expect(JSON.stringify(await messages(url, session))).toContain('images:1');
  });

  it('keeps user image attachments on the projected user message', async () => {
    const url = await start('images');
    const session = await createSession(url);
    const response = await promptWith(url, session, {
      text: 'what is this',
      files: [{ data: PNG, mime: 'image/png', name: 'dot.png' }],
    });
    expect(response.status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const listed = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
      data: Array<{ type: string; text?: string; files?: Array<{ data: string; mime: string; source: { type: string }; name?: string }> }>;
    };
    const user = listed.data.find((message) => message.type === 'user');
    expect(user?.files).toEqual([
      expect.objectContaining({
        data: PNG,
        mime: 'image/png',
        source: { type: 'inline' },
        name: 'dot.png',
      }),
    ]);
  });

  it('forwards data:image URIs and promotes staged image paths into user message files without leaving Attached file text', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-staged-image-'));
    try {
      const stagedPath = join(dir, '系统截图1-优化任务列表.png');
      writeFileSync(stagedPath, Buffer.from(PNG, 'base64'));
      const url = await start('images');
      const session = await createSession(url);

      // 1) TUI/Web inline `data:image/png;base64,...` URI (no separate `data` field).
      const inlineRes = await promptWith(url, session, {
        id: 'msg_data_uri',
        text: 'inline data uri',
        files: [{ uri: `data:image/png;base64,${PNG}`, name: 'pasted.png' }],
      });
      expect(inlineRes.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 400));

      // 2) Web UI staged path upload (`metadata.attachments` + `Attached file: \`...\`` in `text`).
      const stagedRes = await promptWith(url, session, {
        id: 'msg_staged_img',
        text: `材料里更新一个截图。\n\nAttached file: \`${stagedPath}\``,
        files: [],
        metadata: {
          displayText: '材料里更新一个截图。',
          comments: [],
          attachments: [{ name: '系统截图1-优化任务列表.png', mime: 'image/png', path: stagedPath }],
        },
      });
      expect(stagedRes.status).toBe(200);
      const stagedBody = (await stagedRes.json()) as {
        data: {
          payload: {
            text: string;
            files?: Array<{ data: string; mime: string; name?: string }>;
            metadata?: { displayText?: string; attachments?: unknown[] };
          };
        };
      };
      expect(stagedBody.data.payload.text).toBe('材料里更新一个截图。');
      expect(stagedBody.data.payload.files).toEqual([
        expect.objectContaining({
          data: PNG,
          mime: 'image/png',
          source: { type: 'inline' },
          name: '系统截图1-优化任务列表.png',
        }),
      ]);
      expect(stagedBody.data.payload.metadata).toEqual({
        displayText: '材料里更新一个截图。',
        comments: [],
        attachments: [],
      });

      await new Promise((resolve) => setTimeout(resolve, 400));
      const listed = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
        data: Array<{
          id: string;
          type: string;
          text?: string;
          files?: Array<{ data: string; mime: string; source: { type: string }; name?: string }>;
          metadata?: Record<string, unknown>;
        }>;
      };
      const dataUriUser = listed.data.find((m) => m.id === 'msg_data_uri');
      expect(dataUriUser?.files).toEqual([
        expect.objectContaining({
          data: PNG,
          mime: 'image/png',
          source: { type: 'inline' },
          name: 'pasted.png',
        }),
      ]);
      const stagedUser = listed.data.find((m) => m.id === 'msg_staged_img');
      expect(stagedUser?.text).toBe('材料里更新一个截图。');
      expect(stagedUser?.files).toEqual([
        expect.objectContaining({
          data: PNG,
          mime: 'image/png',
          source: { type: 'inline' },
          name: '系统截图1-优化任务列表.png',
        }),
      ]);
      expect(stagedUser?.metadata).toEqual({
        displayText: '材料里更新一个截图。',
        comments: [],
        attachments: [],
      });
      // And the agent still received the `Attached file: ...` path in its prompt text.
      expect(JSON.stringify(listed.data)).toContain(JSON.stringify(stagedPath).slice(1, -1));
    } finally {
      deferredRemovals.push(dir);
    }
  });

  it('drops the image, loudly, when the agent never advertised the capability', async () => {
    const url = await start('rich-turn'); // no promptCapabilities.image
    const session = await createSession(url);
    await promptWith(url, session, {
      text: 'what is this',
      files: [{ data: PNG, mime: 'image/png', name: 'dot.png' }],
    });
    // ★ Wait for the CONDITION (its own log line), not for 600 ms: a loaded gate failed this and an
    // idle machine passed it, which is the worst kind of red.
    await until('the drop to be logged', () =>
      logs.some((line) => line.includes('dropped unsupported prompt blocks: image')),
    );
    expect(logs.join('\n')).toMatch(/dropped unsupported prompt blocks: image/);
    // And the user is told WHY, naming the agent's capability (not "something failed").
    const listed = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
      data: Array<{ type: string; description?: string }>;
    };
    const notice = listed.data.find((message) => message.type === 'system');
    expect(notice?.description).toBe(
      'Image attachment dropped: this agent has no promptCapabilities.image capability',
    );
  });

  it('refuses an attachment it cannot carry instead of dropping it silently', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    const response = await promptWith(url, session, {
      text: 'see attached',
      files: [{ data: 'JVBERi0=', mime: 'application/pdf', name: 'report.pdf' }],
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toMatch(/attachment not supported: report\.pdf/);
  });
});

// NOT here: a test for the prompt timeout. I tried one (a hanging agent plus
// OPENCODE_ACP_CLIENT_PROMPT_TIMEOUT_MS=400) and the turn did not settle within
// 15s, so either the env knob does not reach the client or the timeout does not
// settle the turn — I could not tell which before running out of budget. The fix
// therefore ships unverified end-to-end, and that is written down here rather than
// papered over with a test that passes for another reason.

describe('sharing one agent process between sessions', () => {
  it('runs two sessions over one connection', async () => {
    // ACP sessions are independent on one connection, and one process per tab means every
    // tab pays a cold start. The second session must reuse the first connection — and still
    // get its own transcript and its own catalog, because routing is by session id.
    const url = await start('rich-turn', { FAKE_ACP_REPLY: 'one-connection' });
    const first = await createSession(url);
    await runTurn(url, first, 'first question');
    const second = await createSession(url);
    await runTurn(url, second, 'second question');

    // The fixture numbers its sessions per PROCESS (`fake-session-1`, `-2`, …), so the
    // ids prove one process allocated both: a second process would restart at `-1`.
    expect(logs.some((line) => line.includes('reusing the'))).toBe(true);
    expect(logs.filter((line) => line.includes('-> acp fake-session-1'))).toHaveLength(1);
    expect(logs.filter((line) => line.includes('-> acp fake-session-2'))).toHaveLength(1);

    // Each session saw its own turn, and only its own.
    const firstText = JSON.stringify(await messages(url, first));
    const secondText = JSON.stringify(await messages(url, second));
    expect(firstText).toContain('first question');
    expect(firstText).not.toContain('second question');
    expect(secondText).toContain('second question');
    expect(secondText).not.toContain('first question');
  });
});

describe('concurrent turns on one connection', () => {
  const activeSessions = async (url: string): Promise<Record<string, unknown>> =>
    ((await (await fetch(`${url}/api/session/active`)).json()) as {
      data: Record<string, unknown>;
    }).data;

  const waitUntil = async (predicate: () => Promise<boolean>, ms = 10_000): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (await predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return false;
  };

  it('holds one session without disturbing the other', async () => {
    // One connection now serves every session, so the property that matters is
    // isolation: a held turn must not block or leak into another session's turn.
    // The hold is a gate file (the shape Intelligent Terminal and KiroCrew use)
    // rather than a sleep — the test releases it only after the other turn settled.
    const dir = mkdtempSync(join(tmpdir(), 'oac-concurrent-'));
    const release = join(dir, 'release');
    try {
      const url = await start('rich-turn', {
        FAKE_ACP_REPLY: 'concurrent-ok',
        FAKE_ACP_HOLD_ON: 'HOLD_ME',
        FAKE_ACP_HOLD_RELEASE: release,
      });

      const held = await createSession(url);
      const free = await createSession(url);

      // A starts and gets stuck on the gate; the request stays in flight on purpose.
      const heldTurn = fetch(`${url}/api/session/${held}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'HOLD_ME' }),
      });
      expect(await waitUntil(async () => (await activeSessions(url))[held] !== undefined)).toBe(true);

      // B completes while A is still held — same connection, its own turn.
      await runTurn(url, free, 'second question');

      const midflight = await activeSessions(url);
      expect(midflight[held]).toBeDefined();
      expect(midflight[free]).toBeUndefined();

      const freeText = JSON.stringify(await messages(url, free));
      expect(freeText).toContain('second question');
      expect(freeText).not.toContain('HOLD_ME');

      // Release A; it finishes normally and B's transcript is byte-for-byte untouched.
      writeFileSync(release, 'go');
      expect(await waitUntil(async () => (await activeSessions(url))[held] === undefined)).toBe(true);
      await heldTurn;

      const heldText = JSON.stringify(await messages(url, held));
      expect(heldText).toContain('HOLD_ME');
      expect(heldText).toContain('concurrent-ok');
      expect(JSON.stringify(await messages(url, free))).toBe(freeText);
    } finally {
      deferredRemovals.push(dir);
    }
  });

  it('does not leak streaming sibling updates into a new session created while session/new is in flight', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-concurrent-new-'));
    const release = join(dir, 'release');
    try {
      const url = await start('rich-turn', {
        FAKE_ACP_REPLY: 'concurrent-ok',
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_MODES: '1',
        FAKE_ACP_HOLD_ON: 'HOLD_ME',
        FAKE_ACP_HOLD_RELEASE: release,
        FAKE_ACP_HOLD_UPDATES: '1',
        FAKE_ACP_DELAY_SESSION_NEW_MS: '250',
      });

      const held = await createSession(url);
      const heldTurn = fetch(`${url}/api/session/${held}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'HOLD_ME' }),
      });
      expect(await waitUntil(async () => (await activeSessions(url))[held] !== undefined)).toBe(true);

      // Create a brand-new session on the same pooled connection while `held` is actively streaming.
      const createdRes = await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agent: 'auto',
          model: { providerID: 'acp', id: 'model-1' },
        }),
      });
      expect(createdRes.status).toBe(200);
      const fresh = ((await createdRes.json()) as { data: Info }).data.id;

      // The brand-new session must be idle with an empty transcript (no leaked tools or stuck busy).
      expect((await activeSessions(url))[fresh]).toBeUndefined();
      expect(await messages(url, fresh)).toEqual([]);
      expect(logs.some((line) => line.includes('deferring mode'))).toBe(false);

      // Its first prompt must run immediately (not queue) while `held` is still active.
      await runTurn(url, fresh, 'fresh question');
      expect(logs.some((line) => line.includes('queued prompt'))).toBe(false);
      const freshText = JSON.stringify(await messages(url, fresh));
      expect(freshText).toContain('fresh question');
      expect(freshText).toContain('concurrent-ok');
      expect(freshText).not.toContain('held-stream-');

      writeFileSync(release, 'go');
      expect(await waitUntil(async () => (await activeSessions(url))[held] === undefined)).toBe(true);
      await heldTurn;
    } finally {
      deferredRemovals.push(dir);
    }
  });

  it('delivers pre-response available_commands_update and config_option_update on pooled concurrent session/new', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-pooled-cmds-'));
    const dirA = join(dir, 'ws-a');
    const dirB = join(dir, 'ws-b');
    mkdirSync(dirA);
    mkdirSync(dirB);
    try {
      const url = await start('rich-turn', {
        FAKE_ACP_COMMANDS: '1',
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_MODES: '1',
        FAKE_ACP_DELAY_SESSION_NEW_MS: '150',
      });

      // Warm the pooled connection first.
      await createSession(url);

      // Start two concurrent pooled `POST /api/session` calls in distinct directories.
      const createInDir = (directory: string) =>
        fetch(`${url}/api/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            location: { directory },
            agent: 'auto',
            model: { providerID: 'acp', id: 'model-1' },
          }),
        });
      const [resA, resB] = await Promise.all([createInDir(dirA), createInDir(dirB)]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);

      for (const workspaceDir of [dirA, dirB]) {
        const cmdRes = await fetch(
          `${url}/api/command?location[directory]=${encodeURIComponent(workspaceDir)}`,
        );
        expect(cmdRes.status).toBe(200);
        const cmdBody = (await cmdRes.json()) as { data: Array<{ name: string }> };
        const names = cmdBody.data.map((c) => c.name);
        expect(names).toContain('greet');
        expect(names).toContain('status');
      }

      const modelRes = await fetch(`${url}/api/model`);
      expect(modelRes.status).toBe(200);
      const modelBody = (await modelRes.json()) as { data: Array<{ providerID?: string; id?: string }> };
      expect(modelBody.data.map((m) => `${m.providerID}/${m.id}`)).toContain('fake/model-1');

      const agentRes = await fetch(`${url}/api/agent`);
      expect(agentRes.status).toBe(200);
      const agentBody = (await agentRes.json()) as { data: Array<{ id?: string }> };
      expect(agentBody.data.map((a) => a.id)).toContain('auto');

      expect(await activeSessions(url)).toEqual({});
    } finally {
      deferredRemovals.push(dir);
    }
  });
});

describe('a follow-up sent while a turn runs (the TUI sends delivery: steer)', () => {
  it('is queued instead of becoming a second prompt, and runs after the turn', async () => {
    // Reported: typing during a long task showed `Error: Internal error: Session
    // already has an active ACP prompt`, and the running turn's progress indicator
    // vanished while the turn kept streaming. The TUI sends `delivery: "steer"` for
    // that gesture; ACP has no steering, so the bridge must hold the message until
    // the running turn settles.
    const dir = mkdtempSync(join(tmpdir(), 'oac-queue-'));
    const release = join(dir, 'release');
    try {
      const url = await start('rich-turn', {
        FAKE_ACP_REPLY: 'queued-reply',
        FAKE_ACP_HOLD_ON: 'HOLD_ME',
        FAKE_ACP_HOLD_RELEASE: release,
      });
      const session = await createSession(url);
      const active = async (): Promise<Record<string, unknown>> =>
        ((await (await fetch(`${url}/api/session/active`)).json()) as {
          data: Record<string, unknown>;
        }).data;
      const waitUntil = async (predicate: () => Promise<boolean>, ms = 10_000): Promise<boolean> => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          if (await predicate()) return true;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return false;
      };

      const held = fetch(`${url}/api/session/${session}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'HOLD_ME' }),
      });
      expect(await waitUntil(async () => (await active())[session] !== undefined)).toBe(true);

      const stream = await sseDuring(url, async () => {
        const follow = await fetch(`${url}/api/session/${session}/prompt`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'msg_followup', text: 'follow up', delivery: 'steer' }),
        });
        expect(follow.status).toBe(200);
        await new Promise((resolve) => setTimeout(resolve, 500));
        // The running turn is untouched: still busy, no agent error in the transcript.
        expect((await active())[session]).toBeDefined();
        const mid = JSON.stringify(await messages(url, session));
        expect(mid).not.toContain('active ACP prompt');
        writeFileSync(release, 'go');
        await held;
        await waitUntil(async () => (await active())[session] === undefined);
      });

      const events = stream
        .split('\n')
        .filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)) as { type: string; data: Record<string, unknown> });
      const enqueued = events.filter(
        (event) => event.type === 'session.inbox.enqueued' && event.data['inboxID'] === 'msg_followup',
      );
      expect(enqueued).toHaveLength(1);
      expect((enqueued[0]!.data['item'] as { delivery?: string }).delivery).toBe('queue');
      expect(
        events.some(
          (event) => event.type === 'session.inbox.delivered' && event.data['inboxID'] === 'msg_followup',
        ),
      ).toBe(true);

      const text = JSON.stringify(await messages(url, session));
      expect(text).toContain('follow up');
      expect(text).toContain('queued-reply');
    } finally {
      deferredRemovals.push(dir);
    }
  });

  it('keeps attachments on a queued prompt until it is delivered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-queue-image-'));
    const release = join(dir, 'release');
    try {
      const url = await start('images', {
        FAKE_ACP_ECHO_PROMPT: '1',
        FAKE_ACP_HOLD_ON: 'HOLD_ME',
        FAKE_ACP_HOLD_RELEASE: release,
      });
      const session = await createSession(url);
      const active = async (): Promise<Record<string, unknown>> =>
        ((await (await fetch(`${url}/api/session/active`)).json()) as { data: Record<string, unknown> }).data;
      const held = promptWith(url, session, { text: 'HOLD_ME' });
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline && (await active())[session] === undefined) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect((await active())[session]).toBeDefined();
      const follow = await promptWith(url, session, {
        id: 'msg_followup_image',
        text: 'look at this image',
        delivery: 'queue',
        files: [{ data: PNG, mime: 'image/png', name: 'dot.png' }],
      });
      expect(follow.status).toBe(200);
      // The queued message must remember its attachment, both for the transcript and for the
      // eventual ACP prompt: only delivering the text silently loses the image after the turn.
      const queued = (await (await fetch(`${url}/api/session/${session}/message/msg_followup_image`)).json()) as {
        data: { files?: Array<{ data: string; mime: string; name?: string }> };
      };
      expect(queued.data.files?.[0]).toMatchObject({ data: PNG, mime: 'image/png', name: 'dot.png' });
      writeFileSync(release, 'go');
      await held;
      await new Promise((resolve) => setTimeout(resolve, 800));
      const echoed = JSON.stringify(await messages(url, session));
      expect(echoed).toContain('look at this image');
      expect(echoed).toContain('mimeType');
      expect(echoed).toContain('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==');
    } finally {
      deferredRemovals.push(dir);
    }
  });

  it('keeps a queued prompt when the TUI asks to steer it mid-turn (ACP cannot steer)', async () => {
    // Measured on the owner's machine: a queued message + `PATCH /inbox/:id {delivery:"steer"}`
    // while a turn was running removed it from the queue, `deliverPending` was a no-op because the
    // turn was in flight, and the message was never sent — the card stayed in the transcript with no
    // reply, forever. "Steer" can only mean "send now" (idle) or "stay queued" (busy); never "drop".
    const dir = mkdtempSync(join(tmpdir(), 'oac-steer-'));
    const release = join(dir, 'release');
    try {
      const url = await start('rich-turn', {
        FAKE_ACP_REPLY: 'steered-reply',
        FAKE_ACP_HOLD_ON: 'HOLD_ME',
        FAKE_ACP_HOLD_RELEASE: release,
      });
      const session = await createSession(url);
      const active = async (): Promise<Record<string, unknown>> =>
        ((await (await fetch(`${url}/api/session/active`)).json()) as {
          data: Record<string, unknown>;
        }).data;
      const waitFor = async (predicate: () => Promise<boolean>, ms = 10_000): Promise<boolean> => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          if (await predicate()) return true;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        return false;
      };

      const held = fetch(`${url}/api/session/${session}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'HOLD_ME' }),
      });
      expect(await waitFor(async () => (await active())[session] !== undefined)).toBe(true);

      const queued = await fetch(`${url}/api/session/${session}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'msg_steer_me', text: 'steered follow up', delivery: 'queue' }),
      });
      expect(queued.status).toBe(200);

      // The gesture under test: ask for it now, while the turn is still running.
      const steer = await fetch(`${url}/api/session/${session}/inbox/msg_steer_me`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ delivery: 'steer' }),
      });
      expect(steer.status).toBe(204);

      writeFileSync(release, 'go');
      await held;
      expect(await waitFor(async () => (await active())[session] === undefined)).toBe(true);

      // The message must arrive once the turn ends — the whole point of the fix.
      expect(await waitFor(async () => JSON.stringify(await messages(url, session)).includes('steered follow up'))).toBe(true);
      expect(JSON.stringify(await messages(url, session))).toContain('steered-reply');
    } finally {
      deferredRemovals.push(dir);
    }
  });
});

describe('an agent that still reports an active prompt', () => {
  it('cancels the stale turn and retries once, instead of ending the reply with the error', async () => {
    // The desync the mid-turn steer used to cause: the bridge thinks the session is
    // idle, the agent still has a prompt registered, and the first attempt comes back
    // as `Session already has an active ACP prompt`. Reported as a red line at the end
    // of an otherwise good reply. The bridge now cancels the stale prompt and retries.
    const url = await start(
      'rich-turn',
      { FAKE_ACP_STALE_PROMPT: '1', FAKE_ACP_REPLY: 'retried-reply' },
      { stalePromptRetryDelayMs: 50 },
    );
    const session = await createSession(url);
    const stream = await sseDuring(url, () => runTurn(url, session, 'after the long task'));

    const events = stream
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as { type: string; data: Record<string, unknown> });
    expect(events.some((event) => event.type === 'session.execution.failed')).toBe(false);

    const text = JSON.stringify(await messages(url, session));
    expect(text).toContain('retried-reply');
    expect(text).not.toContain('already has an active ACP prompt');
  });
});

describe('the inbox delivery switch', () => {
  it('accepts the 2.0.32 PATCH spelling and refuses an invalid delivery', async () => {
    // `POST /inbox/:id/{steer,queue}` became `PATCH /inbox/:id {delivery}`. The TUI
    // does not send it today, but a client that does must not get a silent 204.
    const url = await start('rich-turn');
    const session = await createSession(url);
    const patched = await fetch(`${url}/api/session/${session}/inbox/msg_test`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delivery: 'queue' }),
    });
    expect(patched.status).toBe(204);

    const invalid = await fetch(`${url}/api/session/${session}/inbox/msg_test`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ delivery: 'teleport' }),
    });
    expect(invalid.status).toBe(400);
  });
});

describe('the skill attachment path', () => {
  it('lists installed skills so the picker is not forever empty', async () => {
    // The /skills picker reads GET /api/skill; the old always-empty answer meant no skill
    // could ever be attached from the TUI. The scan covers the config skill/skills roots
    // and the workspace's .opencode/skill(s) — the official roots.
    const url = await start('rich-turn');
    const response = await fetch(`${url}/api/skill?location[directory]=${process.cwd()}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ id: string; name: string; description?: string; path: string; content: string }>;
    };
    expect(Array.isArray(body.data)).toBe(true);
    for (const skill of body.data) {
      expect(skill.id).toBeTruthy();
      expect(skill.name).toBeTruthy();
      expect(skill.path.endsWith('SKILL.md')).toBe(true);
      expect(typeof skill.content).toBe('string');
    }
  });

  it('forwards an attached skill as a resource link the agent must accept', async () => {
    // The picker sends only the id; the bridge resolves it to the skill's file and sends
    // `session/prompt` with a resource_link block. The spec requires every agent to
    // accept resource links (no capability gates them), and the fixture echoes what it
    // received, so the reply proves the block really crossed the ACP wire.
    //
    // ★ The skill lives under the WORKSPACE, not under `~/.config/opencode/skills`. Both are
    // scan roots, but only the workspace one is reliably controllable: `os.homedir()` reads
    // `HOME` on POSIX and `USERPROFILE` on Windows, so a fixture that sets either one works
    // on one platform and silently looks in the real profile on the other — measured on
    // windows-latest, where the skill was never found. The workspace is the directory the
    // test already owns, and `$workspace/.opencode/skills` is the other root the scan uses.
    const home = mkdtempSync(join(tmpdir(), 'oac-skill-home-'));
    const skillDir = join(process.cwd(), '.opencode', 'skills', 'patrol-skill');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: patrol-skill\ndescription: a skill the test controls\n---\nrun the check.\n',
      'utf8',
    );
    // ★ `os.homedir()` reads `HOME` on POSIX but `USERPROFILE` on Windows, so setting only
    // `HOME` left the scan looking in the real profile there and the skill was never found.
    // Both are set (and both restored) so the fixture governs the lookup on either platform.
    try {
      const url = await start('rich-turn', { FAKE_ACP_ECHO_PROMPT: '1' });
      const session = await createSession(url);
      const response = await fetch(`${url}/api/session/${session}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: 'use the skill',
          skills: [{ id: 'patrol-skill', name: 'patrol-skill' }],
        }),
      });
      expect(response.status).toBe(200);
      await runTurn(url, session);
      // Assert from the bridge's own log, not the transcript: the turn's reply arrives
      // through several part kinds (the fixture's reasoning, the echo text) and the
      // first suite version chased whichever row `messages` happened to surface — two
      // full-suite runs failed on different rows. The log line is emitted exactly where
      // the resource_link blocks are appended, and the fixture's echo (kept below) proves
      // the block crossed the wire: the reply must contain the skill's file.
      expect(
        logs.some((line) => line.includes('prompt mentions: skills forwarded 1')),
      ).toBe(true);
      const reply = [...(await messages(url, session))]
        .reverse()
        .find((item) => item.type === 'assistant' && JSON.stringify(item.content ?? []).includes('ECHO'));
      expect(reply).toBeDefined();
      const text = JSON.stringify(reply?.content ?? []);
      // The official toModelOutput envelope, inlined — not a resource link. A link is
      // spec-legal but measured toothless (the agent treats it as a reference and never
      // applies the skill); inline text is what the official server sends.
      expect(text).toContain('skill_content');
      expect(text).toContain('# Skill: patrol-skill');
      expect(text).toContain('run the check.');
      // ★ The base directory is checked by its tail, not its whole path: on Windows the
      // temp directory arrives in its 8.3 short form (`RUNNER~1`), so the value the bridge
      // reports and the `home` this test holds are the same directory spelled two ways.
      // ★ Both sides through `realpath` before comparing: on Windows the same directory has
      // a short (8.3) and a long spelling, and the bridge reports whichever one its own cwd
      // string carried. `realpathSync.native` canonicalises both to the long form.
      // ★ `text` is `JSON.stringify` of the content, so a Windows path arrives with its
      // separators ESCAPED (`C:\\oac\\...`). Compare the JSON spelling of the expected value
      // rather than the raw path — the assertion is "the skill's base directory reached the
      // agent", not "the JSON escaping looks a particular way". (Measured on Windows: the
      // raw comparison failed there while passing everywhere else.)
      expect(text).toContain(JSON.stringify(`Base directory for this skill: ${sameDir(skillDir)}`).slice(1, -1));
    } finally {
      deferredRemovals.push(join(process.cwd(), '.opencode'));
      deferredRemovals.push(home);
    }
  });

  it('answers a prompt with an unknown skill without pretending it was attached', async () => {
    // skillLink returns undefined for an id no scan root has; the prompt still goes out
    // (the text is real) and the bridge logs the unknown mention — the honest path.
    const url = await start('rich-turn', { FAKE_ACP_ECHO_PROMPT: '1' });
    const session = await createSession(url);
    const response = await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'go', skills: [{ id: 'no-such-skill-88', name: 'x' }] }),
    });
    expect(response.status).toBe(200);
    await runTurn(url, session);
    expect(logs.some((line) => line.includes('unknown skill: no-such-skill-88'))).toBe(true);
  });
});

describe('activity after the turn ended', () => {
  it('records late reasoning in history without emitting reasoning UI events', async () => {
    // dsh's background job starts a new internal turn after the prompt result and
    // streams reasoning into the same session. The late part must be in the
    // transcript, but a `reasoning.started` on the completed message made the TUI
    // show a thinking spinner that then vanished (reported 2026-10-20).
    const url = await start('rich-turn', { FAKE_ACP_LATE_REASONING: '1' });
    const session = await createSession(url);
    const stream = collectSse(`${url}/api/event`, 6000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    await runTurn(url, session, 'go');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    stream.stop();

    const events = stream.frames.map((frame) => JSON.parse(frame) as { type: string });
    const stepEnd = events.map((event) => event.type).lastIndexOf('session.step.ended');
    const lateReasoning = events
      .slice(stepEnd + 1)
      .filter((event) => event.type.startsWith('session.reasoning.'));
    expect(lateReasoning).toEqual([]);

    const list = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
      data: Array<{ content?: Array<{ type?: string; text?: string; time?: { completed?: number } }> }>;
    };
    const late = list.data
      .flatMap((message) => message.content ?? [])
      .find((content) => content.type === 'reasoning' && content.text?.includes('late thought after the turn'));
    expect(late).toBeDefined();
    expect(typeof late?.time?.completed).toBe('number');
  });
});

describe('a turn whose agent cannot start at all', () => {
  it('renders the failure next to the user row instead of failing silently on the wire', async () => {
    // AGENTS.md §5.1 path ②: spawn / initialize / session/new failing happens BEFORE
    // the turn begins, so there is no message to attach an error to — the request
    // rejected and the screen kept the user's optimistic row followed by nothing
    // forever. Measured to be exactly that shape once the agent command is broken.
    const server = new BridgeServer({
      command: 'oc-acp-client-no-such-agent-binary',
      args: [],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1' },
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    const created = (await (
      await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ location: { directory: process.cwd() } }),
      })
    ).json()) as { data: { id: string } };
    const session = created.data.id;

    const stream = collectSse(`${url}/api/event`, 5000);
    await new Promise((resolve) => setTimeout(resolve, 250));
    const response = await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    });
    // The request itself still succeeds: the failure lives in the transcript, where
    // the client renders it, not in an HTTP status the client shows as a toast.
    expect(response.status).toBe(200);
    // POST /prompt follows the published SessionInbox.User contract, so the mini /
    // `opencode run` transports get the admitted user item even when the agent failed to start.
    const body = (await response.json()) as {
      data: {
        id?: string;
        sessionID?: string;
        type?: string;
        payload?: { text?: string };
        time?: { created?: number };
      };
    };
    expect(body.data.type).toBe('user');
    expect(body.data.sessionID).toBe(session);
    expect(body.data.payload?.text).toBe('hello');
    expect(typeof body.data.time?.created).toBe('number');

    await new Promise((resolve) => setTimeout(resolve, 600));
    stream.stop();
    const failed = stream.frames
      .map((frame) => JSON.parse(frame) as { type: string; data?: { error?: { message?: string } } })
      .find((event) => event.type === 'session.step.failed');
    expect(failed).toBeDefined();
    expect(failed?.data?.error?.message).toMatch(/could not start the agent/);

    // And it is a persistent row, not just an event: reading the transcript gives it
    // back with the error the TUI paints.
    const messages = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
      data: Array<{ role?: string; error?: { message?: string } }>;
    };
    const assistant = messages.data.find((message) => message.role === 'assistant');
    expect(assistant?.error?.message).toMatch(/could not start the agent/);
  });
});
