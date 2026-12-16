import { describe, expect, it } from 'vitest';

import { isRealModelRef, type BridgeEvent, type Location, type ToolPart } from '../src/contract.js';
import { projectMessage } from '../src/project.js';
import { BridgeState } from '../src/state.js';
import { AcpTranslator, isPartialToolInput, mapToolStatus, toolOutput, withClientInputKey } from '../src/translate/events.js';

const LOCATION: Location = {
  directory: '/tmp/work',
  project: { id: 'p', directory: '/tmp/work', canonical: '/tmp/work' },
};

function harness() {
  const state = new BridgeState();
  const events: BridgeEvent[] = [];
  const sink = {
    emit(event: Omit<BridgeEvent, 'id'>) {
      const framed = { ...event, id: `e${events.length}` } as BridgeEvent;
      events.push(framed);
      return framed;
    },
  };
  const logs: string[] = [];
  const translator = new AcpTranslator(state, sink, LOCATION, (line) => logs.push(line));
  const record = state.createSession(LOCATION);
  return { state, events, translator, record, logs, types: () => events.map((e) => e.type) };
}

describe('AcpTranslator', () => {
  it('clears the previous terminal outcome when a new turn begins', () => {
    const { translator, record } = harness();
    translator.beginTurn(record);
    translator.endTurn(record, { error: 'provider failed' });
    expect(record.session.outcome).toBe('failed');
    translator.beginTurn(record);
    expect(record.session.outcome).toBeUndefined();
  });

  it('learns the agent name when the translator was created before the agent', () => {
    // A turn that could not start renders its failure through a translator that has
    // no agent yet, so it reports the `acp` placeholder. Before a retry succeeds the
    // real name must replace it, or every later row's footer keeps saying `acp`.
    const { translator, record, events } = harness();
    translator.setAgentName('real-agent');
    translator.beginTurn(record);
    // No assistant row until the first part: emitting step.started at prompt
    // acceptance is what painted the extra blank line before the reply.
    expect(events.some((event) => event.type === 'session.step.started')).toBe(false);
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } });
    const started = events.find((event) => event.type === 'session.step.started');
    expect((started?.data as { agent?: string } | undefined)?.agent).toBe('real-agent');
    // v2.0.32's `Step.Started` carries the dispatch time as `started`; the client
    // tolerates its absence, but the schema declares it, so we send it.
    expect(typeof (started?.data as { started?: unknown } | undefined)?.started).toBe('number');
    // The placeholder and `unknown` are not names: they must not overwrite a real
    // one, so the NEXT turn's row still carries the agent's own name.
    translator.setAgentName('acp');
    translator.setAgentName('unknown');
    events.length = 0;
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'again' } });
    const again = events.find((event) => event.type === 'session.step.started');
    expect((again?.data as { agent?: string } | undefined)?.agent).toBe('real-agent');
  });

  it('ends each text block with its own text, not the first block of the turn', () => {
    // Measured on the owner's live session: intro text, two tools, summary text. The turn-end
    // path emitted one `session.text.ended` carrying the *first* text part, while the shipped
    // client applies that event to the *last* text entry — so the summary was overwritten with
    // the intro and the screen showed the intro twice. Each `ended` must carry the text of the
    // block it closes.
    const { translator, record, events, state } = harness();
    const messageId = translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'intro text' },
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-x',
      title: 'echo',
      kind: 'other',
      status: 'in_progress',
      rawInput: {},
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-x',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'tool output' } }],
    });
    translator.apply(record, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'summary text' },
    });
    translator.endTurn(record);

    const ended = events.filter((e) => e.type === 'session.text.ended');
    expect(ended.map((e) => (e.data as { text?: string }).text)).toEqual(['intro text', 'summary text']);
    // And the stored transcript keeps both blocks in order.
    const texts = state
      .partsOf(record, messageId)
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map((part) => part.text);
    expect(texts).toEqual(['intro text', 'summary text']);
  });

  it('always names a model on step.started, even before the agent reports one', () => {
    // The shipped client inserts the assistant row from this event and dereferences
    // `message.model.providerID` without a guard, so `model: undefined` crashes the TUI rather
    // than merely omitting a label. The schema makes the field optional; v2.0.28 does not honour
    // that here. Until the agent reports a model, name the placeholder.
    const { translator, record, events } = harness();
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'one' } });
    const step = events.find((e) => e.type === 'session.step.started');
    expect(step?.data).toMatchObject({ model: { id: 'unknown', providerID: 'acp' } });

    // Once the session knows its model, that is what the row must carry instead.
    record.model = { providerID: 'fake', modelID: 'model-1' };
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'two' } });
    const next = [...events].reverse().find((e) => e.type === 'session.step.started');
    expect(next?.data).toMatchObject({ model: { id: 'model-1', providerID: 'fake' } });
  });

  it('snapshots the active model per assistant message across mid-turn and post-turn switches', () => {
    const { translator, state, record, events } = harness();
    // Turn 1 starts on model-1, switches session model to model-2 mid-turn before the first chunk.
    record.model = { providerID: 'fake', modelID: 'model-1', variant: 'medium' };
    const m1 = translator.beginTurn(record);
    record.model = { providerID: 'fake', modelID: 'model-2', variant: 'high' };
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn 1' } });
    translator.endTurn(record);

    expect(state.getMessage(record, m1)?.model).toEqual({
      providerID: 'fake',
      modelID: 'model-1',
      variant: 'medium',
    });
    const step1 = events.find(
      (e) => e.type === 'session.step.started' && (e.data as { assistantMessageID?: string }).assistantMessageID === m1,
    );
    expect(step1?.data).toMatchObject({ model: { id: 'model-1', providerID: 'fake', variant: 'medium' } });

    // Turn 2 starts on model-2 and stays on model-2.
    const m2 = translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn 2' } });
    translator.endTurn(record);
    expect(state.getMessage(record, m2)?.model).toEqual({
      providerID: 'fake',
      modelID: 'model-2',
      variant: 'high',
    });

    // Turn 3 starts with no model yet; when model arrives before ensureStep, backfill it.
    record.model = undefined;
    const m3 = translator.beginTurn(record);
    expect(state.getMessage(record, m3)?.model).toBeUndefined();
    record.model = { providerID: 'fake', modelID: 'model-3' };
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn 3' } });
    translator.endTurn(record);
    expect(state.getMessage(record, m3)?.model).toEqual({ providerID: 'fake', modelID: 'model-3' });

    // Turn 4 starts on the acp/default placeholder; it must not freeze the placeholder on the message.
    record.model = { providerID: 'acp', modelID: 'default' };
    const m4 = translator.beginTurn(record);
    expect(state.getMessage(record, m4)?.model).toBeUndefined();
    // If a real model arrives before ensureStep, backfill it.
    record.model = { providerID: 'fake', modelID: 'model-4' };
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn 4' } });
    translator.endTurn(record);
    expect(state.getMessage(record, m4)?.model).toEqual({ providerID: 'fake', modelID: 'model-4' });

    // Turn 5 starts without a model and receives a deferred mid-turn switch before ensureStep:
    // ensureStep must not stamp the deferred next model onto the running turn or step.started.
    record.model = undefined;
    const m5 = translator.beginTurn(record);
    record.model = { providerID: 'fake', modelID: 'model-5-next' };
    record.pendingModel = { providerID: 'fake', modelID: 'model-5-next' };
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn 5' } });
    translator.endTurn(record);
    expect(state.getMessage(record, m5)?.model).toBeUndefined();
    const step5 = events.find(
      (e) => e.type === 'session.step.started' && (e.data as { assistantMessageID?: string }).assistantMessageID === m5,
    );
    expect(step5?.data).toMatchObject({ model: { id: 'unknown', providerID: 'acp' } });
    record.pendingModel = undefined;

    // Turn 6 starts while pendingModel is active: beginTurn must not freeze it either.
    record.model = { providerID: 'fake', modelID: 'model-6-pending' };
    record.pendingModel = { providerID: 'fake', modelID: 'model-6-pending' };
    const m6 = translator.beginTurn(record);
    expect(state.getMessage(record, m6)?.model).toBeUndefined();
    record.pendingModel = undefined;

    // Turn 7 normalizes variant whitespace and drops the 'default' sentinel.
    record.model = { providerID: 'fake', modelID: 'model-7', variant: '  high  ' };
    const m7 = translator.beginTurn(record);
    expect(state.getMessage(record, m7)?.model).toEqual({
      providerID: 'fake',
      modelID: 'model-7',
      variant: 'high',
    });
    record.model = { providerID: 'fake', modelID: 'model-7', variant: 'default' };
    const m8 = translator.beginTurn(record);
    expect(state.getMessage(record, m8)?.model).toEqual({
      providerID: 'fake',
      modelID: 'model-7',
    });

    // isRealModelRef trims whitespace and rejects untrimmed placeholders.
    expect(isRealModelRef({ modelID: '  ' })).toBe(false);
    expect(isRealModelRef({ providerID: 'acp', modelID: '  ' })).toBe(false);
    expect(isRealModelRef({ providerID: 'acp', modelID: 'default ' })).toBe(false);
    expect(isRealModelRef({ providerID: ' acp', modelID: 'default' })).toBe(false);
    expect(isRealModelRef({ providerID: 'other', modelID: 'default' })).toBe(true);
  });

  it('turns an agent message chunk into a delta plus a part update', () => {
    const { translator, record, events, types } = harness();
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'hello' },
    });
    expect(types()).toContain('message.part.updated');
    // First sighting of a part emits only `updated`; the TUI creates from it.
    expect(types().filter((t) => t === 'message.part.delta')).toHaveLength(0);

    translator.apply(record, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: ' world' },
    });
    const delta = events.find((e) => e.type === 'message.part.delta');
    expect(delta?.data).toMatchObject({ delta: ' world', field: 'text' });
  });

  it('accumulates text into one part rather than many', () => {
    const { translator, record, state } = harness();
    const messageId = translator.beginTurn(record);
    for (const text of ['a', 'b', 'c']) {
      translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    }
    const parts = state.partsOf(record, messageId);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({ type: 'text', text: 'abc' });
  });

  it('maps a thought chunk to a reasoning part', () => {
    const { translator, record, state } = harness();
    const messageId = translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'hmm' },
    });
    expect(state.partsOf(record, messageId)[0]).toMatchObject({ type: 'reasoning', text: 'hmm' });
  });

  it('ignores user chunks because the prompt already rendered the bubble', () => {
    const { translator, record, events } = harness();
    translator.beginTurn(record);
    const before = events.length;
    translator.apply(record, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: 'echo' },
    });
    expect(events.length).toBe(before);
  });

  it('turns a plan update during a turn into a completed todowrite tool part and events', () => {
    const { translator, record, state, events, types } = harness();
    const messageId = translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'plan',
      entries: [
        { content: 'a', status: 'completed', priority: 'high' },
        { content: 'b', status: 'in_progress', priority: 'medium' },
        { content: 'c', status: 'pending', priority: 'low' },
      ],
    });
    expect(types()).not.toContain('todo.updated');
    expect(types()).toContain('session.tool.input.started');
    expect(types()).toContain('session.tool.input.ended');
    expect(types()).toContain('session.tool.called');
    expect(types()).toContain('session.tool.success');

    const started = events.find((e) => e.type === 'session.tool.input.started');
    expect(started?.data).toMatchObject({ name: 'todowrite' });
    const success = events.find((e) => e.type === 'session.tool.success');
    expect((success?.data as { content?: unknown[] }).content).toEqual([{ type: 'text', text: '' }]);

    const parts = state.partsOf(record, messageId);
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      type: 'tool',
      tool: 'todowrite',
      state: {
        status: 'completed',
        input: {
          todos: [
            { content: 'a', status: 'completed' },
            { content: 'b', status: 'in_progress' },
            { content: 'c', status: 'pending' },
          ],
        },
      },
    });
    const projected = projectMessage(state.getMessage(record, messageId)!, parts, { agent: 'acp' });
    expect(projected.content?.[0]).toMatchObject({
      type: 'tool',
      name: 'todowrite',
      state: {
        status: 'completed',
        input: {
          todos: [
            { content: 'a', status: 'completed' },
            { content: 'b', status: 'in_progress' },
            { content: 'c', status: 'pending' },
          ],
        },
      },
    });
  });

  it('keeps one tool part per toolCallId across updates', () => {
    const { translator, record, state } = harness();
    const messageId = translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c1',
      title: 'bash',
      status: 'in_progress',
      rawInput: { cmd: 'ls' },
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'out' } }],
    });
    const tools = state.partsOf(record, messageId).filter((p) => p.type === 'tool');
    expect(tools).toHaveLength(1);
    expect(tools[0]).toMatchObject({ callID: 'c1', state: { status: 'completed', output: 'out' } });
  });

  it('closes an open reasoning part when the turn ends', () => {
    const { translator, record, state, events } = harness();
    const messageId = translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'thinking' },
    });
    translator.endTurn(record);
    const part = state.partsOf(record, messageId)[0];
    expect(part?.type).toBe('reasoning');
    expect((part as { time: { end?: number } }).time.end).toBeTypeOf('number');
    // turn.wait / turn.idle bracket the turn.
    expect(events.map((e) => e.type)).toContain('turn.wait');
    expect(events.map((e) => e.type)).toContain('turn.idle');
  });

  // ★ A tool event never carries `content: []`. The spec types it `NonEmptyArray`, and opencode
  // v2.3's client acts on that: with image preview off it rewrites content through
  // `[r(n[0]), ...]`, `r` reads `n[0].type`, and on `[]` the handler throws
  // `TypeError: ... (evaluating 'd.type')`. That uncaught exception swallowed the
  // `session.execution.interrupted` that clears the spinner, so a double-Esc on a turn with a
  // shell tool in flight left the footer on `esc interrupt` forever — reproduced in tmux on the
  // real TUI, with both the fake agent and `dsh`.
  it('never sends an empty content array on a tool event', () => {
    const { translator, record, events } = harness();
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-cancel',
      title: 'bash',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'sleep 600' },
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-empty',
      title: 'noop',
      kind: 'other',
      status: 'in_progress',
    });
    translator.apply(record, { sessionUpdate: 'tool_call_update', toolCallId: 'c-empty', status: 'completed' });
    // The cancel path: an in-flight tool closed by the bridge itself.
    translator.closeOpenToolCalls(record, 'cancelled');
    // And the agent's own late terminal update, the shape dsh sends.
    translator.apply(record, { sessionUpdate: 'tool_call_update', toolCallId: 'c-cancel', status: 'failed' });
    const toolEvents = events.filter(
      (event) => event.type === 'session.tool.failed' || event.type === 'session.tool.success',
    ) as Array<{ type: string; data: { content?: unknown[] } }>;
    expect(toolEvents.length).toBeGreaterThanOrEqual(2);
    for (const event of toolEvents) {
      if (event.data.content !== undefined) expect(event.data.content.length).toBeGreaterThan(0);
      if (event.type === 'session.tool.success') expect(event.data.content?.length).toBeGreaterThan(0);
    }
  });

  it('ends a cancelled turn as interrupted, never as succeeded', () => {
    const { translator, record, events } = harness();
    translator.beginTurn(record);
    translator.endTurn(record, { interrupted: true });
    const types = events.map((e) => e.type);
    expect(types).toContain('session.execution.interrupted');
    // The client maps a success to `outcome: "succeeded"`, which is a lie for a
    // turn the user cancelled.
    expect(types).not.toContain('session.execution.succeeded');
    expect(types).not.toContain('session.execution.failed');
    // The event carries a `reason`, and the spec requires one
    // (`user | shutdown | superseded | inactivity`).
    const interrupted = events.find((event) => event.type === 'session.execution.interrupted') as
      | { data?: { reason?: unknown } }
      | undefined;
    expect(interrupted?.data?.reason).toBe('user');
  });

  it('records an error on the assistant message when the turn fails', () => {
    const { translator, record, state } = harness();
    const messageId = translator.beginTurn(record);
    translator.endTurn(record, { error: 'boom' });
    expect(state.getMessage(record, messageId)?.error?.message).toBe('boom');
  });

  it('logs unknown updates instead of silently dropping them', () => {
    const logs: string[] = [];
    const state = new BridgeState();
    const record = state.createSession(LOCATION);
    const translator = new AcpTranslator(
      state,
      { emit: (e) => ({ ...e, id: 'x' }) },
      LOCATION,
      (line) => logs.push(line),
    );
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'something_new_entirely' });
    expect(logs.some((l) => l.includes('something_new_entirely'))).toBe(true);
  });
});

describe('mapToolStatus', () => {
  it('never reports an unknown status as completed', () => {
    // ACP: a `tool_call`'s status "defaults to `pending`", so an absent one is pending, not
    // running — the old default turned a tool that never started into a spinner. An
    // unrecognised string is not a terminal state either.
    expect(mapToolStatus(undefined)).toBe('pending');
    expect(mapToolStatus('weird')).toBe('pending');
    expect(mapToolStatus('completed')).toBe('completed');
  });

  it('maps the shapes agents actually send', () => {
    expect(mapToolStatus('completed')).toBe('completed');
    expect(mapToolStatus('failed')).toBe('error');
    expect(mapToolStatus('pending')).toBe('pending');
  });
});

describe('toolOutput', () => {
  it('reads a string rawOutput', () => {
    expect(toolOutput({ sessionUpdate: 'tool_call', rawOutput: 'done' })).toBe('done');
  });

  it('reads nested ACP content blocks', () => {
    expect(
      toolOutput({
        sessionUpdate: 'tool_call_update',
        content: [{ type: 'content', content: { type: 'text', text: 'hi' } }],
      }),
    ).toBe('hi');
  });
});

/**
 * ACP: "The Client **SHOULD** preemptively mark all non-finished tool calls
 * pertaining to the current turn as `cancelled` as soon as it sends the
 * `session/cancel` notification."
 *
 * opencode has no `cancelled` tool state, so the contract is met with the
 * terminal state it does have. What must not happen is a row left `running`: the
 * aborted turn will never send the update that would close it.
 */
describe('cancelling an aborted turn', () => {
  it('closes tool calls that have not finished', () => {
    const { translator, record, state, events, types } = harness();
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'bash', status: 'in_progress' });
    translator.apply(record, { sessionUpdate: 'tool_call', toolCallId: 'c2', title: 'grep', status: 'pending' });

    const messageId = state.getMessage(record, record.messages[record.messages.length - 1]!.id)!.id;
    expect(translator.closeOpenToolCalls(record, 'cancelled: the turn was aborted before this tool finished')).toBe(2);
    expect(
      state.partsOf(record, messageId).map((part) => (part.type === 'tool' ? part.state.status : 'other')),
    ).toEqual(['error', 'error']);
    expect(types().filter((t) => t === 'session.tool.failed')).toHaveLength(2);
    expect(events.some((e) => JSON.stringify(e.data).includes('the turn was aborted'))).toBe(true);
  });

  it('leaves finished tool calls alone', () => {
    const { translator, record, state } = harness();
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'bash' });
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c1',
      status: 'completed',
      content: [{ type: 'text', text: 'ok' }],
    });

    expect(translator.closeOpenToolCalls(record, 'cancelled: the turn was aborted before this tool finished')).toBe(0);
    const messageId = record.messages[record.messages.length - 1]!.id;
    expect(state.partsOf(record, messageId)[0]).toMatchObject({ state: { status: 'completed', output: 'ok' } });
  });

  it('treats an agent-sent cancelled status as terminal, not as a spinner', () => {
    expect(mapToolStatus('cancelled')).toBe('error');
    expect(mapToolStatus('canceled')).toBe('error');
  });
});

/**
 * ACP reserves `_meta` for extensions: a client must not clobber an agent's keys,
 * and it must not simply drop them either. opencode's HTTP schemas have no field
 * for it, so it lives on the session record.
 */
describe('_meta', () => {
  it('is kept on the session and merged across updates', () => {
    const { translator, record } = harness();
    translator.apply(record, {
      sessionUpdate: 'usage_update',
      used: 1,
      size: 10,
      _meta: { 'acme/one': 1 },
    });
    expect(record.meta).toEqual({ 'acme/one': 1 });

    translator.apply(record, {
      sessionUpdate: 'usage_update',
      used: 2,
      size: 10,
      _meta: { 'acme/two': 2 },
    });
    // The earlier key survives: merging, not replacing.
    expect(record.meta).toEqual({ 'acme/one': 1, 'acme/two': 2 });
  });

  it('leaves the session alone when there is no _meta, and ignores a non-object', () => {
    const { translator, record } = harness();
    translator.apply(record, { sessionUpdate: 'usage_update', used: 1, size: 10 });
    expect(record.meta).toBeUndefined();
    translator.apply(record, { sessionUpdate: 'usage_update', used: 1, size: 10, _meta: 'nope' });
    expect(record.meta).toBeUndefined();
  });
});

describe('a long string input on a generic tool', () => {
  it('keeps the TUI header short while preserving the full value for expansion', () => {
    const { translator, record, state } = harness();
    translator.beginTurn(record);
    const content = `m05041–m05097 L4 HTML 增改与隐藏任务核查\n${'x'.repeat(500)}`;
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-compress',
      name: 'compress',
      kind: 'other',
      status: 'in_progress',
      rawInput: { content },
    });
    const messageId = record.messages[record.messages.length - 1]!.id;
    const part = state.partsOf(record, messageId).find((item) => item.type === 'tool') as ToolPart;
    expect(part.tool).toBe('compress');
    expect(part.state.input).toEqual({
      content: 'm05041–m05097 L4 HTML 增改与隐藏任务核查',
      contentFull: { text: content },
    });
  });

  it('leaves known tool cards untouched, because their renderers read content directly', () => {
    const { translator, record, state } = harness();
    translator.beginTurn(record);
    const content = 'x'.repeat(500);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-write',
      name: 'write',
      kind: 'edit',
      status: 'in_progress',
      rawInput: { path: '/tmp/a.txt', content },
    });
    const messageId = record.messages[record.messages.length - 1]!.id;
    const part = state.partsOf(record, messageId).find((item) => item.type === 'tool') as ToolPart;
    expect(part.state.input).toMatchObject({ path: '/tmp/a.txt', content });
  });
});

describe('a tool whose first frame carries no input', () => {
  it('reports an empty record, never null, so the client cannot crash', () => {
    // Measured on the real TUI: the first `tool_call` of a dsh turn can arrive with
    // no `rawInput` at all. The client stores `running` inputs as a record and runs
    // `Object.entries` over it, so `input: undefined` took the whole TUI down with
    // "Object.entries requires that input parameter not be null or undefined".
    const { translator, record, events } = harness();
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'tool_call', toolCallId: 'c-none', title: 'bash all commands' });

    const called = events.find((event) => event.type === 'session.tool.called');
    expect((called?.data as { input?: unknown } | undefined)?.input).toEqual({});
  });

  it('prefers the programmatic name over the human title', () => {
    // ACP: `name` is the tool's program name, `title` is prose for humans. The client
    // picks its row component by this value, so the title made a shell row render as
    // an unknown tool ("Writing command…").
    const { translator, record, events } = harness();
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-named',
      name: 'bash',
      title: 'bash all commands',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'ls' },
    });
    const started = events.find((event) => event.type === 'session.tool.input.started');
    expect((started?.data as { name?: string } | undefined)?.name).toBe('bash');
  });

  it('defers session.tool.called while rawInput holds only a streaming JSON fragment in arguments', () => {
    const { translator, record, events } = harness();
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-frag',
      name: 'bash',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { arguments: '{"' },
    });
    expect(events.some((event) => event.type === 'session.tool.input.started')).toBe(true);
    expect(events.some((event) => event.type === 'session.tool.called')).toBe(false);

    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c-frag',
      status: 'in_progress',
      rawInput: { command: 'echo ready' },
    });
    const called = events.filter((event) => event.type === 'session.tool.called');
    expect(called).toHaveLength(1);
    expect((called[0]?.data as { input?: { command?: string } }).input?.command).toBe('echo ready');
  });
});

describe('a title that arrives after the first frame', () => {
  it('lets the later, real caption replace the generic one', () => {
    // dsh sends `title: "bash all commands"` with the pending frame and the real
    // command only with in_progress. Keeping the FIRST title froze the generic
    // caption into the row and into the reloaded projection.
    const { translator, record, state } = harness();
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-title',
      title: 'bash all commands',
      kind: 'other',
      status: 'pending',
      rawInput: { command: 'ls -la' },
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c-title',
      status: 'in_progress',
      title: 'ls -la',
    });

    const messageId = record.messages[record.messages.length - 1]!.id;
    const part = state.partsOf(record, messageId).find((item) => item.type === 'tool');
    expect(part).toMatchObject({ type: 'tool', state: { title: 'ls -la' } });
  });
});

describe('the ACP tool kind', () => {
  it('is recorded on the part, so a projection can present the row correctly', () => {
    // ACP's `kind` is what tells a client how to present a call ("execute" → a command).
    // It must survive into our part, not just ride the event: a reloaded transcript is
    // rebuilt from these parts.
    const { translator, record, state } = harness();
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-kind',
      name: 'bash',
      kind: 'execute',
      title: 'ls -la',
      status: 'pending',
      rawInput: { command: 'ls -la' },
    });

    const messageId = record.messages[record.messages.length - 1]!.id;
    const part = state.partsOf(record, messageId).find((item) => item.type === 'tool');
    expect(part).toMatchObject({ type: 'tool', tool: 'bash', state: { kind: 'execute' } });
  });

  it('projects an execute-kind call with no program name as a shell row', () => {
    // dsh names nothing but a title; `kind: "execute"` is then the only signal that this
    // is a command. Without it the client renders a generic card it cannot expand.
    const part: ToolPart = {
      id: 'prt_k1', sessionID: 'ses_1', messageID: 'msg_a1', type: 'tool',
      callID: 'call-k', tool: 'tool',
      state: { status: 'completed', input: {}, output: 'ok', kind: 'execute', time: { start: 1, end: 2 } },
    };
    const projected = projectMessage(
      { id: 'msg_a1', sessionID: 'ses_1', role: 'assistant', time: { created: 1, completed: 2 } },
      [part],
      { agent: 'fake-acp' },
    );
    expect((projected.content?.[0] as { name?: string }).name).toBe('shell');
  });
});

describe('the input key the client renders from', () => {
  // ACP declares `rawInput` as "any JSON value" and gives `kind` as the display category,
  // while opencode's TUI renders a read/edit row from `input.path` and a shell row from
  // `input.command`. An agent that follows the spec with `{file_path}` therefore showed an
  // empty "Preparing edit…" row (measured on v2.2.0), so the kind adds the key it reads.
  it('adds input.path for a read/edit whose path lives under another key', () => {
    expect(withClientInputKey({ file_path: '/tmp/a.py' }, 'edit', 'edit')).toMatchObject({
      file_path: '/tmp/a.py',
      path: '/tmp/a.py',
    });
    expect(withClientInputKey({ filePath: '/tmp/b.py' }, 'read', 'read')).toMatchObject({ path: '/tmp/b.py' });
  });

  it('never overwrites a path the agent already sent', () => {
    expect(withClientInputKey({ path: '/real.py', file_path: '/other.py' }, 'edit', 'edit')).toEqual({
      path: '/real.py',
      file_path: '/other.py',
    });
  });

  it('adds input.command for an execute call', () => {
    expect(withClientInputKey({ cmd: 'ls -la' }, 'execute', 'bash')).toMatchObject({ command: 'ls -la' });
  });

  it('leaves an input alone when neither the kind nor an argument name says anything', () => {
    // ★ A recognisable argument NAME is a signal of its own: `dsh --profile acp` sends
    // `kind: "other"` for everything, so refusing to read `file_path` there would leave its
    // read/edit rows empty. What must not happen is guessing from an unrelated value.
    expect(withClientInputKey({ n: 3 }, 'other', 'read-ish')).toEqual({ n: 3 });
    expect(withClientInputKey('a string', 'read', 'read')).toBe('a string');
  });

  // Measured on `agy acp` (2026-11-29): its tools send PascalCase argument names —
  // `{Path, Content}` for `write_file`, `{Path, Target, Replacement}` for `edit_file`,
  // `{Path, StartLine, EndLine}` for `read_file`, `{CommandLine}` for `run_command`.
  // The TUI reads `input.path`/`input.content`/`input.offset`/`input.command`, so
  // every one of these rendered as an empty card while the data sat right there.
  it('synthesizes the keys the client reads from PascalCase arguments', () => {
    expect(withClientInputKey({ Path: '/tmp/a.py', Content: 'print(1)\n' }, 'edit', 'write_file')).toMatchObject({
      Path: '/tmp/a.py',
      Content: 'print(1)\n',
      path: '/tmp/a.py',
      content: 'print(1)\n',
    });
    expect(withClientInputKey({ CommandLine: 'git status' }, 'execute', 'run_command')).toMatchObject({
      CommandLine: 'git status',
      command: 'git status',
    });
    expect(withClientInputKey({ Path: '/a.ts', StartLine: 10, EndLine: 19 }, 'read', 'read_file')).toMatchObject({
      path: '/a.ts',
      offset: 10,
      limit: 10,
    });
  });

  it('reads a path by its argument name, so a relative one survives too', () => {
    // `firstPathLike` only recognises `/`, `~/` and `./`; an agent may name a path
    // relative to its workspace, and the key itself already says it is the path.
    expect(withClientInputKey({ Path: 'src/a.ts' }, 'read', 'read_file')).toMatchObject({ path: 'src/a.ts' });
  });

  it('does not turn an edit pair into a whole-file write body', () => {
    // `Target`/`Replacement` (and the snake_case pairs) are the two halves of an edit.
    // Copying the new half onto `input.content` would make the Write card claim the
    // snippet is the file's content, and the Edit card is where it belongs.
    const input = withClientInputKey({ Path: '/a.ts', Target: 'a', Replacement: 'b' }, 'edit', 'edit_file') as Record<
      string,
      unknown
    >;
    expect(input).toMatchObject({ path: '/a.ts' });
    expect(input.content).toBeUndefined();
  });

  it('never overwrites a key the agent already sent in the client spelling', () => {
    expect(
      withClientInputKey({ path: '/real.py', Path: '/other.py', content: 'mine', Content: 'theirs' }, 'edit', 'write_file'),
    ).toEqual({ path: '/real.py', Path: '/other.py', content: 'mine', Content: 'theirs' });
  });

  it('prefers higher-priority key names over lower-priority aliases regardless of key order', () => {
    expect(
      withClientInputKey({ text: 'summary', Content: 'real body', Path: '/a.py' }, 'edit', 'write_file'),
    ).toMatchObject({ content: 'real body', path: '/a.py' });
  });

  it('additively normalizes checklist shapes into input.todos and maps status synonyms', () => {
    const stepsInput = {
      steps: [
        { title: 'Read code', status: 'done' },
        { title: 'Write tests', status: 'running' },
        { title: 'Skip old step', status: 'skipped' },
        { title: 'Ship', status: 'todo' },
      ],
    };
    expect(withClientInputKey(stepsInput, 'other', 'checklist')).toEqual({
      ...stepsInput,
      todos: [
        { content: 'Read code', status: 'completed' },
        { content: 'Write tests', status: 'in_progress' },
        { content: 'Skip old step', status: 'cancelled' },
        { content: 'Ship', status: 'pending' },
      ],
    });

    const planInput = {
      explanation: 'update',
      plan: [
        { step: 'A', status: 'complete' },
        { step: 'B', status: 'active' },
        { step: 'C', status: 'failed' },
        { step: 'D', status: 'canceled' },
      ],
    };
    expect(withClientInputKey(planInput, 'other', 'planner')).toEqual({
      ...planInput,
      todos: [
        { content: 'A', status: 'completed' },
        { content: 'B', status: 'in_progress' },
        { content: 'C', status: 'cancelled' },
        { content: 'D', status: 'cancelled' },
      ],
    });

    // Preserves valid canonical todos untouched, and skips non-checklist inputs.
    const validTodos = { todos: [{ content: 'Already valid', status: 'completed' }] };
    expect(withClientInputKey(validTodos, 'other', 'todowrite')).toEqual(validTodos);
    // An empty `todos: []` alongside a valid `steps` array still extracts `todos`.
    expect(
      withClientInputKey({ todos: [], steps: [{ title: 'Recovered', status: 'done' }] }, 'other', 'checklist'),
    ).toEqual({
      todos: [{ content: 'Recovered', status: 'completed' }],
      steps: [{ title: 'Recovered', status: 'done' }],
    });
    expect(withClientInputKey({ plan: 'plain text', steps: 5 }, 'other', 'other')).toEqual({
      plan: 'plain text',
      steps: 5,
    });
  });
});

describe('search, web and shell argument names are normalised additively', () => {
  // OpenCode v2 reads `input.pattern` (<Glob>/<Grep>), `input.query` (<WebSearch>),
  // `input.url` (<WebFetch>) and `input.workdir` (<Shell>); an agent may name those
  // arguments anything. Measured: 15/15 `search_web` cards stuck on "Searching content…"
  // because `input.query` was never populated.
  it('populates input.pattern for code/content search argument spellings', () => {
    expect(withClientInputKey({ Pattern: 'TODO' }, 'search', 'grep', 'grep')).toMatchObject({ pattern: 'TODO' });
    expect(withClientInputKey({ Regex: 'x+y' }, 'other', 'rg', 'grep')).toMatchObject({ pattern: 'x+y' });
    expect(withClientInputKey({ File_Pattern: '*.ts' }, 'search', 'glob', 'glob')).toMatchObject({ pattern: '*.ts' });
    expect(withClientInputKey({ Glob: '**/*.js' }, 'search', 'find files', 'glob')).toMatchObject({ pattern: '**/*.js' });
    // `query`/`search` become `pattern` only for a non-websearch tool — and do not leak `query`.
    expect(withClientInputKey({ Query: 'async await' }, 'search', 'search_code', 'grep')).toEqual({
      Query: 'async await',
      pattern: 'async await',
    });
    expect(withClientInputKey({ Search: 'term' }, 'search', 'lookup', 'grep')).toMatchObject({ pattern: 'term' });
  });

  it('keeps a websearch query as input.query, never as input.pattern', () => {
    expect(withClientInputKey({ Query: 'opencode v2' }, 'search', 'search_web', 'websearch')).toMatchObject({
      query: 'opencode v2',
    });
    expect(withClientInputKey({ Search_Query: 'opencode v2' }, 'other', 'web search', 'websearch')).toMatchObject({
      query: 'opencode v2',
    });
    expect(withClientInputKey({ Q: 'rust tokio' }, 'other', 'search_web', 'websearch')).toMatchObject({
      query: 'rust tokio',
    });
    expect(withClientInputKey({ Query: 'x' }, 'search', 'websearch', 'websearch')).not.toHaveProperty('pattern');
  });

  it('populates input.url for fetch argument spellings', () => {
    expect(withClientInputKey({ Uri: 'https://opencode.ai' }, 'fetch', 'open page', 'webfetch')).toMatchObject({
      url: 'https://opencode.ai',
    });
    expect(withClientInputKey({ URL: 'https://x.dev' }, 'other', 'webfetch', 'webfetch')).toMatchObject({
      url: 'https://x.dev',
    });
  });

  it('populates input.workdir for shell working-directory spellings', () => {
    // `<Shell>` renders `cd <workdir> && <command>`.
    expect(
      withClientInputKey({ CommandLine: 'git status', Cwd: '/tmp/work' }, 'execute', 'run_command', 'shell'),
    ).toMatchObject({ command: 'git status', workdir: '/tmp/work' });
    expect(
      withClientInputKey({ command: 'ls', WorkingDirectory: '/srv/app' }, 'execute', 'shell', 'shell'),
    ).toMatchObject({ workdir: '/srv/app' });
    expect(withClientInputKey({ command: 'ls', workdir: '/keep' }, 'execute', 'shell', 'shell')).toEqual({
      command: 'ls',
      workdir: '/keep',
    });
    expect(isPartialToolInput({ Cwd: '/tmp/work' })).toBe(true);
    expect(isPartialToolInput({ WorkingDirectory: '/srv/app' })).toBe(true);
  });

  it('does not leak card-specific keys onto unrelated generic or non-matching tools', () => {
    expect(
      withClientInputKey(
        { Query: 'SELECT 1', Cwd: '/app', Uri: 'https://db.internal', Pattern: '*' },
        'other',
        'sql_query',
        'sql_query',
      ),
    ).toEqual({
      Query: 'SELECT 1',
      Cwd: '/app',
      Uri: 'https://db.internal',
      Pattern: '*',
    });
  });

  it('never overwrites or deletes what the agent sent', () => {
    expect(withClientInputKey({ Pattern: 'mine', pattern: 'keep' }, 'search', 'grep', 'grep')).toEqual({
      Pattern: 'mine',
      pattern: 'keep',
    });
    expect(withClientInputKey({ pattern: null, Pattern: 'fallback' }, 'search', 'grep', 'grep')).toEqual({
      pattern: null,
      Pattern: 'fallback',
    });
    expect(withClientInputKey({ Uri: 'https://a.dev', url: 'https://keep.dev' }, 'fetch', 'fetch', 'webfetch')).toEqual({
      Uri: 'https://a.dev',
      url: 'https://keep.dev',
    });
  });
});

describe('a command that is still streaming in', () => {
  // Measured with `dsh --profile <profile>`: the first tool_call for a bash tool carried
  // `rawInput: {arguments: '{"'}` and completed on the next update. Taking the first string
  // put `{"` on screen as the command (the owner's `$ {`), so an unfinished JSON fragment
  // must not become `input.command`.
  it('does not promote an unfinished JSON fragment to input.command', () => {
    expect(withClientInputKey({ arguments: '{"' }, 'execute', 'bash')).toEqual({ arguments: '{"' });
    expect(withClientInputKey({ arguments: '{"command":"ls"}' }, 'execute', 'bash')).toEqual({
      arguments: '{"command":"ls"}',
    });
  });

  it('still promotes a real command', () => {
    expect(withClientInputKey({ command: 'ls -la' }, 'execute', 'bash')).toMatchObject({ command: 'ls -la' });
    expect(withClientInputKey({ cmd: 'echo hi' }, 'execute', 'bash')).toMatchObject({ command: 'echo hi' });
  });
});

describe('a frame that changes the input but not the status', () => {
  // `dsh --profile <profile>` streams a tool's arguments character by character and then
  // sends the completed `rawInput` in a frame with NO `status`. The translator keeps the
  // state it already has for such a frame (see `applyToolCallUpdate`), and `mapToolStatus`
  // itself only ever sees a real value — this pins the part that is pure.
  it('maps every status ACP defines, and treats cancelled as terminal', () => {
    expect(mapToolStatus('pending')).toBe('pending');
    expect(mapToolStatus('in_progress')).toBe('running');
    expect(mapToolStatus('completed')).toBe('completed');
    expect(mapToolStatus('failed')).toBe('error');
    expect(mapToolStatus('cancelled')).toBe('error');
  });
});

describe('the terminal output a client has agreed to read', () => {
  // `CLIENT_CAPABILITIES._meta.terminal_output` announces this dialect (Zed announces the
  // same key) and agents branch on it: only the agreed form carries the
  // finished command text, the other sends deltas nothing here reassembles and leaves a
  // `{formatted_output, exit_code}` record in `rawOutput` — the JSON blob on the card.
  it('prefers the negotiated terminal output over the raw record', () => {
    expect(
      toolOutput({
        sessionUpdate: 'tool_call_update',
        _meta: { terminal_output: { data: 'hello\n', terminal_id: 'c1' } },
        rawOutput: { formatted_output: 'hello\n', exit_code: 0 },
      } as never),
    ).toBe('hello\n');
  });

  it('prefers content over rawOutput, the way Zed stops there once content exists', () => {
    // ACP defines `content` as the blocks shown to the user, and Zed's
    // `update_raw_output_content` returns early when any structured content exists.
    expect(
      toolOutput({
        sessionUpdate: 'tool_call_update',
        content: [{ type: 'content', content: { type: 'text', text: 'the real output' } }],
        rawOutput: { output: 'ignored', isError: false },
      } as never),
    ).toBe('the real output');
  });

  it('falls back to the delta dialect, then to rawOutput', () => {
    expect(
      toolOutput({
        sessionUpdate: 'tool_call_update',
        _meta: { terminal_output_delta: { data: 'from delta', terminal_id: 'c1' } },
        rawOutput: { formatted_output: 'ignored', exit_code: 0 },
      } as never),
    ).toBe('from delta');
    // A record is pretty-printed, as Zed's `raw_output_text` does: the TUI collapses the
    // card to a few rows, and one long line of JSON is unreadable in them.
    expect(
      toolOutput({ sessionUpdate: 'tool_call_update', rawOutput: { exit_code: 1 } } as never),
    ).toBe(JSON.stringify({ exit_code: 1 }, null, 2));
  });
});

describe('a delegated agent must be recognisable as one', () => {
  // opencode's TUI renders its dedicated Subagent row (a "Delegating…" label and a click
  // that opens the child) only for the tool name `task`; ACP's own `kind: "think"` or
  // `other` falls through to the generic card, so a user cannot tell a subagent from a
  // shell command. Measured across all three dsh ACP profiles, the word is the same and is
  // the agent's OWN tool name — `dsh --profile acp` sends no `name` and a `title` of
  // "subagent", one adapter sends `name: "subagent"`, and `opencode acp`
  // sends no `name` with its title falling back to `task`.
  const nameFor = (update: Record<string, unknown>, agentName?: string): string | undefined => {
    const { translator, record, events } = harness();
    if (agentName) translator.setAgentName(agentName);
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'tool_call', toolCallId: 'c-sub', status: 'in_progress', ...update } as never);
    const started = events.find((event) => event.type === 'session.tool.input.started');
    return (started?.data as { name?: string } | undefined)?.name;
  };

  it('maps every spelling the agents actually send to the name the TUI renders a child for', () => {
    expect(nameFor({ name: 'subagent', kind: 'other' })).toBe('task');       // my-profile
    expect(nameFor({ title: 'subagent', kind: 'other' })).toBe('task');      // dsh --profile acp
    expect(nameFor({ title: 'task', kind: 'think' })).toBe('task');          // opencode acp
    // claude-agent-acp names the two tools its renderer treats as subagents.
    expect(nameFor({ name: 'Agent', kind: 'other' })).toBe('task');
    expect(nameFor({ name: 'Task', kind: 'other' })).toBe('task');
    // codex-acp verb-prefixes the activity instead of naming the tool.
    expect(nameFor({ title: 'Start subagent explorer', kind: 'other' }, '@agentclientprotocol/codex-acp')).toBe(
      'task',
    );
    expect(nameFor({ title: 'Interact with subagent explorer', kind: 'other' }, 'Codex')).toBe('task');
  });

  it('reads a subagent out of the TITLE only for codex', () => {
    // Everywhere else `title` is prose, so another adapter that writes "Start subagent …"
    // as a caption must keep its generic card. The gate is the name from `initialize`,
    // which survives npx, a local checkout path and a wrapper script.
    for (const other of ['DeepSeek Harness', 'Gemini CLI', 'Qwen Code', undefined]) {
      // ★ Not `exec_command`: the TUI renders an unknown name through its fallback
      // (`${name} ${JSON.stringify(input)}`), so a shell tool is mapped to `shell` whatever agent
      // sent it. What this loop proves is that the TITLE did not turn it into a subagent (`task`).
      expect(nameFor({ name: 'exec_command', title: 'Start subagent explorer', kind: 'other' }, other)).toBe('shell');
    }
  });

  it('leaves tools that merely mention agents on the generic card', () => {
    // These are ACP tools an agent uses to manage its children, not a child itself.
    expect(nameFor({ name: 'list_agents', kind: 'other' })).toBe('list_agents');
    expect(nameFor({ name: 'send_message', kind: 'other' })).toBe('send_message');
    expect(nameFor({ name: 'job_list', kind: 'other' })).toBe('job_list');
    // Anchored: a longer tool name that contains the word is not a subagent.
    expect(nameFor({ name: 'subagent_manager', kind: 'other' })).toBe('subagent_manager');
    // A codex tool whose TITLE merely mentions a subagent is not one of its activity rows.
    // It is, however, a shell command: the TUI would render the name `exec_command` through its
    // unknown-tool fallback (`${name} ${JSON.stringify(input)}`), so the row is mapped to `shell`.
    // What this assertion still proves is that the TITLE is not consulted for the subagent decision.
    expect(nameFor({ name: 'exec_command', title: 'grep subagent logs', kind: 'read' })).toBe('shell');
  });
});

describe('non-turn session updates do not start a turn', () => {
  it('leaves the session idle and avoids phantom assistant messages when metadata updates arrive without an active turn', () => {
    const { translator, record, events, types } = harness();

    translator.apply(record, { sessionUpdate: 'usage_update', used: 420, size: 100_000 });
    translator.apply(record, { sessionUpdate: 'session_info_update', title: 'Resumed title' });
    translator.apply(record, { sessionUpdate: 'plan', entries: [{ content: 'step', status: 'pending' }] });
    translator.apply(record, { sessionUpdate: 'current_mode_update', currentModeId: 'code' });
    translator.apply(record, { sessionUpdate: 'available_commands_update', availableCommands: [] });
    translator.apply(record, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'echo' } });
    translator.apply(record, { sessionUpdate: 'vendor_custom_event' } as never);

    expect(record.busy).toBe(false);
    expect(record.messages).toHaveLength(0);
    expect(types()).not.toContain('turn.wait');
    expect(types()).not.toContain('session.status');
    expect(types()).not.toContain('message.updated');
    expect(types()).not.toContain('session.execution.started');

    // Usage and title updates still apply cleanly outside a turn.
    expect(types()).toContain('session.usage.updated');
    expect(translator.contextWindowFor(record.session.id)).toBe(100_000);
    expect(record.session.title).toBe('Resumed title');
    expect(types()).toContain('session.renamed');
    expect(types()).toContain('session.updated');
  });

  it('still lazily starts a turn for assistant output updates without an explicit beginTurn', () => {
    for (const update of [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
      { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'bash', status: 'in_progress' },
    ] as const) {
      const { translator, record, types } = harness();
      translator.apply(record, update);
      expect(record.busy).toBe(true);
      expect(record.messages).toHaveLength(1);
      expect(types()).toContain('session.execution.started');
    }
  });

  it('opens a fresh assistant message and ordinal=0 when out-of-turn output arrives after endTurn', () => {
    const { translator, record, events, state } = harness();
    const firstMsgId = translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn 1' } });
    translator.endTurn(record);
    expect(record.busy).toBe(false);

    events.length = 0;
    translator.apply(record, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'timer wakeup' },
    });

    expect(record.busy).toBe(true);
    expect(record.messages).toHaveLength(2);
    const secondMsgId = record.messages[1]!.id;
    expect(secondMsgId).not.toBe(firstMsgId);
    expect(events.map((e) => e.type)).toContain('session.execution.started');
    const stepStarted = events.find((e) => e.type === 'session.step.started');
    expect(stepStarted?.data).toMatchObject({ assistantMessageID: secondMsgId });
    const textDelta = events.find((e) => e.type === 'session.text.delta');
    expect(textDelta?.data).toMatchObject({
      assistantMessageID: secondMsgId,
      ordinal: 0,
      delta: 'timer wakeup',
    });

    translator.endTurn(record);
    expect(record.busy).toBe(false);
    expect(state.partsOf(record, firstMsgId)).toHaveLength(1);
    expect(state.partsOf(record, secondMsgId)).toHaveLength(1);
  });

  it('keeps isolated post-turn reasoning silent on the completed message and updates late aborted tools in place', () => {
    const { translator, record, events, state } = harness();
    const firstMsgId = translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-hang',
      title: 'bash',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'sleep 10' },
    });
    translator.endTurn(record, { interrupted: true });

    events.length = 0;
    translator.apply(record, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'late thought' },
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-hang',
      status: 'failed',
      rawOutput: { error: 'killed' },
    });

    expect(record.busy).toBe(false);
    expect(record.messages).toHaveLength(1);
    expect(events.some((e) => e.type === 'session.execution.started')).toBe(false);
    expect(events.some((e) => e.type.startsWith('session.reasoning.'))).toBe(false);
    expect(events.some((e) => e.type === 'session.tool.failed')).toBe(true);
    const parts = state.partsOf(record, firstMsgId);
    expect(parts.some((p) => p.type === 'reasoning' && p.text === 'late thought')).toBe(true);
  });

  it('closes open pre-tool prose at ordinal=0 when an in_progress blocking tool starts and opens post-tool prose at ordinal=1', () => {
    const { translator, record, events } = harness();
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Before running check.' },
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'blocking-tool-1',
      title: 'bash',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'sleep 1' },
    });

    const preToolEnd = events.find((e) => e.type === 'session.text.ended');
    expect(preToolEnd?.data).toMatchObject({ ordinal: 0, text: 'Before running check.' });

    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'blocking-tool-1',
      status: 'completed',
      rawOutput: { output: 'done' },
    });
    translator.apply(record, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'After check.' },
    });
    translator.endTurn(record);

    const endedTexts = events
      .filter((e) => e.type === 'session.text.ended')
      .map((e) => e.data as { ordinal?: number; text?: string });
    expect(endedTexts).toHaveLength(2);
    expect(endedTexts[0]).toMatchObject({ ordinal: 0, text: 'Before running check.' });
    expect(endedTexts[1]).toMatchObject({ ordinal: 1, text: 'After check.' });
  });

  it('scopes toolParts per session so beginTurn on session B does not clear session A active tools', () => {
    const { translator, record: recordA, state, events } = harness();
    const recordB = state.createSession(LOCATION);

    translator.beginTurn(recordA);
    translator.apply(recordA, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      title: 'bash',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: 'echo A' },
    });

    const createdId = (
      events.find((e) => e.type === 'session.tool.called')?.data as { id?: string } | undefined
    )?.id;
    expect(createdId).toBeTruthy();

    translator.beginTurn(recordB);
    translator.endTurn(recordB);
    translator.beginTurn(recordB);

    events.length = 0;
    translator.apply(recordA, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'completed',
      rawOutput: 'ok-A',
    });

    expect(events.some((e) => e.type === 'session.tool.called')).toBe(false);
    const succeeded = events.find((e) => e.type === 'session.tool.success');
    expect(succeeded?.data).toMatchObject({
      sessionID: recordA.session.id,
      id: createdId,
      content: [{ type: 'text', text: 'ok-A' }],
    });
  });
});

describe('prompt usage accounting', () => {
  const zeroNative = {
    acp: {
      turnTokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  };

  it('puts usage_update context occupancy in session.step.ended.tokens and full PromptResponse.usage in native.acp.turnTokens', () => {
    const { translator, record, events } = harness();
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'usage_update', used: 180_000, size: 1_048_576 });
    translator.recordPromptUsage(record, {
      inputTokens: 120_000,
      outputTokens: 5_601,
      thoughtTokens: 0,
      cachedReadTokens: 1_700_000,
      cachedWriteTokens: 0,
      totalTokens: 1_825_601,
    });
    translator.endTurn(record);

    const step = events.find((e) => e.type === 'session.step.ended');
    const data = step?.data as { assistantMessageID?: string; tokens?: unknown; native?: unknown };
    expect(data?.tokens).toEqual({
      input: 180_000,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect(data?.native).toEqual({
      acp: {
        turnTokens: {
          input: 120_000,
          output: 5_601,
          reasoning: 0,
          cache: { read: 1_700_000, write: 0 },
        },
      },
    });
    const storedMessage = record.messages.find((m) => m.id === (step?.data as { assistantMessageID?: string })?.assistantMessageID);
    expect(storedMessage?.native).toEqual(data?.native);
    // Stored message must not alias the emitted step payload (including nested cache).
    if (storedMessage?.native) {
      storedMessage.native.acp.turnTokens.cache.read = 999;
    }
    expect(data?.native).toEqual({
      acp: {
        turnTokens: {
          input: 120_000,
          output: 5_601,
          reasoning: 0,
          cache: { read: 1_700_000, write: 0 },
        },
      },
    });
  });

  it('omits stored native on errored turns and pure prompt-dialect turns', () => {
    const errH = harness();
    errH.translator.beginTurn(errH.record);
    errH.translator.endTurn(errH.record, { error: 'boom' });
    const errMsg = errH.record.messages.find((m) => m.role === 'assistant');
    expect(errMsg).not.toHaveProperty('native');

    const promptH = harness();
    promptH.translator.beginTurn(promptH.record);
    promptH.translator.recordPromptUsage(promptH.record, {
      inputTokens: 100,
      outputTokens: 20,
      thoughtTokens: 0,
      cachedReadTokens: 50,
      cachedWriteTokens: 0,
    });
    promptH.translator.endTurn(promptH.record);
    const promptMsg = promptH.record.messages.find((m) => m.role === 'assistant');
    expect(promptMsg).not.toHaveProperty('native');
  });

  it('falls back to previous valid lastContextTokens on session.step.ended when a later turn omits usage_update or exceeds size and PromptResponse.usage total exceeds size', () => {
    const { translator, record, events } = harness();

    // Turn 1 establishes context size (1M) and last valid context occupancy (150k).
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'usage_update', used: 150_000, size: 1_000_000 });
    translator.recordPromptUsage(record, {
      inputTokens: 100_000,
      outputTokens: 2_000,
      thoughtTokens: 500,
      cachedReadTokens: 1_200_000,
      cachedWriteTokens: 0,
    });
    translator.endTurn(record);

    // Turn 2 sends an implausible usage_update (used > size, rejected by applyUsage),
    // then PromptResponse.usage totals > 1M.
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'usage_update', used: 1_500_000, size: 1_000_000 });
    translator.recordPromptUsage(record, {
      inputTokens: 90_000,
      outputTokens: 3_000,
      thoughtTokens: 1_000,
      cachedReadTokens: 1_400_000,
      cachedWriteTokens: 0,
    });
    translator.endTurn(record);

    // Turn 3 omits usage_update entirely while PromptResponse.usage still totals > 1M.
    translator.beginTurn(record);
    translator.recordPromptUsage(record, {
      inputTokens: 80_000,
      outputTokens: 1_500,
      thoughtTokens: 400,
      cachedReadTokens: 1_100_000,
      cachedWriteTokens: 0,
    });
    translator.endTurn(record);

    const steps = events.filter((e) => e.type === 'session.step.ended');
    expect(steps).toHaveLength(3);
    const step2Data = steps[1]?.data as { tokens?: unknown; native?: unknown };
    expect(step2Data?.tokens).toEqual({
      input: 150_000,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect(step2Data?.native).toEqual({
      acp: {
        turnTokens: {
          input: 90_000,
          output: 3_000,
          reasoning: 1_000,
          cache: { read: 1_400_000, write: 0 },
        },
      },
    });
    const step3Data = steps[2]?.data as { tokens?: unknown; native?: unknown };
    expect(step3Data?.tokens).toEqual({
      input: 150_000,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect(step3Data?.native).toEqual({
      acp: {
        turnTokens: {
          input: 80_000,
          output: 1_500,
          reasoning: 400,
          cache: { read: 1_100_000, write: 0 },
        },
      },
    });
  });

  it('omits stored cost and tokens on errored turns and persists cost on normal turns', () => {
    const errH = harness();
    errH.translator.beginTurn(errH.record);
    errH.translator.endTurn(errH.record, { error: 'boom' });
    const errMsg = errH.record.messages.find((m) => m.role === 'assistant');
    expect(errMsg).not.toHaveProperty('cost');
    expect(errMsg).not.toHaveProperty('tokens');

    const okH = harness();
    okH.translator.beginTurn(okH.record);
    okH.translator.apply(okH.record, {
      sessionUpdate: 'usage_update',
      used: 4_000,
      size: 200_000,
      cost: { amount: 0.15, currency: 'USD' },
    });
    okH.translator.recordPromptUsage(okH.record, {
      inputTokens: 100,
      outputTokens: 20,
      thoughtTokens: 0,
      cachedReadTokens: 50,
      cachedWriteTokens: 0,
    });
    okH.translator.endTurn(okH.record);
    const okMsg = okH.record.messages.find((m) => m.role === 'assistant');
    expect(okMsg?.cost).toBe(0.15);
    expect(okMsg?.tokens).toEqual({
      input: 4_000,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect(okMsg?.native).toEqual({
      acp: {
        turnTokens: {
          input: 100,
          output: 20,
          reasoning: 0,
          cache: { read: 50, write: 0 },
        },
      },
    });

    // Context-dialect stepEnded payloads must also be cloned so mutating Turn 1's event
    // cannot leak into Turn 2's persisted Message.tokens.
    const ctxH = harness();
    ctxH.translator.beginTurn(ctxH.record);
    ctxH.translator.apply(ctxH.record, { sessionUpdate: 'usage_update', used: 500, size: 100_000 });
    ctxH.translator.endTurn(ctxH.record);
    const step1 = ctxH.events.find((e) => e.type === 'session.step.ended');
    const step1Tokens = (step1?.data as { tokens?: { input: number; cache: { read: number } } })?.tokens;
    if (step1Tokens) {
      step1Tokens.input = 999_999;
      step1Tokens.cache.read = 888;
    }
    ctxH.translator.beginTurn(ctxH.record);
    ctxH.translator.endTurn(ctxH.record);
    const ctxMsgs = ctxH.record.messages.filter((m) => m.role === 'assistant');
    expect(ctxMsgs[1]?.tokens).toEqual({
      input: 500,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
  });

  it('replaces the provisional Turn 1 usage_update snapshot when PromptResponse.usage arrives instead of double-counting input', () => {
    const { translator, record, events } = harness();

    // Turn 1: mid-turn usage_update arrives before usageDialect is known, then PromptResponse.usage.
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'usage_update', used: 69_708, size: 1_048_576 });
    translator.recordPromptUsage(record, {
      inputTokens: 73_186,
      outputTokens: 4_207,
      thoughtTokens: 0,
      cachedReadTokens: 289_649,
      cachedWriteTokens: 0,
      totalTokens: 367_042,
    });
    translator.endTurn(record);

    const turn1Usage = events.filter((e) => e.type === 'session.usage.updated').at(-1);
    const expectedTurn1 = {
      input: 73_186,
      output: 4_207,
      reasoning: 0,
      cache: { read: 289_649, write: 0 },
    };
    expect((turn1Usage?.data as { tokens?: unknown })?.tokens).toEqual(expectedTurn1);
    expect(record.session.tokens).toEqual(expectedTurn1);

    // Turn 2: subsequent PromptResponse.usage accumulates cleanly on top of Turn 1.
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'usage_update', used: 88_800, size: 1_048_576 });
    translator.recordPromptUsage(record, {
      inputTokens: 21_871,
      outputTokens: 8_629,
      thoughtTokens: 0,
      cachedReadTokens: 455_494,
      cachedWriteTokens: 0,
      totalTokens: 485_994,
    });
    translator.endTurn(record);

    const turn2Usage = events.filter((e) => e.type === 'session.usage.updated').at(-1);
    const expectedTurn2 = {
      input: 95_057,
      output: 12_836,
      reasoning: 0,
      cache: { read: 745_143, write: 0 },
    };
    expect((turn2Usage?.data as { tokens?: unknown })?.tokens).toEqual(expectedTurn2);
    expect(record.session.tokens).toEqual(expectedTurn2);
  });

  it('clears a provisional Turn 1 usage_update snapshot even when Turn 1 PromptResponse.usage is all zeros', () => {
    const { translator, record, events } = harness();

    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'usage_update',
      used: 50_000,
      size: 1_048_576,
      cost: { amount: 0.42, currency: 'USD' },
    });
    translator.recordPromptUsage(record, {
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
    });
    translator.endTurn(record);

    const turn1Usage = events.filter((e) => e.type === 'session.usage.updated').at(-1);
    const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
    expect(record.session.tokens).toEqual(zero);
    expect((turn1Usage?.data as { tokens?: unknown; cost?: unknown })).toMatchObject({
      tokens: zero,
      cost: 0.42,
    });

    translator.beginTurn(record);
    translator.recordPromptUsage(record, {
      inputTokens: 1_200,
      outputTokens: 300,
      thoughtTokens: 0,
      cachedReadTokens: 4_000,
      cachedWriteTokens: 0,
    });
    translator.endTurn(record);

    const turn2Usage = events.filter((e) => e.type === 'session.usage.updated').at(-1);
    const expectedTurn2 = {
      input: 1_200,
      output: 300,
      reasoning: 0,
      cache: { read: 4_000, write: 0 },
    };
    expect((turn2Usage?.data as { tokens?: unknown })?.tokens).toEqual(expectedTurn2);
    expect(record.session.tokens).toEqual(expectedTurn2);
  });

  it('does not emit session.usage.updated when all-zero Turn 1 PromptResponse.usage arrives with no prior provisional tokens', () => {
    const { translator, record, events } = harness();

    translator.beginTurn(record);
    translator.recordPromptUsage(record, {
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
    });
    translator.endTurn(record);

    expect(events.filter((e) => e.type === 'session.usage.updated')).toHaveLength(0);
    expect(record.session.tokens).toEqual({
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
  });

  it('accumulates session.tokens across turns on session.usage.updated without letting mid-turn usage_update wipe cache reads', () => {
    const { translator, record, events } = harness();

    // Turn 1: 4M cached read
    translator.beginTurn(record);
    translator.recordPromptUsage(record, {
      inputTokens: 100_000,
      outputTokens: 500,
      thoughtTokens: 10,
      cachedReadTokens: 4_000_000,
      cachedWriteTokens: 1_000,
    });
    translator.endTurn(record);

    // Turn 2: mid-turn usage_update arrives first, then a smaller 1.7M cached read
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'usage_update',
      used: 180_000,
      size: 1_048_576,
      cost: { amount: 0.25, currency: 'USD' },
    });
    const midTurnUsage = events.filter((e) => e.type === 'session.usage.updated').at(-1);
    expect((midTurnUsage?.data as { tokens?: unknown; cost?: number })).toEqual({
      sessionID: record.session.id,
      cost: 0.25,
      tokens: {
        input: 100_000,
        output: 500,
        reasoning: 10,
        cache: { read: 4_000_000, write: 1_000 },
      },
    });

    translator.recordPromptUsage(record, {
      inputTokens: 50_000,
      outputTokens: 200,
      thoughtTokens: 5,
      cachedReadTokens: 1_700_000,
      cachedWriteTokens: 500,
    });
    translator.endTurn(record);

    // Per-turn step.ended keeps pure PromptResponse.usage on turn 1 (no usage_update),
    // and splits context occupancy (180k) vs billing native.acp.turnTokens (1.7M) on turn 2.
    const steps = events.filter((e) => e.type === 'session.step.ended');
    expect(steps).toHaveLength(2);
    const step0 = steps[0]?.data as { tokens?: { cache?: { read?: number } }; native?: unknown };
    const step1 = steps[1]?.data as {
      tokens?: unknown;
      native?: { acp?: { turnTokens?: { cache?: { read?: number } } } };
    };
    expect(step0?.tokens?.cache?.read).toBe(4_000_000);
    expect(step0?.native).toBeUndefined();
    expect(step1?.tokens).toEqual({
      input: 180_000,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect(step1?.native?.acp?.turnTokens?.cache?.read).toBe(1_700_000);

    // Cumulative session totals on session.usage.updated and record.session.tokens sum both turns (5.7M).
    const finalUsage = events.filter((e) => e.type === 'session.usage.updated').at(-1);
    const expectedCumulative = {
      input: 150_000,
      output: 700,
      reasoning: 15,
      cache: { read: 5_700_000, write: 1_500 },
    };
    expect((finalUsage?.data as { tokens?: unknown; cost?: number })).toEqual({
      sessionID: record.session.id,
      cost: 0.25,
      tokens: expectedCumulative,
    });
    expect(record.session.tokens).toEqual(expectedCumulative);
    expect(record.session.cost).toBe(0.25);
  });

  it('emits zeroed billing tokens on session.step.ended when a PromptResponse.usage session settles without usage after a mid-turn usage_update, then resumes accumulating on the next turn', () => {
    const { translator, record, events } = harness();

    // Turn 1: normal PromptResponse.usage (sanitized counts matching real ACP multi-step turn)
    translator.beginTurn(record);
    translator.recordPromptUsage(record, {
      inputTokens: 8_855,
      outputTokens: 3_097,
      thoughtTokens: 2_149,
      cachedReadTokens: 583_172,
      cachedWriteTokens: 0,
    });
    translator.endTurn(record);

    // Turn 2: mid-turn usage_update reports context occupancy (337_161 / 1_048_576),
    // then turn is cancelled without PromptResponse.usage.
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'usage_update',
      used: 337_161,
      size: 1_048_576,
      cost: { amount: 0, currency: 'USD' },
    });
    translator.endTurn(record, { interrupted: true });

    // Turn 3: subsequent normal turn settles with PromptResponse.usage.
    translator.beginTurn(record);
    translator.recordPromptUsage(record, {
      inputTokens: 7_322,
      outputTokens: 699,
      thoughtTokens: 158,
      cachedReadTokens: 1_007_730,
      cachedWriteTokens: 0,
    });
    translator.endTurn(record);

    const steps = events.filter((e) => e.type === 'session.step.ended');
    expect(steps).toHaveLength(3);
    expect((steps[0]?.data as { tokens?: unknown })?.tokens).toEqual({
      input: 8_855,
      output: 3_097,
      reasoning: 2_149,
      cache: { read: 583_172, write: 0 },
    });
    expect((steps[1]?.data as { tokens?: unknown; native?: unknown })?.tokens).toEqual({
      input: 337_161,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect((steps[1]?.data as { native?: unknown })?.native).toEqual(zeroNative);
    expect((steps[2]?.data as { tokens?: unknown; native?: unknown })?.tokens).toEqual({
      input: 7_322,
      output: 699,
      reasoning: 158,
      cache: { read: 1_007_730, write: 0 },
    });
    expect((steps[2]?.data as { native?: unknown })?.native).toBeUndefined();

    const finalUsage = events.filter((e) => e.type === 'session.usage.updated').at(-1);
    const expectedCumulative = {
      input: 16_177,
      output: 3_796,
      reasoning: 2_307,
      cache: { read: 1_590_902, write: 0 },
    };
    expect((finalUsage?.data as { tokens?: unknown })?.tokens).toEqual(expectedCumulative);
    expect(record.session.tokens).toEqual(expectedCumulative);
  });

  it('emits zeroed billing tokens when a PromptResponse.usage session settles normally without usage after a mid-turn usage_update', () => {
    const { translator, record, events } = harness();

    // Turn 1 sets hasPromptUsage
    translator.beginTurn(record);
    translator.recordPromptUsage(record, {
      inputTokens: 2_399,
      outputTokens: 2_379,
      thoughtTokens: 1_716,
      cachedReadTokens: 287_201,
      cachedWriteTokens: 0,
    });
    translator.endTurn(record);

    // Turn 2 gets a mid-turn usage_update, then PromptResponse omits/zeroes usage.
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'usage_update',
      used: 337_161,
      size: 1_048_576,
    });
    translator.recordPromptUsage(record, undefined);
    translator.endTurn(record);

    const steps = events.filter((e) => e.type === 'session.step.ended');
    expect(steps).toHaveLength(2);
    expect((steps[1]?.data as { tokens?: unknown; native?: unknown })?.tokens).toEqual({
      input: 337_161,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect((steps[1]?.data as { native?: unknown })?.native).toEqual(zeroNative);
  });

  it('keeps context meter on Turn 1 when interrupted after a mid-turn usage_update while zeroing native.acp.turnTokens', () => {
    const { translator, record, events } = harness();

    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'usage_update',
      used: 337_161,
      size: 1_048_576,
    });
    translator.endTurn(record, { interrupted: true });

    const step = events.find((e) => e.type === 'session.step.ended');
    expect((step?.data as { tokens?: unknown })?.tokens).toEqual({
      input: 337_161,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect((step?.data as { native?: unknown })?.native).toEqual(zeroNative);
  });

  it('keeps usage_update context fallback on session.step.ended for pure usage_update agents on normal and subsequent interrupted turns', () => {
    const { translator, record, events } = harness();

    // Turn 1 completes normally without PromptResponse.usage -> learns 'context' dialect.
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'usage_update',
      used: 17_801,
      size: 1_000_000,
      cost: { amount: 0.05, currency: 'USD' },
    });
    translator.endTurn(record);

    // Turn 2 receives an updated context snapshot and is interrupted -> preserves context meter.
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'usage_update',
      used: 17_802,
      size: 1_000_000,
      cost: { amount: 0.05, currency: 'USD' },
    });
    translator.endTurn(record, { interrupted: true });

    // Turn 3 is interrupted before any new usage_update -> still retains lastContextTokens.
    translator.beginTurn(record);
    translator.endTurn(record, { interrupted: true });

    const steps = events.filter((e) => e.type === 'session.step.ended');
    expect(steps).toHaveLength(3);
    expect((steps[0]?.data as { tokens?: unknown; cost?: number })?.tokens).toEqual({
      input: 17_801,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect((steps[0]?.data as { cost?: number })?.cost).toBe(0.05);
    expect((steps[0]?.data as { native?: unknown })?.native).toBeUndefined();
    expect((steps[1]?.data as { tokens?: unknown })?.tokens).toEqual({
      input: 17_802,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect((steps[1]?.data as { native?: unknown })?.native).toBeUndefined();
    expect((steps[2]?.data as { tokens?: unknown })?.tokens).toEqual({
      input: 17_802,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect((steps[2]?.data as { native?: unknown })?.native).toBeUndefined();
  });

  it('does not lock context dialect on an errored Turn 1 and upgrades to prompt dialect once PromptResponse.usage arrives', () => {
    const { translator, record, events } = harness();

    // Turn 1 errors after a mid-turn usage_update -> emits step.failed, dialect stays unknown.
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'usage_update',
      used: 120_000,
      size: 1_048_576,
    });
    translator.endTurn(record, { error: 'backend timeout' });

    // Turn 2 is interrupted after another mid-turn usage_update -> still unknown, so zeroed.
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'usage_update',
      used: 125_000,
      size: 1_048_576,
    });
    translator.endTurn(record, { interrupted: true });

    // Turn 3 delivers PromptResponse.usage -> upgrades to 'prompt' dialect; Turn 4 cancel zeroes.
    translator.beginTurn(record);
    translator.recordPromptUsage(record, {
      inputTokens: 1_000,
      outputTokens: 50,
      thoughtTokens: 5,
      cachedReadTokens: 200,
      cachedWriteTokens: 0,
    });
    translator.endTurn(record);

    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'usage_update',
      used: 130_000,
      size: 1_048_576,
    });
    translator.endTurn(record, { interrupted: true });

    const steps = events.filter((e) => e.type === 'session.step.ended');
    expect(steps).toHaveLength(3);
    expect((steps[0]?.data as { tokens?: unknown; native?: unknown })?.tokens).toEqual({
      input: 125_000,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect((steps[0]?.data as { native?: unknown })?.native).toEqual(zeroNative);
    expect((steps[1]?.data as { tokens?: unknown; native?: unknown })?.tokens).toEqual({
      input: 1_000,
      output: 50,
      reasoning: 5,
      cache: { read: 200, write: 0 },
    });
    expect((steps[1]?.data as { native?: unknown })?.native).toBeUndefined();
    expect((steps[2]?.data as { tokens?: unknown; native?: unknown })?.tokens).toEqual({
      input: 130_000,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect((steps[2]?.data as { native?: unknown })?.native).toEqual(zeroNative);
  });

  it('marks prompt dialect when PromptResponse.usage has all-zero numeric fields, and avoids learning context from a stale snapshot', () => {
    // Case 1: all-zero PromptResponse.usage on Turn 1 after a mid-turn usage_update
    // must mark the session as 'prompt' so a later cancel emits zeroed tokens.
    const first = harness();
    first.translator.beginTurn(first.record);
    first.translator.apply(first.record, {
      sessionUpdate: 'usage_update',
      used: 50_000,
      size: 1_048_576,
    });
    first.translator.recordPromptUsage(first.record, {
      inputTokens: 0,
      outputTokens: 0,
      thoughtTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
    });
    first.translator.endTurn(first.record);

    first.translator.beginTurn(first.record);
    first.translator.apply(first.record, {
      sessionUpdate: 'usage_update',
      used: 60_000,
      size: 1_048_576,
    });
    first.translator.endTurn(first.record, { interrupted: true });

    const firstSteps = first.events.filter((e) => e.type === 'session.step.ended');
    expect(firstSteps).toHaveLength(2);
    expect((firstSteps[0]?.data as { tokens?: unknown; native?: unknown })?.tokens).toEqual({
      input: 50_000,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect((firstSteps[0]?.data as { native?: unknown })?.native).toEqual(zeroNative);
    expect((firstSteps[1]?.data as { tokens?: unknown; native?: unknown })?.tokens).toEqual({
      input: 60_000,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect((firstSteps[1]?.data as { native?: unknown })?.native).toEqual(zeroNative);

    // Case 2: Turn 1 interrupted after usage_update leaves lastContextTokens populated;
    // Turn 2 settling cleanly with NO usage_update in Turn 2 must NOT learn 'context'
    // or replay Turn 1's stale snapshot as billing tokens (native.acp.turnTokens stays zero).
    const second = harness();
    second.translator.beginTurn(second.record);
    second.translator.apply(second.record, {
      sessionUpdate: 'usage_update',
      used: 90_000,
      size: 1_048_576,
    });
    second.translator.endTurn(second.record, { interrupted: true });

    second.translator.beginTurn(second.record);
    second.translator.endTurn(second.record);

    second.translator.beginTurn(second.record);
    second.translator.apply(second.record, {
      sessionUpdate: 'usage_update',
      used: 95_000,
      size: 1_048_576,
    });
    second.translator.endTurn(second.record, { interrupted: true });

    const secondSteps = second.events.filter((e) => e.type === 'session.step.ended');
    expect(secondSteps).toHaveLength(3);
    const expectedContext = [90_000, 90_000, 95_000];
    for (const [idx, step] of secondSteps.entries()) {
      expect((step.data as { tokens?: unknown })?.tokens).toEqual({
        input: expectedContext[idx],
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      });
      expect((step.data as { native?: unknown })?.native).toEqual(zeroNative);
    }
  });

  it('normalizes inclusive outputTokens to disjoint output when totalTokens proves thoughtTokens is already included', () => {
    // Case 1: inclusive outputTokens (e.g. Gemini/Antigravity ACP: totalTokens = input + cache + output)
    const inclusive = harness();
    inclusive.translator.beginTurn(inclusive.record);
    inclusive.translator.recordPromptUsage(inclusive.record, {
      inputTokens: 14_038,
      outputTokens: 548,
      thoughtTokens: 546,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      totalTokens: 14_586,
    });
    inclusive.translator.endTurn(inclusive.record);

    inclusive.translator.beginTurn(inclusive.record);
    inclusive.translator.recordPromptUsage(inclusive.record, {
      inputTokens: 3_522,
      outputTokens: 2_201,
      thoughtTokens: 1_390,
      cachedReadTokens: 64_883,
      cachedWriteTokens: 0,
      totalTokens: 70_606,
    });
    inclusive.translator.endTurn(inclusive.record);

    const incSteps = inclusive.events.filter((e) => e.type === 'session.step.ended');
    expect((incSteps[0]?.data as { tokens?: unknown })?.tokens).toEqual({
      input: 14_038,
      output: 2,
      reasoning: 546,
      cache: { read: 0, write: 0 },
    });
    expect((incSteps[1]?.data as { tokens?: unknown })?.tokens).toEqual({
      input: 3_522,
      output: 811,
      reasoning: 1_390,
      cache: { read: 64_883, write: 0 },
    });
    expect(inclusive.record.session.tokens).toEqual({
      input: 17_560,
      output: 813,
      reasoning: 1_936,
      cache: { read: 64_883, write: 0 },
    });

    // Case 2: disjoint outputTokens (e.g. OpenCode ACP: totalTokens = input + cache + output + thought)
    const disjoint = harness();
    disjoint.translator.beginTurn(disjoint.record);
    disjoint.translator.recordPromptUsage(disjoint.record, {
      inputTokens: 26_908,
      outputTokens: 3,
      thoughtTokens: 10,
      totalTokens: 26_921,
    });
    disjoint.translator.endTurn(disjoint.record);

    const disSteps = disjoint.events.filter((e) => e.type === 'session.step.ended');
    expect((disSteps[0]?.data as { tokens?: unknown })?.tokens).toEqual({
      input: 26_908,
      output: 3,
      reasoning: 10,
      cache: { read: 0, write: 0 },
    });

    // Case 3: totalTokens omitted -> preserve raw outputTokens unchanged
    const omitted = harness();
    omitted.translator.beginTurn(omitted.record);
    omitted.translator.recordPromptUsage(omitted.record, {
      inputTokens: 1_000,
      outputTokens: 500,
      thoughtTokens: 200,
    });
    omitted.translator.endTurn(omitted.record);

    const omSteps = omitted.events.filter((e) => e.type === 'session.step.ended');
    expect((omSteps[0]?.data as { tokens?: unknown })?.tokens).toEqual({
      input: 1_000,
      output: 500,
      reasoning: 200,
      cache: { read: 0, write: 0 },
    });

    // Case 4: outputTokens < thoughtTokens even when totalTokens matches -> guard prevents negative output
    const guard = harness();
    guard.translator.beginTurn(guard.record);
    guard.translator.recordPromptUsage(guard.record, {
      inputTokens: 10,
      outputTokens: 5,
      thoughtTokens: 8,
      totalTokens: 15,
    });
    guard.translator.endTurn(guard.record);

    const guardSteps = guard.events.filter((e) => e.type === 'session.step.ended');
    expect((guardSteps[0]?.data as { tokens?: unknown })?.tokens).toEqual({
      input: 10,
      output: 5,
      reasoning: 8,
      cache: { read: 0, write: 0 },
    });
  });

  it('ignores omitted or invalid used/size on cost-only or malformed usage_update without blanking context or triggering native override', () => {
    const { translator, record, events } = harness();

    // Turn 1 sets a valid context snapshot (150k / 1M).
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'usage_update', used: 150_000, size: 1_000_000 });
    translator.recordPromptUsage(record, {
      inputTokens: 50_000,
      outputTokens: 1_000,
      thoughtTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
    });
    translator.endTurn(record);

    // Turn 2 receives malformed values (NaN / -1 / Infinity) and a cost-only usage_update (no `used`).
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'usage_update', used: Number.NaN, size: Number.POSITIVE_INFINITY });
    translator.apply(record, { sessionUpdate: 'usage_update', used: -5, size: 1_000_000 });
    translator.apply(record, {
      sessionUpdate: 'usage_update',
      cost: { amount: 0.12, currency: 'USD' },
    } as unknown as Parameters<typeof translator.apply>[1]);
    translator.recordPromptUsage(record, {
      inputTokens: 10_000,
      outputTokens: 500,
      thoughtTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
    });
    translator.endTurn(record);

    // Turn 3 cancels after Turn 2's cost-only usage_update: lastContextTokens remains 150k (not zeroed).
    translator.beginTurn(record);
    translator.endTurn(record, { interrupted: true });

    const steps = events.filter((e) => e.type === 'session.step.ended');
    expect(steps).toHaveLength(3);
    const turn2 = steps[1]?.data as { cost?: number; tokens?: unknown; native?: unknown };
    expect(turn2?.cost).toBe(0.12);
    expect(turn2?.tokens).toEqual({
      input: 10_000,
      output: 500,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect(turn2?.native).toBeUndefined();
    expect((steps[2]?.data as { tokens?: unknown })?.tokens).toEqual({
      input: 150_000,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    expect((steps[2]?.data as { native?: unknown })?.native).toEqual(zeroNative);
    expect(translator.contextWindowFor(record.session.id)).toBe(1_000_000);
  });
});

describe('BridgeState normalization and metadata.files synthesis', () => {
  it('stores normalized input in BridgeState for refetch parity and truncates large captions', () => {
    const { translator, record, state, events } = harness();
    const bigBody = 'x'.repeat(2000);
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-write',
      name: 'write_file',
      title: 'File foo.py',
      kind: 'edit',
      status: 'completed',
      rawInput: { Path: '/tmp/foo.py', Content: bigBody, Overwrite: true },
      rawOutput: {},
    });

    const msgId = record.messages[record.messages.length - 1]!.id;
    const part = state.partsOf(record, msgId).find((p) => p.type === 'tool');
    expect(part?.type).toBe('tool');
    if (part?.type === 'tool') {
      expect(part.tool).toBe('write');
      expect(part.state.input).toMatchObject({
        Path: '/tmp/foo.py',
        Content: bigBody,
        path: '/tmp/foo.py',
        content: bigBody,
      });
    }

    const inputEnded = events.find((e) => e.type === 'session.tool.input.ended');
    const summaryText = (inputEnded?.data as { text?: string })?.text ?? '';
    expect(summaryText.length).toBeLessThan(600);
    expect(summaryText).not.toContain('x'.repeat(250));
  });

  it('synthesizes metadata.files from rawInput edit pairs and preserves them across frames', () => {
    const { translator, record, state, events } = harness();
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-edit',
      name: 'edit_file',
      title: 'File src/a.ts',
      kind: 'edit',
      status: 'in_progress',
      rawInput: { Path: `${record.session.directory}/src/a.ts`, Target: 'const x = 1;', Replacement: 'const x = 2;' },
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c-edit',
      status: 'completed',
      rawOutput: {},
    });

    const msgId = record.messages[record.messages.length - 1]!.id;
    const part = state.partsOf(record, msgId).find((p) => p.type === 'tool');
    expect(part?.type).toBe('tool');
    if (part?.type === 'tool') {
      expect(part.tool).toBe('edit');
      const files = (part.state.metadata as { files?: Array<Record<string, unknown>> })?.files;
      expect(files).toHaveLength(1);
      expect(files![0]).toMatchObject({
        type: 'update',
        relativePath: 'src/a.ts',
        filePath: `${record.session.directory}/src/a.ts`,
        additions: 1,
        deletions: 1,
      });
      expect(files![0]!['patch']).toContain('-const x = 1;');
      expect(files![0]!['patch']).toContain('+const x = 2;');
    }

    const success = events.find((e) => e.type === 'session.tool.success');
    const successFiles = ((success?.data as { metadata?: { files?: unknown[] } })?.metadata?.files) ?? [];
    expect(successFiles).toHaveLength(1);
  });

  it('synthesizes metadata.files from ACP diff blocks and retains them if final frame omits content', () => {
    const { translator, record, state, events } = harness();
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-diff',
      title: 'edit',
      kind: 'edit',
      status: 'in_progress',
      rawInput: { path: `${record.session.directory}/src/b.ts` },
      content: [
        {
          type: 'diff',
          path: `${record.session.directory}/src/b.ts`,
          oldText: 'old line\n',
          newText: 'new line\n',
        },
      ],
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c-diff',
      status: 'completed',
      rawOutput: {},
    });

    const msgId = record.messages[record.messages.length - 1]!.id;
    const part = state.partsOf(record, msgId).find((p) => p.type === 'tool');
    expect(part?.type).toBe('tool');
    if (part?.type === 'tool') {
      const files = (part.state.metadata as { files?: Array<Record<string, unknown>> })?.files;
      expect(files).toHaveLength(1);
      expect(files![0]).toMatchObject({
        type: 'update',
        relativePath: 'src/b.ts',
        additions: 1,
        deletions: 1,
      });
    }

    const success = events.find((e) => e.type === 'session.tool.success');
    expect((success?.data as { metadata?: { files?: unknown[] } })?.metadata?.files).toHaveLength(1);
  });

  it('preserves rawOutput.metadata.files untouched when provided by the agent', () => {
    const { translator, record, state } = harness();
    const agentFiles = [
      { type: 'update', relativePath: 'keep.ts', filePath: '/keep.ts', patch: 'AGENT_PATCH', additions: 3, deletions: 1 },
    ];
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-keep',
      title: 'edit',
      kind: 'edit',
      status: 'completed',
      rawInput: { path: '/keep.ts', old_string: 'a', new_string: 'b' },
      rawOutput: { metadata: { files: agentFiles } },
    });

    const msgId = record.messages[record.messages.length - 1]!.id;
    const part = state.partsOf(record, msgId).find((p) => p.type === 'tool');
    expect(part?.type).toBe('tool');
    if (part?.type === 'tool') {
      expect(part.state.metadata).toEqual({ files: agentFiles });
    }
  });

  it('never lets retained rawInput overwrite higher-priority diff or agent metadata on later frames', () => {
    const { translator, record, state, events } = harness();
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-prio',
      title: 'edit',
      kind: 'edit',
      status: 'in_progress',
      rawInput: { Path: `${record.session.directory}/src/p.ts`, Target: 'snippetOld', Replacement: 'snippetNew' },
      content: [
        {
          type: 'diff',
          path: `${record.session.directory}/src/p.ts`,
          oldText: 'fullOld1\nfullOld2\n',
          newText: 'fullNew1\nfullNew2\n',
        },
      ],
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c-prio',
      status: 'completed',
      rawOutput: {},
    });

    const msgId = record.messages[record.messages.length - 1]!.id;
    const part = state.partsOf(record, msgId).find((p) => p.type === 'tool');
    expect(part?.type).toBe('tool');
    if (part?.type === 'tool') {
      const files = (part.state.metadata as { files?: Array<{ patch: string }> })?.files;
      expect(files?.[0]?.patch).toContain('fullNew1');
      expect(files?.[0]?.patch).not.toContain('snippetNew');
    }
    const success = events.find((e) => e.type === 'session.tool.success');
    const successPatch = (success?.data as { metadata?: { files?: Array<{ patch: string }> } })?.metadata?.files?.[0]?.patch;
    expect(successPatch).toContain('fullNew1');
  });

  it('does not lock a partial pending placeholder name before real PascalCase input arrives', () => {
    const { translator, record, state } = harness();
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-deferred-write',
      title: 'File deferred.py',
      kind: 'edit',
      status: 'pending',
      rawInput: {},
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c-deferred-write',
      status: 'completed',
      rawInput: { Path: '/repo/deferred.py', Content: 'print(1)\n' },
      rawOutput: {},
    });

    const msgId = record.messages[record.messages.length - 1]!.id;
    const part = state.partsOf(record, msgId).find((p) => p.type === 'tool');
    expect(part?.type).toBe('tool');
    if (part?.type === 'tool') {
      expect(part.tool).toBe('write');
      expect(part.state.input).toMatchObject({ path: '/repo/deferred.py', content: 'print(1)\n' });
    }
  });

  it('infers todowrite and normalizes todos for a live checklist tool_call', () => {
    const { translator, record, state, events } = harness();
    translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c-checklist',
      title: 'custom_checklist',
      kind: 'other',
      status: 'in_progress',
      rawInput: {
        steps: [
          { title: 'Inspect', status: 'done' },
          { title: 'Patch', status: 'running' },
        ],
      },
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c-checklist',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'Updated' } }],
    });

    const started = events.find((e) => e.type === 'session.tool.input.started');
    expect(started?.data).toMatchObject({ name: 'todowrite' });

    const msgId = record.messages[record.messages.length - 1]!.id;
    const part = state.partsOf(record, msgId).find((p) => p.type === 'tool');
    expect(part).toMatchObject({
      type: 'tool',
      tool: 'todowrite',
      state: {
        status: 'completed',
        input: {
          steps: [
            { title: 'Inspect', status: 'done' },
            { title: 'Patch', status: 'running' },
          ],
          todos: [
            { content: 'Inspect', status: 'completed' },
            { content: 'Patch', status: 'in_progress' },
          ],
        },
      },
    });
  });

  it('assigns zero-based per-message ordinal to text and reasoning lifecycle events', () => {
    const { translator, record, events } = harness();
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 't0' } });
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'p0a' } });
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'p0b' } });
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'c1',
      title: 'read',
      kind: 'read',
      status: 'completed',
      rawInput: { path: 'a.ts' },
    });
    translator.apply(record, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 't1' } });
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'p1' } });
    translator.endTurn(record);

    const textEvents = events
      .filter((e) => e.type.startsWith('session.text.'))
      .map((e) => ({ type: e.type, ordinal: (e.data as { ordinal?: number }).ordinal }));
    expect(textEvents).toEqual([
      { type: 'session.text.started', ordinal: 0 },
      { type: 'session.text.delta', ordinal: 0 },
      { type: 'session.text.delta', ordinal: 0 },
      { type: 'session.text.ended', ordinal: 0 },
      { type: 'session.text.started', ordinal: 1 },
      { type: 'session.text.delta', ordinal: 1 },
      { type: 'session.text.ended', ordinal: 1 },
    ]);

    const reasoningEvents = events
      .filter((e) => e.type.startsWith('session.reasoning.'))
      .map((e) => ({ type: e.type, ordinal: (e.data as { ordinal?: number }).ordinal }));
    expect(reasoningEvents).toEqual([
      { type: 'session.reasoning.started', ordinal: 0 },
      { type: 'session.reasoning.delta', ordinal: 0 },
      { type: 'session.reasoning.ended', ordinal: 0 },
      { type: 'session.reasoning.started', ordinal: 1 },
      { type: 'session.reasoning.delta', ordinal: 1 },
      { type: 'session.reasoning.ended', ordinal: 1 },
    ]);

    events.length = 0;
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'next turn' } });
    translator.endTurn(record);
    expect(
      events
        .filter((e) => e.type.startsWith('session.text.'))
        .map((e) => (e.data as { ordinal?: number }).ordinal),
    ).toEqual([0, 0, 0]);
  });

  it('gates verb-prefixed delegation tools on childSessionUpdates or child session metadata and keeps management tools generic', () => {
    const toolNameFor = (
      update: Record<string, unknown>,
      opts?: { childSessionUpdates?: boolean },
    ): { name?: string; input?: unknown } => {
      const { translator, record, events } = harness();
      if (opts?.childSessionUpdates !== undefined) {
        (translator as unknown as { setChildSessionUpdates: (v: boolean) => void }).setChildSessionUpdates(
          opts.childSessionUpdates,
        );
      }
      translator.beginTurn(record);
      translator.apply(record, {
        sessionUpdate: 'tool_call',
        toolCallId: 'c-del',
        status: 'in_progress',
        ...update,
      } as never);
      const started = events.find((e) => e.type === 'session.tool.input.started');
      const called = events.find((e) => e.type === 'session.tool.called');
      return {
        name: (started?.data as { name?: string } | undefined)?.name,
        input: (called?.data as { input?: unknown } | undefined)?.input,
      };
    };

    for (const verb of [
      'invoke_subagent',
      'spawn_subagent',
      'run_subagent',
      'launch_subagent',
      'start_subagent',
      'delegate_task',
    ]) {
      expect(toolNameFor({ name: verb, kind: 'other', rawInput: { Role: 'Scout', Prompt: 'ls' } }).name).toBe(verb);
      const promoted = toolNameFor(
        { name: verb, kind: 'other', rawInput: { Role: 'Scout', TypeName: 'research', Prompt: 'ls' } },
        { childSessionUpdates: true },
      );
      expect(promoted.name).toBe('task');
      expect(promoted.input).toMatchObject({
        Role: 'Scout',
        TypeName: 'research',
        Prompt: 'ls',
        description: 'Scout',
        agent: 'research',
      });
    }

    // Presence of child session metadata promotes verb-prefixed delegation even without capability flag.
    expect(
      toolNameFor({
        name: 'invoke_subagent',
        kind: 'other',
        rawInput: { role: 'Finder', subagent_type: 'explore' },
        rawOutput: { metadata: { sessionID: 'ses_child_meta' } },
      }),
    ).toMatchObject({
      name: 'task',
      input: {
        role: 'Finder',
        subagent_type: 'explore',
        description: 'Finder',
        agent: 'explore',
      },
    });

    // Management tools stay generic even when childSessionUpdates is active.
    for (const mgmt of ['manage_subagents', 'list_agents', 'kill_subagent', 'send_message', 'job_list', 'subagent_manager']) {
      expect(toolNameFor({ name: mgmt, kind: 'other' }, { childSessionUpdates: true }).name).toBe(mgmt);
    }

    // Additive input normalization never overwrites existing description or agent keys.
    expect(
      withClientInputKey(
        { description: 'Keep me', role: 'Ignored', agent: 'planner', typename: 'other', Prompt: 'go' },
        'other',
        'invoke_subagent',
        'task',
      ),
    ).toEqual({
      description: 'Keep me',
      role: 'Ignored',
      agent: 'planner',
      typename: 'other',
      Prompt: 'go',
    });
  });

  it('writes metadata.sessionID + subagent on applyChildUpdate and pairs concurrent fan-out children deterministically', () => {
    const { translator, record, state, events } = harness();
    (translator as unknown as { setChildSessionUpdates: (v: boolean) => void }).setChildSessionUpdates(true);
    const msgId = translator.beginTurn(record);

    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-fan-1',
      name: 'invoke_subagent',
      kind: 'other',
      status: 'in_progress',
      rawInput: { Role: 'Codebase Researcher', TypeName: 'research', Prompt: 'Inspect auth routes' },
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-fan-2',
      name: 'invoke_subagent',
      kind: 'other',
      status: 'in_progress',
      rawInput: { Role: 'Codebase Researcher', TypeName: 'research', Prompt: 'Inspect billing routes' },
    });

    // Pair second child first via prompt match (even though Role is identical), then first child via prompt/title.
    (
      translator as unknown as {
        applyChildUpdate: (rec: unknown, ev: unknown, visibleId?: string) => void;
      }
    ).applyChildUpdate(
      record,
      {
        childSessionId: 'acp-child-2',
        type: 'status',
        status: 'running',
        prompt: 'Inspect billing routes',
      },
      'ses_visible_2',
    );
    (
      translator as unknown as {
        applyChildUpdate: (rec: unknown, ev: unknown, visibleId?: string) => void;
      }
    ).applyChildUpdate(
      record,
      {
        childSessionId: 'acp-child-1',
        title: 'Codebase Researcher',
        type: 'update',
        prompt: 'Inspect auth routes',
        update: { sessionUpdate: 'tool_call', toolCallId: 'ct-1', name: 'read', title: 'read', kind: 'read' },
      },
      'ses_visible_1',
    );

    const parts = state.partsOf(record, msgId).filter((p): p is ToolPart => p.type === 'tool');
    const card1 = parts.find((p) => p.callID === 'call-fan-1');
    const card2 = parts.find((p) => p.callID === 'call-fan-2');
    expect(card1?.state.metadata).toMatchObject({
      status: 'running',
      sessionID: 'ses_visible_1',
      subagent: 'acp-child-1',
    });
    expect(card2?.state.metadata).toMatchObject({
      status: 'running',
      sessionID: 'ses_visible_2',
      subagent: 'acp-child-2',
    });

    const progress1 = events.filter((e) => e.type === 'session.tool.progress' && (e.data as { id?: string }).id === card1?.id);
    expect(progress1[progress1.length - 1]?.data).toMatchObject({
      metadata: {
        status: 'running',
        sessionID: 'ses_visible_1',
        subagent: 'acp-child-1',
      },
    });
    const called1 = events
      .filter((e) => e.type === 'session.tool.called' && (e.data as { id?: string }).id === card1?.id)
      .pop();
    expect((called1?.data as { input?: Record<string, unknown> })?.input).toMatchObject({
      agent: 'research',
      description: 'Codebase Researcher (1 call, read)',
    });

    // Parent card returns completed while background child keeps running, then child completes after endTurn().
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-fan-1',
      status: 'completed',
      rawOutput: 'dispatched',
    });
    translator.endTurn(record);
    (
      translator as unknown as {
        applyChildUpdate: (rec: unknown, ev: unknown, visibleId?: string) => void;
      }
    ).applyChildUpdate(
      record,
      {
        childSessionId: 'acp-child-1',
        type: 'status',
        status: 'completed',
      },
      'ses_visible_1',
    );
    const updatedCard1 = state.partsOf(record, msgId).find((p): p is ToolPart => p.type === 'tool' && p.callID === 'call-fan-1');
    expect(updatedCard1?.state.metadata).toMatchObject({
      status: 'completed',
      sessionID: 'ses_visible_1',
      subagent: 'acp-child-1',
    });
    expect(events[events.length - 1]?.type).toBe('session.tool.success');
  });

  it('prevents contradicting single-card steal and flushes queued child progress with visibleChildSessionId when the matching task card arrives', () => {
    const { translator, state, record, events } = harness();
    (translator as unknown as { setChildSessionUpdates: (v: boolean) => void }).setChildSessionUpdates(true);
    const msgId = translator.beginTurn(record);

    // Only one open task card exists, for Task A.
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-a',
      name: 'invoke_subagent',
      title: 'invoke_subagent',
      kind: 'other',
      status: 'in_progress',
      rawInput: { Role: 'Worker A', TypeName: 'research', Prompt: 'Inspect auth' },
    });

    // Child B's update arrives BEFORE call-b's tool_call frame: it must NOT steal call-a.
    const matchedEarly = (
      translator as unknown as {
        applyChildUpdate: (rec: unknown, ev: unknown, visibleId?: string) => string | undefined;
      }
    ).applyChildUpdate(
      record,
      {
        childSessionId: 'acp-child-b',
        type: 'update',
        prompt: 'Inspect billing',
        update: { sessionUpdate: 'tool_call', toolCallId: 'cb-1', name: 'read', title: 'read', kind: 'read' },
      },
      'ses_visible_b',
    );
    expect(matchedEarly).toBeUndefined();

    const cardA = state.partsOf(record, msgId).find((p): p is ToolPart => p.type === 'tool' && p.callID === 'call-a');
    expect(cardA?.state.metadata?.['subagent']).toBeUndefined();

    // Now call-b arrives: translator flushes Child B's accumulated progress using ses_visible_b.
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-b',
      name: 'invoke_subagent',
      title: 'invoke_subagent',
      kind: 'other',
      status: 'in_progress',
      rawInput: { Role: 'Worker B', TypeName: 'general', Prompt: 'Inspect billing' },
    });

    const cardB = state.partsOf(record, msgId).find((p): p is ToolPart => p.type === 'tool' && p.callID === 'call-b');
    expect(cardB?.state.metadata).toMatchObject({
      status: 'running',
      sessionID: 'ses_visible_b',
      subagent: 'acp-child-b',
    });
    const calledB = events
      .filter((e) => e.type === 'session.tool.called' && (e.data as { id?: string }).id === cardB?.id)
      .pop();
    expect((calledB?.data as { input?: Record<string, unknown> })?.input).toMatchObject({
      description: 'Worker B (1 call, read)',
    });
  });

  it('promotes swarm(action: "add") to task only when childSessionUpdates is enabled, keeps other swarm actions generic, and uses name as description fallback', () => {
    const toolNameFor = (
      update: Record<string, unknown>,
      opts?: { childSessionUpdates?: boolean },
    ): { name?: string; input?: unknown } => {
      const { translator, record, events } = harness();
      if (opts?.childSessionUpdates !== undefined) {
        translator.setChildSessionUpdates(opts.childSessionUpdates);
      }
      translator.beginTurn(record);
      translator.apply(record, {
        sessionUpdate: 'tool_call',
        toolCallId: 'c-swarm',
        status: 'in_progress',
        ...update,
      } as never);
      const started = events.find((e) => e.type === 'session.tool.input.started');
      const called = events.find((e) => e.type === 'session.tool.called');
      return {
        name: (started?.data as { name?: string } | undefined)?.name,
        input: (called?.data as { input?: unknown } | undefined)?.input,
      };
    };

    // Without childSessionUpdates, swarm(action: "add") stays generic 'swarm'.
    expect(
      toolNameFor({
        name: 'swarm',
        kind: 'other',
        rawInput: { action: 'add', name: 't01-scanner', brief: 'Scan src' },
      }).name,
    ).toBe('swarm');

    // With childSessionUpdates, swarm(action: "add") (case-insensitive) promotes to 'task' and uses name -> description.
    for (const action of ['add', 'ADD', 'Add']) {
      const promoted = toolNameFor(
        {
          name: 'swarm',
          kind: 'other',
          rawInput: { action, name: 't01-scanner', brief: 'Scan src', model: 'flash', workspace: 'inherit' },
        },
        { childSessionUpdates: true },
      );
      expect(promoted.name).toBe('task');
      expect(promoted.input).toMatchObject({
        action,
        name: 't01-scanner',
        brief: 'Scan src',
        description: 't01-scanner',
      });
    }

    // Management swarm actions stay generic 'swarm' even when childSessionUpdates is enabled.
    for (const action of ['title', 'status', 'models', 'model', 'kill']) {
      expect(
        toolNameFor(
          { name: 'swarm', kind: 'other', rawInput: { action, name: 't01-scanner' } },
          { childSessionUpdates: true },
        ).name,
      ).toBe('swarm');
    }

    // description/role/title take precedence over name in withClientInputKey().
    expect(
      withClientInputKey({ description: 'Keep', name: 'Ignored' }, 'other', 'swarm', 'task'),
    ).toEqual({ description: 'Keep', name: 'Ignored' });
    expect(
      withClientInputKey({ name: 't01-scanner', brief: 'Scan src' }, 'other', 'swarm', 'task'),
    ).toEqual({ name: 't01-scanner', brief: 'Scan src', description: 't01-scanner' });
  });

  it('arms onSubagentToolCall with late conversation_id and matches childCard by exact UUID first then brief fallback', () => {
    const state = new BridgeState();
    const events: BridgeEvent[] = [];
    const sink = {
      emit(event: Omit<BridgeEvent, 'id'>) {
        const framed = { ...event, id: `e${events.length}` } as BridgeEvent;
        events.push(framed);
        return framed;
      },
    };
    const subagentCalls: Array<{ sessionId: string; hint?: string }> = [];
    const translator = new AcpTranslator(
      state,
      sink,
      LOCATION,
      () => {},
      'acp',
      undefined,
      (rec, hint) => subagentCalls.push({ sessionId: rec.session.id, hint }),
    );
    translator.setChildSessionUpdates(true);
    const record = state.createSession(LOCATION);
    const msgId = translator.beginTurn(record);

    const uuid1 = '941d23b9-d23d-4e6d-b109-56dbe7130ce6';
    const uuid2 = '841d23b9-d23d-4e6d-b109-56dbe7130ce7';
    const uuid3 = '741d23b9-d23d-4e6d-b109-56dbe7130ce8';

    // Two parallel swarm(action: "add") calls with identical brief: only exact UUID can disambiguate them.
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'swarm-1',
      name: 'swarm',
      kind: 'other',
      status: 'in_progress',
      rawInput: { action: 'add', name: 't01-a', brief: 'Check module' },
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'swarm-2',
      name: 'swarm',
      kind: 'other',
      status: 'in_progress',
      rawInput: { action: 'add', name: 't02-b', brief: 'Check module' },
    });
    expect(subagentCalls).toEqual([
      { sessionId: record.session.id, hint: undefined },
      { sessionId: record.session.id, hint: undefined },
    ]);

    // Late conversation_id arrives via content JSON on swarm-1 and via rawOutput on swarm-2.
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'swarm-1',
      status: 'completed',
      content: [
        {
          type: 'text',
          text: JSON.stringify({ status: 'added', name: 't01-a', model: 'flash', conversation_id: uuid1 }),
        },
      ],
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'swarm-2',
      status: 'completed',
      rawOutput: { status: 'added', name: 't02-b', model: 'flash', conversation_id: uuid2 },
    });
    expect(subagentCalls.slice(2)).toEqual([
      { sessionId: record.session.id, hint: uuid1 },
      { sessionId: record.session.id, hint: uuid2 },
    ]);

    // Unrelated third child update arrives BEFORE swarm-3 arrives: must NOT steal swarm-1/2 or bind early.
    const earlyTitle = translator.applyChildUpdate(
      record,
      {
        childSessionId: uuid3,
        type: 'update',
        prompt: 'You have just started. Check module',
        update: { sessionUpdate: 'tool_call', toolCallId: 'c3-1', name: 'read', title: 'read', kind: 'read' },
      },
      'ses_vis_3',
    );
    expect(earlyTitle).toBeUndefined();

    // Bind uuid2 then uuid1 by exact UUID match (reverse order).
    expect(
      translator.applyChildUpdate(
        record,
        { childSessionId: uuid2, type: 'status', status: 'running', prompt: 'You have just started' },
        'ses_vis_2',
      ),
    ).toBe('t02-b');
    expect(
      translator.applyChildUpdate(
        record,
        { childSessionId: uuid1, type: 'status', status: 'running', prompt: 'You have just started' },
        'ses_vis_1',
      ),
    ).toBe('t01-a');

    // Now swarm-3 arrives and receives uuid3 on update -> queued progress for uuid3 flushes onto swarm-3.
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'swarm-3',
      name: 'swarm',
      kind: 'other',
      status: 'in_progress',
      rawInput: { action: 'add', name: 't03-c', brief: 'Inspect routes' },
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'swarm-3',
      status: 'completed',
      content: [{ type: 'text', text: JSON.stringify({ status: 'added', conversation_id: uuid3 }) }],
    });

    const parts = state.partsOf(record, msgId).filter((p): p is ToolPart => p.type === 'tool');
    expect(parts.find((p) => p.callID === 'swarm-1')?.state.metadata).toMatchObject({
      status: 'running',
      sessionID: 'ses_vis_1',
      subagent: uuid1,
    });
    expect(parts.find((p) => p.callID === 'swarm-2')?.state.metadata).toMatchObject({
      status: 'running',
      sessionID: 'ses_vis_2',
      subagent: uuid2,
    });
    expect(parts.find((p) => p.callID === 'swarm-3')?.state.metadata).toMatchObject({
      status: 'running',
      sessionID: 'ses_vis_3',
      subagent: uuid3,
    });

    // Brief fallback matching works when conversation_id hasn't arrived yet.
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'swarm-4',
      name: 'swarm',
      kind: 'other',
      status: 'in_progress',
      rawInput: { action: 'add', name: 't04-d', brief: 'Audit auth middleware' },
    });
    expect(
      translator.applyChildUpdate(
        record,
        {
          childSessionId: '44444444-4444-4444-8444-444444444444',
          type: 'status',
          status: 'running',
          prompt: 'You have just started. Your assignment:\nAudit auth middleware',
        },
        'ses_vis_4',
      ),
    ).toBe('t04-d');

    // Ambiguous identical brief across two open swarm cards waits for exact UUID instead of guessing.
    const matchedLate: Array<{ childId: string; title: string }> = [];
    const t2 = new AcpTranslator(
      state,
      sink,
      LOCATION,
      () => {},
      'acp',
      undefined,
      undefined,
      (_rec, childSessionId, cardTitle) => matchedLate.push({ childId: childSessionId, title: cardTitle }),
    );
    t2.setChildSessionUpdates(true);
    const rec2 = state.createSession(LOCATION);
    const msg2 = t2.beginTurn(rec2);
    t2.apply(rec2, {
      sessionUpdate: 'tool_call',
      toolCallId: 'dup-1',
      name: 'swarm',
      kind: 'other',
      status: 'in_progress',
      rawInput: { action: 'add', name: 'worker-alpha', brief: 'Identical brief' },
    });
    t2.apply(rec2, {
      sessionUpdate: 'tool_call',
      toolCallId: 'dup-2',
      name: 'swarm',
      kind: 'other',
      status: 'in_progress',
      rawInput: { action: 'add', name: 'worker-beta', brief: 'Identical brief' },
    });
    const earlyAmbiguous = t2.applyChildUpdate(
      rec2,
      {
        childSessionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        type: 'status',
        status: 'running',
        prompt: 'Identical brief',
      },
      'ses_dup_beta',
    );
    expect(earlyAmbiguous).toBeUndefined();
    expect(matchedLate).toEqual([]);

    t2.apply(rec2, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'dup-2',
      status: 'completed',
      rawOutput: { conversation_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    });
    expect(matchedLate).toEqual([{ childId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', title: 'worker-beta' }]);
    const dup2Part = state.partsOf(rec2, msg2).find((p): p is ToolPart => p.type === 'tool' && p.callID === 'dup-2');
    expect(dup2Part?.state.metadata).toMatchObject({
      sessionID: 'ses_dup_beta',
      subagent: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    });
  });

  it('an empty agent chunk creates no assistant row (measured: three meta lines under a reply)', () => {
    // qwen sent three empty `agent_message_chunk` frames after a turn on the owner's session. Each
    // one used to open an assistant row (`ensureMessage` → `beginTurn`) and be closed by the 300 ms
    // out-of-turn settle, so the TUI drew `Qwen Code · model · 300 ms` three extra times. A frame
    // with no text is not a message: nothing may be created, and the session must not go busy.
    const { translator, record, events } = harness();
    translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'the reply' } });
    translator.endTurn(record);
    const messagesBefore = record.messages.length;
    const eventsBefore = events.length;

    translator.apply(record, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' } });
    translator.apply(record, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '' } });

    expect(record.messages.length).toBe(messagesBefore);
    expect(record.busy).toBe(false);
    expect(events.length).toBe(eventsBefore);
  });
});
