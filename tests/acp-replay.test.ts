/**
 * `historyFromReplay` turns a `session/load` replay into turns.
 *
 * The properties that matter are the ones the old disk reader gave us for free
 * and a bare update stream does not: user chunks are the only turn boundary, and
 * each of them opens a new assistant message rather than letting every chunk in
 * the replay pile into one.
 */
import { describe, expect, it } from 'vitest';
import { chunkText, historyFromReplay } from '../src/acp-replay.js';
import type { SessionUpdate } from '../src/acp/types.js';
import { toSessionMessage } from '../src/server.js';
import { BridgeState } from '../src/state.js';

const u = (sessionUpdate: string, extra: Record<string, unknown> = {}): SessionUpdate =>
  ({ sessionUpdate, ...extra }) as SessionUpdate;

describe('chunkText', () => {
  it('reads a bare string, a single block, and an array of blocks', () => {
    expect(chunkText(u('x', { content: 'hi' }))).toBe('hi');
    expect(chunkText(u('x', { content: { type: 'text', text: 'hi' } }))).toBe('hi');
    expect(chunkText(u('x', { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }))).toBe('ab');
  });
  it('falls back to a top-level text field', () => {
    expect(chunkText(u('x', { text: 'hi' }))).toBe('hi');
  });
});

describe('historyFromReplay', () => {
  it('splits turns on user chunks and opens an assistant message per turn', () => {
    const entries = historyFromReplay([
      u('user_message_chunk', { content: { type: 'text', text: 'one' } }),
      u('agent_message_chunk', { content: { type: 'text', text: 'a' } }),
      u('agent_message_chunk', { content: { type: 'text', text: 'b' } }),
      u('user_message_chunk', { content: { type: 'text', text: 'two' } }),
      u('agent_message_chunk', { content: { type: 'text', text: 'c' } }),
    ]);
    expect(entries.map((e) => [e.role, e.text])).toEqual([
      ['user', 'one'],
      ['assistant', 'ab'],
      ['user', 'two'],
      ['assistant', 'c'],
    ]);
  });

  it('merges consecutive user chunks into one message', () => {
    const entries = historyFromReplay([
      u('user_message_chunk', { content: { type: 'text', text: 'he' } }),
      u('user_message_chunk', { content: { type: 'text', text: 'llo' } }),
      u('agent_message_chunk', { content: { type: 'text', text: 'hi' } }),
    ]);
    expect(entries.map((e) => [e.role, e.text])).toEqual([['user', 'hello'], ['assistant', 'hi']]);
  });

  it('keeps text, reasoning and tools in the order they arrived', () => {
    const entries = historyFromReplay([
      u('agent_message_chunk', { content: { type: 'text', text: 'thinking out loud' } }),
      u('agent_thought_chunk', { content: { type: 'text', text: 'hmm' } }),
      u('tool_call', { toolCallId: 'c1', title: 'bash', rawInput: { command: 'ls' } }),
      u('tool_call_update', { toolCallId: 'c1', status: 'completed', content: [{ type: 'text', text: 'ok' }] }),
      u('agent_message_chunk', { content: { type: 'text', text: 'done' } }),
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0].parts?.map((p) => p.kind)).toEqual(['text', 'reasoning', 'tool', 'text']);
    expect(entries[0].tools?.[0]).toMatchObject({ callId: 'c1', completed: true, output: 'ok' });
  });

  it('starts a new assistant message when a turn has no user chunk before it', () => {
    const entries = historyFromReplay([
      u('agent_message_chunk', { content: { type: 'text', text: 'a' } }),
      u('user_message_chunk', { content: { type: 'text', text: 'q' } }),
      u('agent_message_chunk', { content: { type: 'text', text: 'b' } }),
    ]);
    expect(entries.map((e) => [e.role, e.text])).toEqual([['assistant', 'a'], ['user', 'q'], ['assistant', 'b']]);
  });

  it('ignores updates that carry no transcript content', () => {
    const entries = historyFromReplay([
      u('available_commands_update', {}),
      u('usage_update', { used: 10, size: 100 }),
      u('current_mode_update', {}),
    ]);
    expect(entries).toEqual([]);
  });

  it('marks a single-frame completed tool_call as completed and extracts nested ACP content', () => {
    const entries = historyFromReplay([
      u('tool_call', {
        toolCallId: 'c1',
        title: 'read',
        status: 'completed',
        rawInput: { path: 'HARD_RULES.md' },
        content: [{ type: 'content', content: { type: 'text', text: 'file contents' } }],
      }),
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.tools?.[0]).toMatchObject({
      callId: 'c1',
      completed: true,
      output: 'file contents',
    });
    expect(entries[0]!.tools?.[0]?.failed).toBeUndefined();
    const part = entries[0]!.parts?.find((p) => p.kind === 'tool');
    expect(part).toMatchObject({
      kind: 'tool',
      callId: 'c1',
      completed: true,
      output: 'file contents',
    });
    if (part?.kind === 'tool') expect(part.failed).toBeUndefined();
  });

  it('records failed and cancelled replayed tool calls with failed: true and their error message', () => {
    const entries = historyFromReplay([
      u('tool_call', {
        toolCallId: 'c-fail',
        title: 'write',
        status: 'failed',
        rawInput: { path: 'x.txt' },
        rawOutput: { error: 'permission denied' },
      }),
      u('tool_call', { toolCallId: 'c-cancel', title: 'bash', rawInput: { command: 'sleep 10' } }),
      u('tool_call_update', { toolCallId: 'c-cancel', status: 'cancelled' }),
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.tools?.[0]).toMatchObject({
      callId: 'c-fail',
      completed: true,
      failed: true,
      error: 'permission denied',
    });
    expect(entries[0]!.tools?.[1]).toMatchObject({
      callId: 'c-cancel',
      completed: true,
      failed: true,
    });
    const parts = entries[0]!.parts?.filter((p) => p.kind === 'tool') ?? [];
    expect(parts[0]).toMatchObject({
      kind: 'tool',
      callId: 'c-fail',
      completed: true,
      failed: true,
      error: 'permission denied',
    });
    expect(parts[1]).toMatchObject({
      kind: 'tool',
      callId: 'c-cancel',
      completed: true,
      failed: true,
    });
  });

  it('closes historical tool calls that never received a status or tool_call_update', () => {
    const entries = historyFromReplay([
      u('user_message_chunk', { content: { type: 'text', text: 'check' } }),
      u('tool_call', { toolCallId: 'c1', title: 'read', rawInput: { path: 'a.md' } }),
      u('tool_call', { toolCallId: 'c2', title: 'search', status: 'in_progress', rawInput: { query: 'x' } }),
      u('agent_message_chunk', { content: { type: 'text', text: 'done' } }),
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[1]!.tools).toHaveLength(2);
    for (const t of entries[1]!.tools ?? []) {
      expect(t.completed).toBe(true);
      expect(t.failed).toBeFalsy();
    }
    const toolParts = entries[1]!.parts?.filter((p) => p.kind === 'tool') ?? [];
    expect(toolParts).toHaveLength(2);
    for (const p of toolParts) {
      if (p.kind === 'tool') {
        expect(p.completed).toBe(true);
        expect(p.failed).toBeFalsy();
      }
    }
  });
});

/**
 * "The Agent MAY include an opaque, unique `messageId` on message chunks. Chunks
 * with the same `messageId` belong to the same message; a changed `messageId`
 * indicates a new message." (ACP v1, Prompt Turn -> Message IDs)
 *
 * Read off the spec rather than inferred: the field name is `messageId`, and it
 * sits directly on the update next to `content`.
 */
describe('historyFromReplay and ACP message ids', () => {
  it('merges chunks that share a messageId — even when a tool call sits between them', () => {
    const entries = historyFromReplay([
      u('agent_message_chunk', { messageId: 'm1', content: { type: 'text', text: 'before' } }),
      u('tool_call', { toolCallId: 'c1', title: 'bash' }),
      u('tool_call_update', { toolCallId: 'c1', status: 'completed', content: [{ type: 'text', text: 'ok' }] }),
      u('agent_message_chunk', { messageId: 'm1', content: { type: 'text', text: 'after' } }),
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0].text).toBe('beforeafter');
    // One text part per run, so the tool still sits between them in order.
    expect(entries[0].parts?.map((p) => p.kind)).toEqual(['text', 'tool', 'text']);
  });

  it('starts a new message as soon as the messageId changes', () => {
    const entries = historyFromReplay([
      u('agent_message_chunk', { messageId: 'm1', content: { type: 'text', text: 'first' } }),
      u('agent_message_chunk', { messageId: 'm2', content: { type: 'text', text: 'second' } }),
    ]);
    expect(entries.map((e) => [e.role, e.text])).toEqual([
      ['assistant', 'first'],
      ['assistant', 'second'],
    ]);
  });

  it('merges user chunks by id and splits them when the id changes', () => {
    const entries = historyFromReplay([
      u('user_message_chunk', { messageId: 'u1', content: { type: 'text', text: 'he' } }),
      u('user_message_chunk', { messageId: 'u1', content: { type: 'text', text: 'llo' } }),
      u('agent_message_chunk', { messageId: 'a1', content: { type: 'text', text: 'hi' } }),
      u('user_message_chunk', { messageId: 'u2', content: { type: 'text', text: 'again' } }),
      u('agent_message_chunk', { messageId: 'a2', content: { type: 'text', text: 'yes' } }),
    ]);
    expect(entries.map((e) => [e.role, e.text])).toEqual([
      ['user', 'hello'],
      ['assistant', 'hi'],
      ['user', 'again'],
      ['assistant', 'yes'],
    ]);
  });

  it('a tool call attaches to the assistant message that is currently open', () => {
    const entries = historyFromReplay([
      u('agent_message_chunk', { messageId: 'm1', content: { type: 'text', text: 'one' } }),
      u('agent_message_chunk', { messageId: 'm2', content: { type: 'text', text: 'two' } }),
      u('tool_call', { toolCallId: 'c9', title: 'grep' }),
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0].tools ?? []).toHaveLength(0);
    expect(entries[1].tools?.map((t) => t.callId)).toEqual(['c9']);
  });

  it('falls back to positional grouping when the agent sends no ids', () => {
    const entries = historyFromReplay([
      u('user_message_chunk', { content: { type: 'text', text: 'q' } }),
      u('agent_message_chunk', { content: { type: 'text', text: 'a' } }),
      u('agent_message_chunk', { content: { type: 'text', text: 'b' } }),
    ]);
    expect(entries.map((e) => [e.role, e.text])).toEqual([['user', 'q'], ['assistant', 'ab']]);
  });

  it('does not merge a reused id that belongs to the other role', () => {
    const entries = historyFromReplay([
      u('user_message_chunk', { messageId: 'same', content: { type: 'text', text: 'q' } }),
      // Malformed on the agent's part: the same id for an assistant message.
      u('agent_message_chunk', { messageId: 'same', content: { type: 'text', text: 'a' } }),
    ]);
    expect(entries.map((e) => [e.role, e.text])).toEqual([['user', 'q'], ['assistant', 'a']]);
  });
});

describe('historyFromReplay tool normalization and diff parity', () => {
  it('infers tool names, normalizes PascalCase inputs, and never lets prose titles overwrite them', () => {
    const entries = historyFromReplay(
      [
        u('tool_call', {
          toolCallId: 'c-write',
          title: 'File src/new.py',
          kind: 'edit',
          rawInput: { Path: '/repo/src/new.py', Content: 'print(1)\n', Overwrite: true },
        }),
        u('tool_call_update', {
          toolCallId: 'c-write',
          title: 'File src/new.py',
          status: 'completed',
          rawOutput: {},
        }),
        u('tool_call', {
          toolCallId: 'c-read',
          title: 'File src/app.ts',
          kind: 'read',
          rawInput: { Path: '/repo/src/app.ts', StartLine: 10, EndLine: 29 },
        }),
        u('tool_call_update', {
          toolCallId: 'c-read',
          title: 'File src/app.ts',
          status: 'completed',
        }),
        u('tool_call', {
          toolCallId: 'c-shell',
          title: 'git status --short',
          kind: 'execute',
          rawInput: { CommandLine: 'git status --short' },
        }),
        u('tool_call_update', {
          toolCallId: 'c-shell',
          title: 'git status --short',
          status: 'completed',
        }),
      ],
      { directory: '/repo' },
    );

    expect(entries).toHaveLength(1);
    const tools = entries[0]!.tools!;
    expect(tools[0]).toMatchObject({
      callId: 'c-write',
      name: 'write',
      input: { path: '/repo/src/new.py', content: 'print(1)\n' },
    });
    expect(tools[1]).toMatchObject({
      callId: 'c-read',
      name: 'read',
      input: { path: '/repo/src/app.ts', offset: 10, limit: 20 },
    });
    expect(tools[2]).toMatchObject({
      callId: 'c-shell',
      name: 'shell',
      input: { command: 'git status --short' },
    });
  });

  it('synthesizes metadata.files on replayed edit calls from rawInput and ACP diff blocks', () => {
    const entries = historyFromReplay(
      [
        u('tool_call', {
          toolCallId: 'c-edit',
          title: 'File src/a.ts',
          kind: 'edit',
          rawInput: { Path: '/repo/src/a.ts', Target: 'const x = 1;', Replacement: 'const x = 2;' },
        }),
        u('tool_call_update', {
          toolCallId: 'c-edit',
          title: 'File src/a.ts',
          status: 'completed',
          rawOutput: {},
        }),
        u('tool_call', {
          toolCallId: 'c-diff',
          title: 'File src/b.ts',
          kind: 'edit',
          rawInput: { path: '/repo/src/b.ts' },
          content: [{ type: 'diff', path: '/repo/src/b.ts', oldText: 'a\n', newText: 'b\n' }],
        }),
        u('tool_call_update', {
          toolCallId: 'c-diff',
          title: 'File src/b.ts',
          status: 'completed',
        }),
      ],
      { directory: '/repo' },
    );

    const tools = entries[0]!.tools!;
    expect(tools[0]!.name).toBe('edit');
    expect((tools[0]!.metadata as { files?: Array<Record<string, unknown>> })?.files?.[0]).toMatchObject({
      type: 'update',
      relativePath: 'src/a.ts',
      filePath: '/repo/src/a.ts',
      additions: 1,
      deletions: 1,
    });
    expect(tools[1]!.name).toBe('edit');
    expect((tools[1]!.metadata as { files?: Array<Record<string, unknown>> })?.files?.[0]).toMatchObject({
      type: 'update',
      relativePath: 'src/b.ts',
      filePath: '/repo/src/b.ts',
      additions: 1,
      deletions: 1,
    });

    const toolParts = entries[0]!.parts!.filter((p) => p.kind === 'tool');
    expect((toolParts[0] as { metadata?: { files?: unknown[] } }).metadata?.files).toHaveLength(1);
    expect((toolParts[1] as { metadata?: { files?: unknown[] } }).metadata?.files).toHaveLength(1);
  });

  it('refines replayed tool name when a diff block arrives on tool_call_update and keeps higher-priority files', () => {
    const entries = historyFromReplay(
      [
        u('tool_call', {
          toolCallId: 'c-late-diff',
          title: 'File src/c.ts',
          kind: 'other',
          rawInput: { Path: '/repo/src/c.ts', Target: 'snippetOld', Replacement: 'snippetNew' },
        }),
        u('tool_call_update', {
          toolCallId: 'c-late-diff',
          title: 'File src/c.ts',
          content: [{ type: 'diff', path: '/repo/src/c.ts', oldText: 'fullOld\n', newText: 'fullNew\n' }],
        }),
        u('tool_call_update', {
          toolCallId: 'c-late-diff',
          status: 'completed',
          rawOutput: {},
        }),
      ],
      { directory: '/repo' },
    );

    const tool = entries[0]!.tools![0]!;
    expect(tool.name).toBe('edit');
    const files = (tool.metadata as { files?: Array<{ patch: string }> })?.files;
    expect(files?.[0]?.patch).toContain('fullNew');
    expect(files?.[0]?.patch).not.toContain('snippetNew');
  });

  it('projects replayed ACP plan updates and checklist tool calls as completed todowrite parts', () => {
    const entries = historyFromReplay([
      u('user_message_chunk', { content: { type: 'text', text: 'plan it' } }),
      u('plan', {
        entries: [
          { content: 'first', status: 'completed', priority: 'high' },
          { content: 'second', status: 'in_progress', priority: 'medium' },
        ],
      }),
      u('tool_call', {
        toolCallId: 'c-steps',
        title: 'checklist',
        kind: 'other',
        rawInput: {
          steps: [
            { title: 'Step A', status: 'done' },
            { title: 'Step B', status: 'todo' },
          ],
        },
      }),
      u('tool_call_update', {
        toolCallId: 'c-steps',
        status: 'completed',
      }),
      u('plan', { entries: [] }),
    ]);

    expect(entries).toHaveLength(2);
    const assistant = entries[1]!;
    expect(assistant.tools).toHaveLength(3);
    expect(assistant.tools![0]).toMatchObject({
      name: 'todowrite',
      completed: true,
      input: {
        todos: [
          { content: 'first', status: 'completed' },
          { content: 'second', status: 'in_progress' },
        ],
      },
    });
    expect(assistant.tools![1]).toMatchObject({
      callId: 'c-steps',
      name: 'todowrite',
      completed: true,
      input: {
        steps: [
          { title: 'Step A', status: 'done' },
          { title: 'Step B', status: 'todo' },
        ],
        todos: [
          { content: 'Step A', status: 'completed' },
          { content: 'Step B', status: 'pending' },
        ],
      },
    });
    expect(assistant.tools![2]).toMatchObject({
      name: 'todowrite',
      completed: true,
      input: { todos: [] },
    });

    const state = new BridgeState();
    const record = state.createSession({
      directory: '/repo',
      project: { id: 'p', directory: '/repo', canonical: '/repo' },
    });
    const projected = toSessionMessage(assistant, record);
    const content = (projected.content ?? []) as Array<Record<string, unknown>>;
    expect(content).toHaveLength(3);
    expect(content[0]).toMatchObject({
      type: 'tool',
      name: 'todowrite',
      state: {
        status: 'completed',
        input: {
          todos: [
            { content: 'first', status: 'completed' },
            { content: 'second', status: 'in_progress' },
          ],
        },
      },
    });
  });

  it('replays multi-file edits as patch with every file, including refinement arriving on the update', () => {
    // The `session/load` replay must name the cards exactly like the live path: an edit
    // whose metadata carries >1 file belongs on `<ApplyPatch>`, which renders all of them.
    const entries = historyFromReplay([
      u('user_message_chunk', { content: { type: 'text', text: 'patch two files' } }),
      u('tool_call', {
        toolCallId: 'c-patch',
        name: 'edit',
        kind: 'edit',
        status: 'in_progress',
        rawInput: { path: '/repo/a.ts' },
        content: [
          { type: 'diff', path: '/repo/a.ts', oldText: 'x1', newText: 'y1' },
          { type: 'diff', path: '/repo/b.ts', oldText: 'p1', newText: 'q1' },
        ],
      }),
      u('tool_call', {
        toolCallId: 'c-late',
        name: 'edit',
        kind: 'edit',
        status: 'in_progress',
        rawInput: { path: '/repo/a.ts' },
        content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'x1', newText: 'y1' }],
      }),
      u('tool_call_update', {
        toolCallId: 'c-late',
        status: 'completed',
        content: [
          { type: 'diff', path: '/repo/a.ts', oldText: 'x1', newText: 'y1' },
          { type: 'diff', path: '/repo/c.ts', oldText: 'p1', newText: 'q1' },
        ],
      }),
    ]);

    const assistant = entries[1]!;
    expect(assistant.tools).toHaveLength(2);
    expect(assistant.tools![0]).toMatchObject({ callId: 'c-patch', name: 'patch' });
    expect((assistant.tools![0]!.metadata as Record<string, unknown>)['files']).toHaveLength(2);
    expect(assistant.tools![1]).toMatchObject({ callId: 'c-late', name: 'patch', completed: true });
    expect((assistant.tools![1]!.metadata as Record<string, unknown>)['files']).toHaveLength(2);

    // The ordered parts mirror the tools, so the reloaded transcript shows the same cards.
    const toolParts = assistant.parts!.filter((part) => part.kind === 'tool');
    expect(toolParts.map((part) => (part as { name?: string }).name)).toEqual(['patch', 'patch']);
  });

  it('routes a name-less replayed search call titled "Find files" to glob, like the live path', () => {
    // The ACP `name` field is optional; an agent that omits it leaves the human title as
    // the only name. `{pattern}` alone is the grep shape, so without the title route the
    // reloaded transcript lands on <Grep> and never shows the pattern the way live does.
    const entries = historyFromReplay([
      u('user_message_chunk', { content: { type: 'text', text: 'find the tests' } }),
      u('tool_call', {
        toolCallId: 'c-glob',
        title: 'Find files',
        kind: 'search',
        status: 'completed',
        rawInput: { Pattern: 'GLOB-*.py' },
        content: [{ type: 'content', content: { type: 'text', text: '3 files' } }],
      }),
    ]);
    const assistant = entries[1]!;
    expect(assistant.tools![0]).toMatchObject({ callId: 'c-glob', name: 'glob', completed: true });
    expect((assistant.tools![0]!.input as Record<string, unknown>)['pattern']).toBe('GLOB-*.py');
  });

  it('never demotes a patch card back to edit on a later single-diff update', () => {
    const entries = historyFromReplay([
      u('user_message_chunk', { content: { type: 'text', text: 'patch files' } }),
      u('tool_call', {
        toolCallId: 'c-mono',
        name: 'edit',
        kind: 'edit',
        status: 'in_progress',
        rawInput: { path: '/repo/a.ts' },
        content: [
          { type: 'diff', path: '/repo/a.ts', oldText: 'x1', newText: 'y1' },
          { type: 'diff', path: '/repo/b.ts', oldText: 'p1', newText: 'q1' },
        ],
      }),
      u('tool_call_update', {
        toolCallId: 'c-mono',
        status: 'completed',
        content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'x1', newText: 'y1' }],
      }),
    ]);
    const assistant = entries[1]!;
    expect(assistant.tools![0]).toMatchObject({ callId: 'c-mono', name: 'patch', completed: true });
    const toolPart = assistant.parts!.find((part) => part.kind === 'tool') as { name?: string };
    expect(toolPart.name).toBe('patch');
  });

  it('gates verb-prefixed delegation tools in replay on childSessionUpdates or sessionID metadata and normalizes inputs', () => {
    const replayUpdates = [
      u('user_message_chunk', { content: { type: 'text', text: 'delegate' } }),
      u('tool_call', {
        toolCallId: 'c-inv',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'completed',
        rawInput: { Role: 'Codebase Scout', TypeName: 'research', Prompt: 'scan' },
      }),
      u('tool_call', {
        toolCallId: 'c-mgmt',
        name: 'manage_subagents',
        kind: 'other',
        status: 'completed',
        rawInput: { Action: 'list' },
      }),
      u('tool_call', {
        toolCallId: 'c-swarm-add',
        name: 'swarm',
        kind: 'other',
        status: 'completed',
        rawInput: { action: 'add', name: 't01-scanner', brief: 'scan' },
      }),
      u('tool_call', {
        toolCallId: 'c-swarm-status',
        name: 'swarm',
        kind: 'other',
        status: 'completed',
        rawInput: { action: 'status' },
      }),
    ];

    const withoutCap = historyFromReplay(replayUpdates);
    expect(withoutCap[1]!.tools![0]).toMatchObject({ callId: 'c-inv', name: 'invoke_subagent' });
    expect(withoutCap[1]!.tools![1]).toMatchObject({ callId: 'c-mgmt', name: 'manage_subagents' });
    expect(withoutCap[1]!.tools![2]).toMatchObject({ callId: 'c-swarm-add', name: 'swarm' });
    expect(withoutCap[1]!.tools![3]).toMatchObject({ callId: 'c-swarm-status', name: 'swarm' });

    const withCap = historyFromReplay(replayUpdates, { childSessionUpdates: true } as never);
    expect(withCap[1]!.tools![0]).toMatchObject({
      callId: 'c-inv',
      name: 'task',
      input: {
        Role: 'Codebase Scout',
        TypeName: 'research',
        Prompt: 'scan',
        description: 'Codebase Scout',
        agent: 'research',
      },
    });
    expect(withCap[1]!.tools![1]).toMatchObject({ callId: 'c-mgmt', name: 'manage_subagents' });
    expect(withCap[1]!.tools![2]).toMatchObject({
      callId: 'c-swarm-add',
      name: 'task',
      input: {
        action: 'add',
        name: 't01-scanner',
        brief: 'scan',
        description: 't01-scanner',
      },
    });
    expect(withCap[1]!.tools![3]).toMatchObject({ callId: 'c-swarm-status', name: 'swarm' });

    // Late action: 'add' arriving on tool_call_update still promotes swarm -> task in replay.
    const lateAdd = historyFromReplay(
      [
        u('user_message_chunk', { content: { type: 'text', text: 'late swarm add' } }),
        u('tool_call', {
          toolCallId: 'c-swarm-late',
          name: 'swarm',
          kind: 'other',
          status: 'in_progress',
          rawInput: { name: 't02-late' },
        }),
        u('tool_call_update', {
          toolCallId: 'c-swarm-late',
          status: 'completed',
          rawInput: { action: 'add', brief: 'run late' },
        }),
      ],
      { childSessionUpdates: true },
    );
    expect(lateAdd[1]!.tools![0]).toMatchObject({
      callId: 'c-swarm-late',
      name: 'task',
      input: {
        action: 'add',
        name: 't02-late',
        brief: 'run late',
        description: 't02-late',
      },
    });
  });

  it('falls back to reported title for replayed tool calls missing required card input while preserving diff edits', () => {
    const entries = historyFromReplay([
      u('user_message_chunk', { content: { type: 'text', text: 'replay' } }),
      u('tool_call', {
        toolCallId: 'c-search-1',
        title: 'Found 3 memory results',
        kind: 'search',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'Query returned 3 memories' } }],
      }),
      u('tool_call', {
        toolCallId: 'c-search-2',
        title: 'Searching web',
        kind: 'search',
        status: 'in_progress',
      }),
      u('tool_call_update', {
        toolCallId: 'c-search-2',
        title: 'Found 8 web results',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: '8 hits' } }],
      }),
      u('tool_call', {
        toolCallId: 'c-search-named',
        name: 'grep',
        title: 'Found 2 memory hits',
        kind: 'search',
        status: 'completed',
      }),
      u('tool_call', {
        toolCallId: 'c-edit-diff',
        title: 'Editing a.ts',
        kind: 'edit',
        status: 'in_progress',
      }),
      u('tool_call_update', {
        toolCallId: 'c-edit-diff',
        status: 'completed',
        content: [{ type: 'diff', path: 'a.ts', oldText: 'old', newText: 'new' }],
      }),
      u('tool_call', {
        toolCallId: 'c-patch-diff',
        name: 'apply_patch',
        title: 'Patched two files',
        kind: 'edit',
        status: 'completed',
        content: [
          { type: 'diff', path: 'a.ts', oldText: 'a1', newText: 'a2' },
          { type: 'diff', path: 'b.ts', oldText: 'b1', newText: 'b2' },
        ],
      }),
      u('tool_call', {
        toolCallId: 'c-blank-update',
        title: 'Initial search',
        kind: 'search',
        status: 'in_progress',
      }),
      u('tool_call_update', {
        toolCallId: 'c-blank-update',
        title: '   ',
        status: 'completed',
      }),
      u('tool_call', {
        toolCallId: 'c-demote-long',
        title: 'Memory search result',
        kind: 'search',
        status: 'completed',
        rawInput: { note: 'Y'.repeat(500) },
      }),
    ]);

    const tools = entries[1]!.tools!;
    expect(tools.map((t) => t.name)).toEqual([
      'Found 3 memory results',
      'Found 8 web results',
      'Found 2 memory hits',
      'edit',
      'patch',
      'Initial search',
      'Memory search result',
    ]);
    const demotedInput = tools[6]!.input as Record<string, unknown>;
    expect((demotedInput['note'] as string).length).toBeLessThanOrEqual(120);
    expect(demotedInput['noteFull']).toEqual({ text: 'Y'.repeat(500) });
    const toolParts = entries[1]!.parts!.filter((p) => p.kind === 'tool');
    expect(toolParts.map((p) => (p.kind === 'tool' ? p.name : ''))).toEqual([
      'Found 3 memory results',
      'Found 8 web results',
      'Found 2 memory hits',
      'edit',
      'patch',
      'Initial search',
      'Memory search result',
    ]);
  });
});
