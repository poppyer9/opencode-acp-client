import { describe, expect, it } from 'vitest';

import type { BridgeEvent, Location } from '../src/contract.js';
import { BridgeState } from '../src/state.js';
import { AcpTranslator, inferToolName } from '../src/translate/events.js';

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
  const translator = new AcpTranslator(state, sink, LOCATION, () => {});
  const record = state.createSession(LOCATION);
  return { state, events, translator, record };
}

/** The name the row will render (the part's `tool`, which the projection sends as `name`). */
function toolName(state: BridgeState, record: ReturnType<BridgeState['createSession']>, messageId: string) {
  return state
    .partsOf(record, messageId)
    .filter((part) => part.type === 'tool')
    .map((part) => part.tool);
}

/**
 * A frame that carries nothing identifying gets the fallback `"tool"`. It must NOT be frozen: a
 * later frame may still name the tool. Measured on the owner's metabase session — 20 background
 * `job_output` results (docker/uberjar logs) arrived first with no `name`/`title`/`rawInput`, so the
 * TUI drew them all as generic `✓ tool` rows even though the titles were available afterwards.
 */
describe('the tool-name fallback is upgradable', () => {
  it('upgrades "tool" when a later frame names the call', () => {
    const { state, translator, record } = harness();
    const messageId = translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'tool_call', toolCallId: 'job-1', status: 'completed' });
    expect(toolName(state, record, messageId)).toEqual(['tool']);

    translator.apply(record, { sessionUpdate: 'tool_call_update', toolCallId: 'job-1', title: 'job_output' });
    expect(toolName(state, record, messageId)).toEqual(['job_output']);
  });

  it('upgrades "tool" from a later frame\'s input shape', () => {
    const { state, translator, record } = harness();
    const messageId = translator.beginTurn(record);
    translator.apply(record, { sessionUpdate: 'tool_call', toolCallId: 'call-2', status: 'completed' });
    expect(toolName(state, record, messageId)).toEqual(['tool']);

    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-2',
      rawInput: { command: 'ls -la' },
    });
    // A `command` shape is a shell — the client's canonical name for it.
    expect(toolName(state, record, messageId)).toEqual(['shell']);
  });

  it('still refuses to rename an identified tool from a later title', () => {
    const { state, translator, record } = harness();
    const messageId = translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call-3',
      title: 'bash',
      kind: 'other',
      rawInput: { command: 'ls' },
    });
    expect(toolName(state, record, messageId)).toEqual(['bash']);

    // The shell's argument is prose; it must never become the row's name.
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-3',
      title: 'ls -la /some/long/path',
    });
    expect(toolName(state, record, messageId)).toEqual(['bash']);
  });

  it('falls back to reported title on single-shot completed/failed tool_calls missing required card input', () => {
    const { state, translator, record } = harness();
    const messageId = translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'search-no-input',
      title: 'Found 3 memory results for favorite songs',
      kind: 'search',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'Query "x" returned 3 memories' } }],
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'failed-named-grep',
      name: 'grep',
      title: 'Memory search failed',
      kind: 'search',
      status: 'failed',
      rawOutput: { error: 'backend timeout' },
    });
    expect(toolName(state, record, messageId)).toEqual([
      'Found 3 memory results for favorite songs',
      'Memory search failed',
    ]);
  });

  it('keeps specialized card on streaming tool_call without input and on single-shot diff edit/patch cards', () => {
    const { state, translator, record } = harness();
    const messageId = translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'stream-search',
      title: 'Searching memory',
      kind: 'search',
      status: 'in_progress',
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'diff-edit',
      title: 'Edited a.ts',
      kind: 'edit',
      status: 'completed',
      content: [{ type: 'diff', path: 'a.ts', oldText: 'old', newText: 'new' }],
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'diff-patch',
      name: 'apply_patch',
      title: 'Patched two files',
      kind: 'edit',
      status: 'completed',
      content: [
        { type: 'diff', path: 'a.ts', oldText: 'a1', newText: 'a2' },
        { type: 'diff', path: 'b.ts', oldText: 'b1', newText: 'b2' },
      ],
    });
    expect(toolName(state, record, messageId)).toEqual(['grep', 'edit', 'patch']);
  });

  it('does not lock a streaming inputless kind:other prose call onto write', () => {
    const { state, translator, record } = harness();
    const messageId = translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'widget-1',
      title: 'Create options widget for news summary',
      kind: 'other',
      status: 'in_progress',
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'widget-1',
      title: 'Created options widget for news summary',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'Widget with three options' } }],
    });
    expect(toolName(state, record, messageId)).toEqual(['Create options widget for news summary']);
  });

  it('skips whitespace fallback names and compacts long inputs on demotion', () => {
    const { state, translator, record } = harness();
    const messageId = translator.beginTurn(record);
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'blank-title',
      name: '',
      title: '   ',
      kind: 'search',
      status: 'completed',
    });
    translator.apply(record, {
      sessionUpdate: 'tool_call',
      toolCallId: 'demote-long-input',
      title: 'Memory search result',
      kind: 'search',
      status: 'completed',
      rawInput: { note: 'X'.repeat(500) },
    });

    const parts = state.partsOf(record, messageId).filter((p) => p.type === 'tool');
    expect(parts.map((p) => p.tool)).toEqual(['grep', 'Memory search result']);
    const demotedInput = parts[1]!.state.input as Record<string, unknown>;
    expect(typeof demotedInput['note']).toBe('string');
    expect((demotedInput['note'] as string).length).toBeLessThanOrEqual(120);
    expect(demotedInput['noteFull']).toEqual({ text: 'X'.repeat(500) });
  });
});

/**
 * What each agent in the matrix actually sends for a tool call, pasted from a live `session/prompt`
 * (measured 2026-11-27). opencode's TUI picks a row component by NAME and falls back to
 * `${name} ${JSON.stringify(input)}` for anything else, so every one of these has to land on a name
 * the TUI knows — otherwise the whole file content of a write lands in the collapsed card.
 *
 * The shapes are deliberately uneven; that is the point. The bridge cannot ask an agent to be tidy.
 */
const MEASURED = [
  // `opencode acp` — the reference: names are already the TUI's own.
  { agent: 'opencode acp', title: 'shell', kind: 'execute', input: { cwd: '/tmp' }, expect: 'shell' },
  { agent: 'opencode acp', title: 'read', kind: 'read', input: {}, expect: 'read' },
  { agent: 'opencode acp', title: 'write', kind: 'edit', input: {}, expect: 'write' },
  // `glob` is one of the TUI's own names (`runGlob`), so it stays as it is.
  { agent: 'opencode acp', title: 'glob', kind: 'search', input: {}, expect: 'glob' },

  // `qwen --acp` — no `name` at all, and a `File` suffix on the verb.
  { agent: 'qwen --acp', title: 'Shell', kind: 'execute', input: {}, expect: 'shell' },
  { agent: 'qwen --acp', title: 'ReadFile', kind: 'read', input: {}, expect: 'read' },
  { agent: 'qwen --acp', title: 'WriteFile', kind: 'edit', input: { path: '/a.go', content: 'package a' }, expect: 'write' },
  // A `Glob` tool is file-finding, not content search: `<Glob>` renders `input.pattern`.
  // (It used to expect `grep` — OpenCode v2 has no `'list'` renderer, and grep's card
  // would show the pattern as a content-search query.)
  { agent: 'qwen --acp', title: 'Glob', kind: 'search', input: { pattern: '**/*.go' }, expect: 'glob' },

  // `dsh --profile acp` — no `name`, and `kind: "other"` for everything; only the input says what
  // the call is. This is the case that makes "always trust `kind`" impossible.
  // `bash` is also a TUI name (`runShell`); an agent that says `bash` needs no help.
  { agent: 'dsh', title: 'bash', kind: 'other', input: { command: 'ls', description: 'list' }, expect: 'bash' },
  { agent: 'dsh', title: 'read', kind: 'other', input: { file_path: '/etc/hostname' }, expect: 'read' },
  { agent: 'dsh', title: 'glob', kind: 'other', input: { pattern: '*.go' }, expect: 'glob' },

  // `pi-acp` — the "name" is the COMMAND ITSELF, so reading it as a category is hopeless.
  { agent: 'pi-acp', title: 'echo probe', kind: 'execute', input: undefined, expect: 'shell' },
  { agent: 'pi-acp', title: 'read', kind: 'read', input: { path: '/etc/hostname' }, expect: 'read' },
  { agent: 'pi-acp', title: 'write', kind: 'edit', input: { path: '/a.txt', content: 'hi' }, expect: 'write' },

  // `gemini --acp` — no name, a prose title, or an empty one.
  { agent: 'gemini --acp', title: 'echo probe', kind: 'execute', input: undefined, expect: 'shell' },
  { agent: 'gemini --acp', title: '', kind: 'read', input: { path: '/etc/hosts' }, expect: 'read' },
  { agent: 'gemini --acp', title: 'Writing to ../tmp/x', kind: 'edit', input: { path: '/tmp/x', content: 'y' }, expect: 'write' },

  // `agy acp` — a real `name`, but not the TUI's word for it.
  { agent: 'agy acp', title: 'echo probe ; ls', kind: 'execute', input: { command: 'echo probe' }, expect: 'shell' },

  // `codex-acp` — a shell tool mislabelled `kind: "read"`.
  { agent: 'codex-acp', title: 'grep subagent logs', kind: 'read', input: { command: 'grep x' }, expect: 'shell' },
] as const;

describe('every measured agent lands on a name the TUI renders', () => {
  for (const row of MEASURED) {
    it(`${row.agent}: ${JSON.stringify(row.title)} / ${row.kind} -> ${row.expect}`, () => {
      expect(inferToolName(row.title, row.kind, row.input)).toBe(row.expect);
    });
  }
});

describe('the inference does not read English into a tool name', () => {
  // Measured regression: `kind: "other"` plus a name containing `open` became `read`.
  it('keeps a name whose word only LOOKS like a category', () => {
    expect(inferToolName('echo-open', 'other', { n: 3 })).toBe('echo-open');
    expect(inferToolName('echo-ok', 'other', { n: 1 })).toBe('echo-ok');
  });

  it('keeps multi-word prose titles on the generic card when kind is other and input gives no clue', () => {
    expect(inferToolName('Create options widget for news summary', 'other', {})).toBe(
      'Create options widget for news summary',
    );
    expect(inferToolName('Search memory for favorite songs', 'other', {})).toBe(
      'Search memory for favorite songs',
    );
    expect(inferToolName('Read the release notes', 'other', {})).toBe('Read the release notes');
    expect(inferToolName('Run shell script', 'other', {})).toBe('Run shell script');
    expect(inferToolName('Write summary note', 'other', {})).toBe('Write summary note');
    expect(inferToolName('Cannot find files in cache', 'other', {})).toBe(
      'Cannot find files in cache',
    );
    expect(inferToolName('Explain how glob patterns work', 'other', {})).toBe(
      'Explain how glob patterns work',
    );
    expect(inferToolName('List files', 'other', {})).toBe('glob');
    expect(inferToolName('find  files', 'other', {})).toBe('glob');
    expect(inferToolName('find\tfiles', 'other', {})).toBe('glob');
  });

  it('requires a directional kind before inferring write from create or save', () => {
    expect(inferToolName('create_widget', 'other', {})).toBe('create_widget');
    expect(inferToolName('save_note', 'other', {})).toBe('save_note');
    expect(inferToolName('create_file', 'edit', {})).toBe('write');
    expect(inferToolName('save_file', 'edit', {})).toBe('write');
    expect(inferToolName('create_reader', 'edit', {})).toBe('write');
  });

  it('still infers explicit single-token tool identifiers under kind other', () => {
    expect(inferToolName('write_file', 'other', {})).toBe('write');
    expect(inferToolName('WriteFile', 'other', {})).toBe('write');
    expect(inferToolName('overwrite_file', 'other', {})).toBe('write');
    expect(inferToolName('exec_command', 'other', {})).toBe('shell');
    expect(inferToolName('read_file', 'other', {})).toBe('read');
  });

  it('leaves a tool that MANAGES other agents named as it is', () => {
    // These are not file/shell tools; the generic card is the right rendering.
    expect(inferToolName('list_agents', 'other', {})).toBe('list_agents');
    expect(inferToolName('send_message', 'other', {})).toBe('send_message');
    expect(inferToolName('job_list', 'other', {})).toBe('job_list');
    expect(inferToolName('subagent_manager', 'other', {})).toBe('subagent_manager');
  });

  it('does not mistake the argv of a tool for a shell command', () => {
    // `args` alone is an argument list passed to a tool, not the command line itself.
    expect(inferToolName('mytool', 'other', { args: ['-x'] })).toBe('mytool');
  });

  it('routes web search to websearch, never to grep', () => {
    // Measured across 15 live sessions: 15/15 `search_web` calls with `{ query }` were
    // misrouted to `<Grep>` and stuck on "Searching content…".
    expect(inferToolName('search_web', 'search', { query: 'opencode v2' })).toBe('websearch');
    expect(inferToolName('web_search', 'other', { Query: 'opencode v2' })).toBe('websearch');
    expect(inferToolName('search-web', 'search', {})).toBe('websearch');
    expect(inferToolName('Web Search', 'search', { query: 'opencode v2' })).toBe('websearch');
    expect(inferToolName('Search web', 'other', { query: 'opencode v2' })).toBe('websearch');
    expect(inferToolName('WebSearch', 'search', { query: 'rust tokio' })).toBe('websearch');
    // `kind: "fetch"` plus a query is web-search intent even when the name says nothing,
    // while `kind: "fetch"` with a URL stays `webfetch`.
    expect(inferToolName('lookup', 'fetch', { query: 'rust tokio' })).toBe('websearch');
    expect(inferToolName('lookup', 'fetch', { q: 'rust tokio' })).toBe('websearch');
    expect(inferToolName('lookup', 'fetch', { search_query: 'rust tokio' })).toBe('websearch');
    expect(inferToolName('open_page', 'fetch', { url: 'https://opencode.ai', query: 'q' })).toBe('webfetch');
  });

  it('routes file-finding tools to glob, never the dead list renderer', () => {
    // OpenCode v2's card table (message-parts.tsx) has no `list` renderer; a `list` name
    // falls through to <GenericTool>. `glob` is the file-finding card.
    expect(inferToolName('myfinder', 'search', { glob: '**/*.ts' })).toBe('glob');
    expect(inferToolName('myfinder', 'other', { Glob: '*.ts' })).toBe('glob');
    expect(inferToolName('Glob', 'other', { pattern: '**/*.go' })).toBe('glob');
    expect(inferToolName('ls', 'search', {})).toBe('glob');
    expect(inferToolName('list_files', 'search', {})).toBe('glob');
    expect(inferToolName('list_files', 'other', {})).toBe('glob');
    expect(inferToolName('find_files', 'search', {})).toBe('glob');
    expect(inferToolName('find_files', 'other', {})).toBe('glob');
    // An agent may omit `name` entirely; the fallback name is then the human title. The
    // title-based route must survive that: a glob call titled `Find files` (a SPACE,
    // not `find_files`) still has the grep shape `{pattern}`, so only the name tells them apart.
    expect(inferToolName('Find files', 'search', { pattern: '*.py' })).toBe('glob');
    expect(inferToolName('Find files', 'other', {})).toBe('glob');
  });

  it('keeps code/content search on grep', () => {
    expect(inferToolName('search_code', 'search', { query: 'TODO' })).toBe('grep');
    expect(inferToolName('search_files', 'other', { query: 'TODO', path: '/tmp' })).toBe('grep');
    expect(inferToolName('code_search', 'search', { query: 'x', path: '/src' })).toBe('grep');
    expect(inferToolName('mytool', 'search', { pattern: 'x', query: 'y' })).toBe('grep');
    expect(inferToolName('mytool', 'other', { file_pattern: '*.ts' })).toBe('grep');
  });

  it('routes patch tools to patch, the card that renders every metadata.files entry', () => {
    // `<Edit>` renders only `metadata.files[0]`; `<ApplyPatch>` renders all of them.
    // A multi-file patch must never land on `edit`.
    expect(inferToolName('apply_patch', 'edit', { path: '/a.ts', old_string: 'x', new_string: 'y' })).toBe('patch');
    expect(inferToolName('apply-patch', 'other', {})).toBe('patch');
    expect(inferToolName('Apply Patch', 'edit', { patch: '--- a\n+++ b' })).toBe('patch');
    // A plain single-file edit stays `edit`.
    expect(inferToolName('edit_file', 'edit', { path: '/a.ts', old_string: 'x', new_string: 'y' })).toBe('edit');
    expect(inferToolName('replace_in_file', 'edit', {})).toBe('edit');
  });

  it('classifies PascalCase input shapes regardless of prose title or generic kind', () => {
    expect(inferToolName('File src/a.py', 'edit', { Path: 'src/a.py', Content: 'print(1)\n' })).toBe('write');
    expect(inferToolName('File src/a.ts', 'other', { Path: 'src/a.ts', Target: 'a', Replacement: 'b' })).toBe('edit');
    expect(inferToolName('File src/a.ts', 'other', { Path: 'src/a.ts', StartLine: 1, EndLine: 10 })).toBe('read');
    expect(inferToolName('git status', 'other', { CommandLine: 'git status' })).toBe('shell');
  });

  it('infers todowrite from checklist-shaped inputs without hardcoding tool names', () => {
    expect(inferToolName('todowrite', 'other', { todos: [] })).toBe('todowrite');
    expect(
      inferToolName('custom_checklist', 'other', {
        steps: [{ title: 'Analyze', status: 'in_progress' }],
      }),
    ).toBe('todowrite');
    expect(
      inferToolName('custom_planner', 'other', {
        explanation: 'next',
        plan: [{ step: 'Build', status: 'pending' }],
      }),
    ).toBe('todowrite');
    expect(
      inferToolName('progress_tool', 'other', {
        Entries: [{ Content: 'Ship', Status: 'done' }],
      }),
    ).toBe('todowrite');
  });

  it('does not falsely infer todowrite from non-checklist inputs', () => {
    expect(inferToolName('mytool', 'other', { plan: 'write tests' })).toBe('mytool');
    expect(inferToolName('mytool', 'other', { steps: 5 })).toBe('mytool');
    expect(inferToolName('mytool', 'other', { steps: [] })).toBe('mytool');
    expect(inferToolName('mytool', 'other', { steps: ['a', 'b'] })).toBe('mytool');
    expect(
      inferToolName('mytool', 'other', {
        steps: [{ title: 'HTTP step', status: 'ok_200' }],
      }),
    ).toBe('mytool');
    expect(
      inferToolName('mytool', 'other', {
        entries: [{ title: 'Missing status' }],
      }),
    ).toBe('mytool');
  });
});
