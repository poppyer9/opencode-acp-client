/**
 * Mapping an ACP form elicitation onto the form the opencode TUI renders.
 *
 * The mapping is the whole contract of the elicitation path: the agent declares a
 * flat JSON Schema, we publish a `Form.Info` (verified against
 * `packages/schema/src/form.ts` in the opencode checkout), and whatever the TUI
 * hands back becomes the `content` of an `accept`.
 *
 * The refusals matter as much as the successes. A field we cannot render means the
 * answer would silently not match the agent's schema, and the agent has no way to
 * tell that from a good answer — so it must be an explicit error instead.
 */
import { get as httpGet, type IncomingMessage } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { BridgeServer, formFromElicitation } from '../src/server.js';
import type { ElicitationRequest } from '../src/acp/types.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const servers: BridgeServer[] = [];

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
});

interface StreamEvent {
  type: string;
  data: unknown;
}

function subscribeSse(url: string): {
  events: StreamEvent[];
  ready: Promise<void>;
  until: (predicate: (events: StreamEvent[]) => boolean, timeoutMs?: number) => Promise<StreamEvent[]>;
  close: () => void;
} {
  const events: StreamEvent[] = [];
  const waiters: Array<() => void> = [];
  let buffer = '';
  let response: IncomingMessage | undefined;
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  const request = httpGet(`${url}/api/event`, {}, (incoming) => {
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
            /* split frame */
          }
        }
        for (const wake of waiters.splice(0)) wake();
        index = buffer.indexOf('\n\n');
      }
    });
  });
  request.on('error', () => {});

  return {
    events,
    ready,
    async until(predicate, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(events) && Date.now() < deadline) {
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

async function startBridge(env: Record<string, string>): Promise<string> {
  const server = new BridgeServer({
    command: process.execPath,
    args: [FAKE_AGENT],
    directory: process.cwd(),
    port: 0,
    env,
    onLog: () => {},
  });
  servers.push(server);
  const { host, port } = await server.listen();
  return `http://${host}:${port}`;
}

async function createSession(url: string): Promise<string> {
  const res = await fetch(`${url}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: { id: string } }).data.id;
}

const form = (
  properties: Record<string, unknown>,
  extra: { required?: string[]; message?: string; toolCallId?: string } = {},
): ElicitationRequest => ({
  sessionId: 'ses_1',
  mode: 'form',
  message: extra.message ?? 'Which one?',
  requestedSchema: {
    type: 'object',
    properties,
    ...(extra.required ? { required: extra.required } : {}),
  },
  ...(extra.toolCallId ? { toolCallId: extra.toolCallId } : {}),
});

describe('formFromElicitation', () => {
  it('carries the agent message as the form title', () => {
    const mapped = formFromElicitation('ses_1', 'frm_1', form({ a: { type: 'string' } }));
    expect(mapped.id).toBe('frm_1');
    expect(mapped.sessionID).toBe('ses_1');
    expect(mapped.title).toBe('Which one?');
    expect(mapped.fields).toHaveLength(1);
  });

  it('drops the synthetic free-form "other" field opencode question adds', () => {
    // opencode's question tool marks every field custom:true; for a free-form
    // question the form service then adds `q0_custom` with the same label plus
    // "(other)". The TUI showed both as tabs; the base field is already a text
    // input, and the tool only reads q0. Reported 2026-10-20 (valuation 配置刷新方式).
    const mapped = formFromElicitation(
      'ses_1',
      'frm_1',
      form({
        q0: { type: 'string', title: 'valuation 配置刷新方式', description: '你们平时怎么触发？' },
        q0_custom: {
          type: 'string',
          title: 'valuation 配置刷新方式 (other)',
          description: 'Type your own answer',
        },
      }),
    );
    expect(mapped.fields.map((field) => field.key)).toEqual(['q0']);
  });

  it('keeps a required synthetic "other" field: dropping it would break the schema', () => {
    const mapped = formFromElicitation(
      'ses_1',
      'frm_1',
      form(
        {
          q0: { type: 'string', title: 'how' },
          q0_custom: { type: 'string', title: 'how (other)', description: 'Type your own answer' },
        },
        { required: ['q0_custom'] },
      ),
    );
    expect(mapped.fields.map((field) => field.key)).toEqual(['q0', 'q0_custom']);
  });

  it('keeps a real "other" field when the base question has options', () => {
    const mapped = formFromElicitation(
      'ses_1',
      'frm_1',
      form({
        q0: { type: 'string', title: 'how', enum: ['a', 'b'] },
        q0_custom: { type: 'string', title: 'how (other)', description: 'Type your own answer' },
      }),
    );
    expect(mapped.fields.map((field) => field.key)).toEqual(['q0', 'q0_custom']);
  });

  it('falls back to a non-empty title, which Form.Info requires', () => {
    const mapped = formFromElicitation('ses_1', 'frm_1', form({ a: { type: 'string' } }, { message: '   ' }));
    expect(mapped.title).toBe('Input requested');
  });

  it('turns a string enum into options, labelled by value', () => {
    const mapped = formFromElicitation(
      'ses_1',
      'frm_1',
      form({ strategy: { type: 'string', enum: ['a', 'b'] } }),
    );
    expect(mapped.fields[0]).toMatchObject({
      key: 'strategy',
      type: 'string',
      options: [{ value: 'a', label: 'a' }, { value: 'b', label: 'b' }],
    });
  });

  // ★ Measured on screen: an agent asked a six-option question and the dialog showed ONE free-text
  // box ("Type your answer"), while the tool card beside it listed all six. The options were there;
  // the projection only knew `enum` of strings, so a labelled-choice spelling degraded to text —
  // which silently changes the question the agent asked.
  it('maps labelled choices sent as `{label, description}` objects', () => {
    const mapped = formFromElicitation(
      'ses_1',
      'frm_1',
      form({
        kiro_login2: {
          type: 'string',
          title: '选择 Kiro 登录',
          enum: [
            { label: 'Google', description: '个人 Kiro 账号最常见' },
            { label: 'GitHub', description: '用 GitHub 身份登录。' },
          ],
        },
      }),
    );
    expect(mapped.fields[0]).toMatchObject({
      type: 'string',
      options: [
        { value: 'Google', label: 'Google', description: '个人 Kiro 账号最常见' },
        { value: 'GitHub', label: 'GitHub', description: '用 GitHub 身份登录。' },
      ],
    });
  });

  it('maps `oneOf` const/title choices, keeping the const as the answer value', () => {
    const mapped = formFromElicitation(
      'ses_1',
      'frm_1',
      form({
        login: {
          type: 'string',
          oneOf: [
            { const: 'google', title: 'Google' },
            { const: 'github', title: 'GitHub', description: 'GitHub 身份' },
          ],
        },
      }),
    );
    expect(mapped.fields[0]).toMatchObject({
      options: [
        { value: 'google', label: 'Google' },
        { value: 'github', label: 'GitHub', description: 'GitHub 身份' },
      ],
    });
  });

  it('maps `anyOf` the same way, and multiselect items that use it', () => {
    const mapped = formFromElicitation(
      'ses_1',
      'frm_1',
      form({
        single: { type: 'string', anyOf: [{ const: 'a', title: 'A' }] },
        many: {
          type: 'array',
          items: { type: 'string', enum: [{ label: 'fast' }, { label: 'safe', description: 'slower' }] },
        },
      }),
    );
    expect(mapped.fields[0]).toMatchObject({ options: [{ value: 'a', label: 'A' }] });
    expect(mapped.fields[1]).toMatchObject({
      type: 'multiselect',
      options: [{ value: 'fast', label: 'fast' }, { value: 'safe', label: 'safe', description: 'slower' }],
    });
  });

  it('carries the constraints a select or text input can enforce', () => {
    const mapped = formFromElicitation(
      'ses_1',
      'frm_1',
      form({
        email: { type: 'string', format: 'email', minLength: 3, maxLength: 40, pattern: '@', default: 'a@b' },
        age: { type: 'integer', minimum: 0, maximum: 120, default: 7 },
        score: { type: 'number', minimum: 0.5 },
        brave: { type: 'boolean', default: true },
      }),
    );
    const byKey = Object.fromEntries(mapped.fields.map((field) => [field.key, field]));
    expect(byKey.email).toMatchObject({ type: 'string', format: 'email', minLength: 3, maxLength: 40, pattern: '@', default: 'a@b' });
    expect(byKey.age).toMatchObject({ type: 'integer', minimum: 0, maximum: 120, default: 7 });
    expect(byKey.score).toMatchObject({ type: 'number', minimum: 0.5 });
    expect(byKey.brave).toMatchObject({ type: 'boolean', default: true });
  });

  it('maps an array of enums onto the TUI multiselect field', () => {
    const mapped = formFromElicitation(
      'ses_1',
      'frm_1',
      form({
        extras: { type: 'array', items: { type: 'string', enum: ['fast', 'safe'] }, minItems: 1, default: ['fast'] },
      }),
    );
    expect(mapped.fields[0]).toMatchObject({
      key: 'extras',
      type: 'multiselect',
      options: [{ value: 'fast', label: 'fast' }, { value: 'safe', label: 'safe' }],
      minItems: 1,
      default: ['fast'],
    });
  });

  it('marks fields the schema requires', () => {
    const mapped = formFromElicitation(
      'ses_1',
      'frm_1',
      form({ a: { type: 'string' }, b: { type: 'string' } }, { required: ['a'] }),
    );
    const byKey = Object.fromEntries(mapped.fields.map((field) => [field.key, field.required]));
    expect(byKey).toEqual({ a: true, b: false });
  });

  it('keeps title and description when the agent supplies them', () => {
    const mapped = formFromElicitation(
      'ses_1',
      'frm_1',
      form({ a: { type: 'string', title: 'Your name', description: 'As it should appear' } }),
    );
    expect(mapped.fields[0]).toMatchObject({ title: 'Your name', description: 'As it should appear' });
  });

  it('records the tool call an elicitation belongs to', () => {
    const mapped = formFromElicitation(
      'ses_1',
      'frm_1',
      form({ a: { type: 'string' } }, { toolCallId: 'call-7' }),
    );
    // `kind` rides along: without it the web UI's request tree drops the form (see
    // FORM_KIND_ELICITATION), so the tool call and the kind are both part of the contract.
    expect(mapped.metadata).toEqual({ kind: 'mcp-elicitation', toolCallId: 'call-7' });
  });

  it('refuses a schema it cannot render completely, rather than showing part of it', () => {
    // An object field has no representation in the TUI's field union; answering
    // with a form missing it would collect a non-conforming answer.
    expect(() =>
      formFromElicitation('ses_1', 'frm_1', form({ nested: { type: 'object', properties: {} } })),
    ).toThrowError(/unsupported elicitation field "nested"/);
  });

  it('refuses an array whose items are not a string enum', () => {
    expect(() =>
      formFromElicitation('ses_1', 'frm_1', form({ list: { type: 'array', items: { type: 'number' } } })),
    ).toThrowError(/unsupported elicitation field "list"/);
  });

  it('refuses a request with no schema, and one with no fields', () => {
    expect(() => formFromElicitation('ses_1', 'frm_1', { sessionId: 'ses_1', mode: 'form' })).toThrowError(
      /requestedSchema/,
    );
    expect(() => formFromElicitation('ses_1', 'frm_1', form({}))).toThrowError(/no fields|no properties/);
  });

  it('carries the -32602 code the agent is owed for an unrenderable schema', () => {
    try {
      formFromElicitation('ses_1', 'frm_1', form({ nested: { type: 'object' } }));
      throw new Error('expected a refusal');
    } catch (err) {
      expect((err as { code?: number }).code).toBe(-32602);
    }
  });
});

describe('pre-dialog text flushing', () => {
  async function runDialogTurn(options: {
    env: Record<string, string>;
    prompt: string;
    dialogEvent: 'form.created' | 'permission.asked';
    kind: 'form' | 'permission';
    replyBody: Record<string, unknown>;
  }) {
    const url = await startBridge(options.env);
    const sessionId = await createSession(url);
    const stream = subscribeSse(url);
    await stream.ready;

    const promptRes = await fetch(`${url}/api/session/${sessionId}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: options.prompt }),
    });
    expect(promptRes.status).toBe(200);

    await stream.until((events) => events.some((e) => e.type === options.dialogEvent));
    const dialogIndex = stream.events.findIndex((e) => e.type === options.dialogEvent);
    const beforeDialog = stream.events.slice(0, dialogIndex);

    const pending = (await (await fetch(`${url}/api/session/${sessionId}/${options.kind}`)).json()) as {
      data: Array<{ id: string }>;
    };
    const dialogId = pending.data[0]!.id;
    const replyRes = await fetch(`${url}/api/session/${sessionId}/${options.kind}/${dialogId}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(options.replyBody),
    });
    expect(replyRes.status).toBe(204);

    await stream.until((events) => events.some((e) => e.type === 'session.execution.succeeded'));
    stream.close();
    return { sessionId, beforeDialog, allEvents: stream.events };
  }

  it('closes open text parts before emitting form.created and starts a fresh ordinal afterward', async () => {
    const { sessionId, beforeDialog, allEvents } = await runDialogTurn({
      env: { FAKE_ACP_ELICIT: 'form', FAKE_ACP_PRE_ELICIT_TEXT: 'Proposed slices before form' },
      prompt: 'ask me',
      dialogEvent: 'form.created',
      kind: 'form',
      replyBody: { answer: { strategy: 'balanced' } },
    });

    const textEnded = beforeDialog.find((e) => e.type === 'session.text.ended');
    expect(textEnded?.data).toMatchObject({
      sessionID: sessionId,
      ordinal: 0,
      text: 'Proposed slices before form',
    });

    const endedTexts = allEvents
      .filter((e) => e.type === 'session.text.ended')
      .map((e) => e.data as { ordinal?: number; text?: string });
    expect(endedTexts).toHaveLength(2);
    expect(endedTexts[0]).toMatchObject({ ordinal: 0, text: 'Proposed slices before form' });
    expect(endedTexts[1]?.ordinal).toBe(1);
    expect(endedTexts[1]?.text).toContain('ELICIT');
    expect(endedTexts[1]?.text).not.toContain('Proposed slices before form');
  });

  it('closes open reasoning parts alongside text before emitting form.created', async () => {
    const { sessionId, beforeDialog } = await runDialogTurn({
      env: {
        FAKE_ACP_ELICIT: 'form',
        FAKE_ACP_PRE_ELICIT_REASONING: '1',
        FAKE_ACP_PRE_ELICIT_TEXT: 'Proposed slices before form',
      },
      prompt: 'think then ask',
      dialogEvent: 'form.created',
      kind: 'form',
      replyBody: { answer: { strategy: 'balanced' } },
    });

    const reasoningEnded = beforeDialog.find((e) => e.type === 'session.reasoning.ended');
    expect(reasoningEnded?.data).toMatchObject({
      sessionID: sessionId,
      ordinal: 0,
      text: 'Evaluating approach before form.',
    });
    const textEnded = beforeDialog.find((e) => e.type === 'session.text.ended');
    expect(textEnded?.data).toMatchObject({
      sessionID: sessionId,
      ordinal: 0,
      text: 'Proposed slices before form',
    });
  });

  it('closes open text parts before emitting permission.asked and starts a fresh ordinal afterward', async () => {
    const { sessionId, beforeDialog, allEvents } = await runDialogTurn({
      env: { FAKE_ACP_PERMISSION: 'allow', FAKE_ACP_PRE_PERMISSION_TEXT: 'About to run a check' },
      prompt: 'check permission',
      dialogEvent: 'permission.asked',
      kind: 'permission',
      replyBody: { decision: 'once' },
    });

    const textEnded = beforeDialog.find((e) => e.type === 'session.text.ended');
    expect(textEnded?.data).toMatchObject({
      sessionID: sessionId,
      ordinal: 0,
      text: 'About to run a check',
    });

    const endedTexts = allEvents
      .filter((e) => e.type === 'session.text.ended')
      .map((e) => e.data as { ordinal?: number; text?: string });
    expect(endedTexts).toHaveLength(2);
    expect(endedTexts[0]).toMatchObject({ ordinal: 0, text: 'About to run a check' });
    expect(endedTexts[1]?.ordinal).toBe(1);
    expect(endedTexts[1]?.text).not.toContain('About to run a check');
  });
});
