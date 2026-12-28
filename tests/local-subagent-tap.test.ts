import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { CLIENT_CAPABILITIES } from '../src/acp/capabilities.js';
import { BridgeServer } from '../src/server.js';
import type { ChildSessionEvent } from '../src/subagent-sessions.js';
import { LocalSubagentTap, resolveAgyAppDataDir } from '../src/local-subagent-tap.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const tempDirs: string[] = [];
const taps: LocalSubagentTap[] = [];
const servers: BridgeServer[] = [];

function makeTempDir(prefix = 'oac-local-tap-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function transcriptPath(appDataDir: string, uuid: string): string {
  const logsDir = join(appDataDir, 'brain', uuid, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  return join(logsDir, 'transcript.jsonl');
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(predicate()).toBe(true);
}

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  while (taps.length) taps.pop()?.close();
  while (tempDirs.length) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function openSse(url: string): {
  events: Array<{ type: string; data: unknown }>;
  ready: Promise<void>;
  until: (predicate: (events: Array<{ type: string; data: unknown }>) => boolean, timeoutMs?: number) => Promise<void>;
  close: () => void;
} {
  const events: Array<{ type: string; data: unknown }> = [];
  const waiters: Array<() => void> = [];
  let buffer = '';
  let incomingRes: IncomingMessage | undefined;
  let markReady = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const req = httpGet(`${url}/api/event`, (res) => {
    incomingRes = res;
    markReady();
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n\n');
      while (idx >= 0) {
        const frame = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
        if (dataLine) {
          try {
            events.push(JSON.parse(dataLine.slice(6)) as { type: string; data: unknown });
          } catch {
            /* ignore split */
          }
        }
        for (const wake of waiters.splice(0)) wake();
        idx = buffer.indexOf('\n\n');
      }
    });
  });
  req.on('error', () => {});
  return {
    events,
    ready,
    async until(predicate, timeoutMs = 8000) {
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
      expect(predicate(events)).toBe(true);
    },
    close() {
      req.destroy();
      incomingRes?.destroy();
    },
  };
}

describe('resolveAgyAppDataDir', () => {
  it('defaults to ~/.gemini/antigravity-cli and honors --app-data-dir / --app_data_dir', () => {
    expect(resolveAgyAppDataDir([])).toBe(join(homedir(), '.gemini', 'antigravity-cli'));
    expect(resolveAgyAppDataDir(['acp', '--app-data-dir', '/tmp/a'])).toBe('/tmp/a');
    expect(resolveAgyAppDataDir(['acp', '--app-data-dir=/tmp/b'])).toBe('/tmp/b');
    expect(resolveAgyAppDataDir(['acp', '--app_data_dir', '/tmp/c'])).toBe('/tmp/c');
    expect(resolveAgyAppDataDir(['acp', '--app_data_dir=/tmp/d'])).toBe('/tmp/d');
  });
});

describe('LocalSubagentTap', () => {
  it('tails owned child transcript.jsonl with partial writes, double-encoded args, positional GENERIC outputs, and ignores unrelated senders', async () => {
    const appDataDir = makeTempDir();
    const parentUuid = '6961abad-30e0-4a1f-b31d-e64899504b81';
    const childUuid = '6937eb8e-94eb-4505-96de-87096a1a9615';
    const foreignParentUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const foreignChildUuid = '11111111-2222-4333-8444-555555555555';
    const rootTranscriptUuid = '22222222-3333-4444-8555-666666666666';

    const emitted: Array<{ rootAcpSessionId: string; event: ChildSessionEvent }> = [];
    const tap = new LocalSubagentTap({
      appDataDir,
      pollIntervalMs: 30,
      onChildEvent: (rootAcpSessionId, event) => emitted.push({ rootAcpSessionId, event }),
    });
    taps.push(tap);
    tap.registerParent(parentUuid);

    // Unrelated foreign child and root USER_INPUT transcript must be completely ignored.
    writeFileSync(
      transcriptPath(appDataDir, foreignChildUuid),
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T22:29:36Z sender=${foreignParentUuid} priority=MESSAGE_PRIORITY_HIGH content=Ignore me\n</SYSTEM_MESSAGE>`,
      }) + '\n',
    );
    writeFileSync(
      transcriptPath(appDataDir, rootTranscriptUuid),
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>\nhello\n</USER_REQUEST>',
      }) + '\n',
    );

    const childFile = transcriptPath(appDataDir, childUuid);
    const step0 = JSON.stringify({
      step_index: 0,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      created_at: '2026-12-04T22:29:36Z',
      content: `The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T22:29:36Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Inspect SOUL.md\n</SYSTEM_MESSAGE>`,
    });
    // Simulate a partial line write before newline arrives.
    writeFileSync(childFile, step0.slice(0, 60));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(emitted).toHaveLength(0);

    appendFileSync(childFile, step0.slice(60) + '\n');
    await waitFor(() => emitted.some((e) => e.event.type === 'status' && e.event.status === 'running'));
    expect(emitted[0]).toMatchObject({
      rootAcpSessionId: parentUuid,
      event: {
        rootSessionId: parentUuid,
        childSessionId: childUuid,
        parentSessionId: parentUuid,
        depth: 1,
        prompt: 'Inspect SOUL.md',
        type: 'status',
        status: 'running',
      },
    });

    const step1 = JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      thinking: 'Reading SOUL.md and checking git status',
      tool_calls: [
        {
          name: 'read_file',
          args: {
            Path: '"/home/poppyer/ai_workspace/SOUL.md"',
            StartLine: '1',
            EndLine: '15',
          },
        },
        {
          name: 'run_command',
          args: {
            CommandLine: '"git status -sb"',
            WaitMsBeforeAsync: '5000',
          },
        },
      ],
    });
    const step2 = JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      content:
        'Created At: 2026-12-04T14:29:38-08:00\nCompleted At: 2026-12-04T14:29:38-08:00\nCreated At: 2026-12-04T14:29:38-08:00\nCompleted At: 2026-12-04T14:29:38-08:00\nShowing lines 1-15 of 91\n# SOUL.md',
    });
    const step3 = JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      status: 'DONE',
      content:
        'Created At: 2026-12-04T14:29:39-08:00\nCompleted At: 2026-12-04T14:29:39-08:00\nCommand exited with code 0.\n## main',
    });
    const step4 = JSON.stringify({
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'Done inspecting.',
    });
    appendFileSync(childFile, [step1, step2, step3, step4].join('\n') + '\n');

    await waitFor(() => emitted.some((e) => e.event.type === 'status' && e.event.status === 'completed'));

    const childEvents = emitted.filter((e) => e.event.childSessionId === childUuid).map((e) => e.event);
    expect(emitted.every((e) => e.event.childSessionId === childUuid)).toBe(true);

    const thought = childEvents.find((e) => e.update?.sessionUpdate === 'agent_thought_chunk');
    expect(thought?.update).toMatchObject({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'Reading SOUL.md and checking git status' },
    });

    const toolCalls = childEvents.filter((e) => e.update?.sessionUpdate === 'tool_call');
    expect(toolCalls).toHaveLength(2);
    expect(toolCalls[0]?.update).toMatchObject({
      sessionUpdate: 'tool_call',
      toolCallId: `${childUuid}:step:1:0`,
      name: 'read_file',
      title: 'read_file',
      status: 'in_progress',
      rawInput: {
        Path: '/home/poppyer/ai_workspace/SOUL.md',
        StartLine: 1,
        EndLine: 15,
      },
    });
    expect(toolCalls[1]?.update).toMatchObject({
      sessionUpdate: 'tool_call',
      toolCallId: `${childUuid}:step:1:1`,
      name: 'run_command',
      rawInput: {
        CommandLine: 'git status -sb',
        WaitMsBeforeAsync: 5000,
      },
    });

    const toolResults = childEvents.filter((e) => e.update?.sessionUpdate === 'tool_call_update');
    expect(toolResults).toHaveLength(2);
    expect(toolResults[0]?.update).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: `${childUuid}:step:1:0`,
      status: 'completed',
      content: [{ type: 'text', text: 'Showing lines 1-15 of 91\n# SOUL.md' }],
    });
    expect(toolResults[1]?.update).toMatchObject({
      sessionUpdate: 'tool_call_update',
      toolCallId: `${childUuid}:step:1:1`,
      status: 'completed',
      content: [{ type: 'text', text: 'Command exited with code 0.\n## main' }],
    });

    const msgChunk = childEvents.find((e) => e.update?.sessionUpdate === 'agent_message_chunk');
    expect(msgChunk?.update).toMatchObject({
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Done inspecting.' },
    });
  });

  it('supports depth >= 2 nested children, send_message wakeup re-activation, parent cancel, and close()', async () => {
    const appDataDir = makeTempDir();
    const rootUuid = '6961abad-30e0-4a1f-b31d-e64899504b81';
    const childUuid = '6937eb8e-94eb-4505-96de-87096a1a9615';
    const grandchildUuid = '77777777-8888-4999-8aaa-bbbbbbbbbbbb';

    const emitted: Array<{ rootAcpSessionId: string; event: ChildSessionEvent }> = [];
    const tap = new LocalSubagentTap({
      appDataDir,
      pollIntervalMs: 30,
      onChildEvent: (rootAcpSessionId, event) => emitted.push({ rootAcpSessionId, event }),
    });
    taps.push(tap);
    tap.registerParent(rootUuid);

    const childFile = transcriptPath(appDataDir, childUuid);
    const grandchildFile = transcriptPath(appDataDir, grandchildUuid);
    writeFileSync(
      childFile,
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T22:29:36Z sender=${rootUuid} priority=MESSAGE_PRIORITY_HIGH content=Delegate grandchild\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Finished step 1.',
        }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      grandchildFile,
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T22:29:37Z sender=${childUuid} priority=MESSAGE_PRIORITY_HIGH content=Leaf task\n</SYSTEM_MESSAGE>`,
      }) + '\n',
    );

    await waitFor(
      () =>
        emitted.some((e) => e.event.childSessionId === childUuid && e.event.status === 'completed') &&
        emitted.some((e) => e.event.childSessionId === grandchildUuid && e.event.status === 'running'),
    );

    const grandchildAttach = emitted.find((e) => e.event.childSessionId === grandchildUuid);
    expect(grandchildAttach).toMatchObject({
      rootAcpSessionId: rootUuid,
      event: {
        rootSessionId: rootUuid,
        childSessionId: grandchildUuid,
        parentSessionId: childUuid,
        depth: 2,
        prompt: 'Leaf task',
        type: 'status',
        status: 'running',
      },
    });

    // Wake up the completed child via a new SYSTEM_MESSAGE from root.
    appendFileSync(
      childFile,
      JSON.stringify({
        step_index: 2,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T22:30:00Z sender=${rootUuid} priority=MESSAGE_PRIORITY_HIGH content=Follow up\n</SYSTEM_MESSAGE>`,
      }) + '\n',
    );
    await waitFor(
      () =>
        emitted.filter(
          (e) => e.event.childSessionId === childUuid && e.event.type === 'status' && e.event.status === 'running',
        ).length >= 2,
    );

    // Cancelling parent marks both running child and running grandchild interrupted,
    // and suppresses stale late PLANNER_RESPONSE lines from that cancelled turn.
    tap.markParentCancelled(rootUuid);
    const interruptedIds = emitted
      .filter((e) => e.event.type === 'status' && e.event.status === 'interrupted')
      .map((e) => e.event.childSessionId);
    expect(interruptedIds).toContain(childUuid);
    expect(interruptedIds).toContain(grandchildUuid);

    const countBeforeLate = emitted.length;
    appendFileSync(
      grandchildFile,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Stale late output after cancel',
      }) + '\n',
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(emitted.length).toBe(countBeforeLate);

    // Closing releases watchers and stops further emission.
    tap.close();
    appendFileSync(
      childFile,
      JSON.stringify({
        step_index: 3,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T22:31:00Z sender=${rootUuid} priority=MESSAGE_PRIORITY_HIGH content=After close\n</SYSTEM_MESSAGE>`,
      }) + '\n',
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(emitted.length).toBe(countBeforeLate);
  });

  it('preserves split multi-byte UTF-8 across EOF, resets pendingTools per PLANNER_RESPONSE, and attaches pre-existing dirs on late registerParent', async () => {
    const appDataDir = makeTempDir();
    const otherParentUuid = '88888888-1111-4222-8333-444444444444';
    const lateParentUuid = '99999999-1111-4222-8333-444444444444';
    const childUuid = 'dddddddd-1111-4222-8333-444444444444';

    const emitted: Array<{ rootAcpSessionId: string; event: ChildSessionEvent }> = [];
    const tap = new LocalSubagentTap({
      appDataDir,
      pollIntervalMs: 30,
      onChildEvent: (rootAcpSessionId, event) => emitted.push({ rootAcpSessionId, event }),
    });
    taps.push(tap);
    // Register a different parent first so discoverNewChildren() caches childUuid as foreign.
    tap.registerParent(otherParentUuid);

    const childFile = transcriptPath(appDataDir, childUuid);
    const step0 =
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T22:29:36Z sender=${lateParentUuid} priority=MESSAGE_PRIORITY_HIGH content=UTF8 check\n</SYSTEM_MESSAGE>`,
      }) + '\n';
    const utf8Step =
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        thinking: 'Check 中文 🚀 boundaries',
        tool_calls: [{ name: 'read_file', args: { Path: '"a.txt"' } }],
      }) + '\n';
    const utf8Bytes = Buffer.from(utf8Step, 'utf8');
    // Split directly inside a multi-byte UTF-8 sequence (middle of '中' or '🚀').
    const splitAt = utf8Step.indexOf('中文') + 1;
    const rawPrefix = Buffer.concat([Buffer.from(step0, 'utf8'), utf8Bytes.subarray(0, splitAt)]);
    writeFileSync(childFile, rawPrefix);

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(emitted).toHaveLength(0);

    // Late registerParent must clear cached foreign entry and attach cleanly.
    tap.registerParent(lateParentUuid);
    await waitFor(() => emitted.some((e) => e.event.childSessionId === childUuid && e.event.status === 'running'));

    // Append remaining UTF-8 bytes plus step 2 (unpaired tool_call) and step 3 (paired GENERIC).
    const step2 =
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"echo second"' } }],
      }) + '\n';
    const step3 =
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: 'SECOND_OK',
      }) + '\n';
    appendFileSync(childFile, Buffer.concat([utf8Bytes.subarray(splitAt), Buffer.from(step2 + step3, 'utf8')]));

    await waitFor(() =>
      emitted.some(
        (e) =>
          e.event.update?.sessionUpdate === 'tool_call_update' &&
          e.event.update?.['toolCallId'] === `${childUuid}:step:2:0`,
      ),
    );

    const thought = emitted.find((e) => e.event.update?.sessionUpdate === 'agent_thought_chunk');
    expect((thought?.event.update?.['content'] as { text?: string })?.text).toBe('Check 中文 🚀 boundaries');
    // Step 3 GENERIC paired with step 2's tool_call (not step 1's unfulfilled read_file).
    const pairedUpdate = emitted.find((e) => e.event.update?.sessionUpdate === 'tool_call_update');
    expect(pairedUpdate?.event.update).toMatchObject({
      toolCallId: `${childUuid}:step:2:0`,
      status: 'completed',
      content: [{ type: 'text', text: 'SECOND_OK' }],
    });
  });

  it('skips stale pre-existing and oversized non-system headers, while keeping large SYSTEM_MESSAGE prompts and hinted send_message revivals', async () => {
    const appDataDir = makeTempDir();
    const parentUuid = '11111111-1111-4111-8111-111111111111';
    const staleChildUuid = '22222222-2222-4222-8222-222222222222';
    const oversizedNonSystemUuid = '33333333-3333-4333-8333-333333333333';
    const largeSystemChildUuid = '44444444-4444-4444-8444-444444444444';

    const staleFile = transcriptPath(appDataDir, staleChildUuid);
    writeFileSync(
      staleFile,
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Old task\n</SYSTEM_MESSAGE>`,
      }) + '\n',
    );
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(staleFile, oldTime, oldTime);

    const oversizedFile = transcriptPath(appDataDir, oversizedNonSystemUuid);
    writeFileSync(oversizedFile, '{"type":"USER_MESSAGE","content":"' + 'x'.repeat(80 * 1024));

    const largeSystemFile = transcriptPath(appDataDir, largeSystemChildUuid);
    writeFileSync(
      largeSystemFile,
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=${'L'.repeat(80 * 1024)}\n</SYSTEM_MESSAGE>`,
      }) + '\n',
    );

    const events: ChildSessionEvent[] = [];
    const tap = new LocalSubagentTap({
      appDataDir,
      pollIntervalMs: 25,
      minMtimeMs: Date.now() - 5_000,
      onChildEvent: (_root, event) => events.push(event),
    });
    taps.push(tap);
    tap.registerParent(parentUuid);

    await waitFor(() => events.some((e) => e.childSessionId === largeSystemChildUuid && e.status === 'running'));
    expect(events.some((e) => e.childSessionId === staleChildUuid)).toBe(false);
    expect(events.some((e) => e.childSessionId === oversizedNonSystemUuid)).toBe(false);
    const internals = tap as unknown as {
      ignoredStaleDirs: Set<string>;
      ignoredNonSystemDirs: Set<string>;
    };
    expect(internals.ignoredStaleDirs.has(staleChildUuid)).toBe(true);
    expect(internals.ignoredNonSystemDirs.has(oversizedNonSystemUuid)).toBe(true);

    // Waking a stale pre-existing child via send_message hint clears its stale cache and attaches it.
    tap.registerParent(parentUuid, staleChildUuid);
    await waitFor(() => events.some((e) => e.childSessionId === staleChildUuid && e.status === 'running'));
  });

  it('scans bounded leading SYSTEM_MESSAGE lines for swarm workers without blacklisting EOF after sender=system', async () => {
    const appDataDir = makeTempDir();
    const parentUuid = '6961abad-30e0-4a1f-b31d-e64899504b81';
    const swarmChildUuid = '941d23b9-d23d-4e6d-b109-56dbe7130ce6';
    const nonSystemAfterLine1Uuid = '55555555-5555-4555-8555-555555555555';
    const tooManySystemLinesUuid = '66666666-6666-4666-8666-666666666666';

    const emitted: Array<{ rootAcpSessionId: string; event: ChildSessionEvent }> = [];
    const tap = new LocalSubagentTap({
      appDataDir,
      pollIntervalMs: 25,
      onChildEvent: (rootAcpSessionId, event) => emitted.push({ rootAcpSessionId, event }),
    });
    taps.push(tap);
    tap.registerParent(parentUuid);

    // Line 1 has sender=system (swarm board notification) and line 2 is non-SYSTEM_MESSAGE -> blacklisted.
    writeFileSync(
      transcriptPath(appDataDir, nonSystemAfterLine1Uuid),
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T07:00:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #1\n</SYSTEM_MESSAGE>',
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'Not a child assignment',
        }),
      ].join('\n') + '\n',
    );

    // More than 5 consecutive SYSTEM_MESSAGE lines without a UUID sender -> blacklisted.
    writeFileSync(
      transcriptPath(appDataDir, tooManySystemLinesUuid),
      Array.from({ length: 6 }, (_, i) =>
        JSON.stringify({
          step_index: i,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T07:00:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] msg #${i}\n</SYSTEM_MESSAGE>`,
        }),
      ).join('\n') + '\n',
    );

    // Swarm worker initially only has line 1 (sender=system) at EOF: must wait, NOT blacklist.
    const swarmFile = transcriptPath(appDataDir, swarmChildUuid);
    const line1 = JSON.stringify({
      step_index: 0,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content:
        'The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T07:00:00Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #1\n</SYSTEM_MESSAGE>',
    });
    writeFileSync(swarmFile, line1 + '\n');

    const internals = tap as unknown as { ignoredNonSystemDirs: Set<string> };
    await waitFor(
      () =>
        internals.ignoredNonSystemDirs.has(nonSystemAfterLine1Uuid) &&
        internals.ignoredNonSystemDirs.has(tooManySystemLinesUuid),
    );
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(internals.ignoredNonSystemDirs.has(swarmChildUuid)).toBe(false);
    expect(emitted.some((e) => e.event.childSessionId === swarmChildUuid)).toBe(false);

    // Now line 2 (sender=<parentUuid>) and line 3 (PLANNER_RESPONSE) arrive.
    const line2 = JSON.stringify({
      step_index: 1,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-16T07:00:01Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment (recorded on the board as #1 for @t01-scanner):\n\nScan src/ directory\n</SYSTEM_MESSAGE>`,
    });
    const line3 = JSON.stringify({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'Swarm worker finished scanning.',
    });
    appendFileSync(swarmFile, line2 + '\n' + line3 + '\n');

    await waitFor(() =>
      emitted.some((e) => e.event.childSessionId === swarmChildUuid && e.event.type === 'status' && e.event.status === 'completed'),
    );

    const swarmEvents = emitted.filter((e) => e.event.childSessionId === swarmChildUuid).map((e) => e.event);
    expect(swarmEvents[0]).toMatchObject({
      rootSessionId: parentUuid,
      childSessionId: swarmChildUuid,
      parentSessionId: parentUuid,
      depth: 1,
      type: 'status',
      status: 'running',
      prompt: 'You have just started. Your assignment (recorded on the board as #1 for @t01-scanner):\n\nScan src/ directory',
    });
    expect(
      swarmEvents.some(
        (e) =>
          e.update?.sessionUpdate === 'agent_message_chunk' &&
          (e.update?.['content'] as { text?: string })?.text === 'Swarm worker finished scanning.',
      ),
    ).toBe(true);
  });

  it('caches stale UUID dirs without transcript.jsonl and stops polling once idle', async () => {
    const appDataDir = makeTempDir();
    const parentUuid = '6961abad-30e0-4a1f-b31d-e64899504b81';
    const staleEmptyUuid = '33333333-4444-4555-8666-777777777777';
    const childUuid = '44444444-5555-4666-8777-888888888888';

    const staleDir = join(appDataDir, 'brain', staleEmptyUuid);
    mkdirSync(staleDir, { recursive: true });
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(staleDir, oldTime, oldTime);

    const childFile = transcriptPath(appDataDir, childUuid);
    writeFileSync(
      childFile,
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Quick job\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: 'All done.',
        }),
      ].join('\n') + '\n',
    );

    const events: ChildSessionEvent[] = [];
    const tap = new LocalSubagentTap({
      appDataDir,
      pollIntervalMs: 25,
      minMtimeMs: Date.now() - 5_000,
      onChildEvent: (_root, event) => events.push(event),
    });
    taps.push(tap);
    tap.registerParent(parentUuid);

    await waitFor(() => events.some((e) => e.childSessionId === childUuid && e.status === 'completed'));

    const internals = tap as unknown as {
      ignoredStaleDirs: Set<string>;
      pollTimer: ReturnType<typeof setInterval> | null;
    };
    expect(internals.ignoredStaleDirs.has(staleEmptyUuid)).toBe(true);
    await waitFor(() => internals.pollTimer === null);
  });

  it('tails updates and wakes completed children via fs.watch without relying on polling', async () => {
    const appDataDir = makeTempDir();
    const brainDir = join(appDataDir, 'brain');
    mkdirSync(brainDir, { recursive: true });

    const parentUuid = '6961abad-30e0-4a1f-b31d-e64899504b81';
    const childUuid = '55555555-6666-4777-8888-999999999999';

    // Huge pollIntervalMs (60s) proves fs.watch drives discovery, tailing, and wakeup.
    const events: ChildSessionEvent[] = [];
    const tap = new LocalSubagentTap({
      appDataDir,
      pollIntervalMs: 60_000,
      onChildEvent: (_root, event) => events.push(event),
    });
    taps.push(tap);
    tap.registerParent(parentUuid);

    const childFile = transcriptPath(appDataDir, childUuid);
    writeFileSync(
      childFile,
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Watch me\n</SYSTEM_MESSAGE>`,
      }) + '\n',
    );
    await waitFor(() => events.some((e) => e.childSessionId === childUuid && e.status === 'running'), 2000);

    appendFileSync(
      childFile,
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'First turn done.',
      }) + '\n',
    );
    await waitFor(() => events.some((e) => e.childSessionId === childUuid && e.status === 'completed'), 2000);

    // Wake up completed child via appendFileSync while pollIntervalMs is 60s.
    appendFileSync(
      childFile,
      JSON.stringify({
        step_index: 2,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Wake via inotify\n</SYSTEM_MESSAGE>`,
      }) + '\n',
    );
    await waitFor(
      () =>
        events.filter((e) => e.childSessionId === childUuid && e.type === 'status' && e.status === 'running')
          .length >= 2,
      2000,
    );
  });

  it('discovers a child whose transcript.jsonl appears after its brain/<uuid> dir is created', async () => {
    const appDataDir = makeTempDir();
    const brainDir = join(appDataDir, 'brain');
    mkdirSync(brainDir, { recursive: true });

    const parentUuid = '6961abad-30e0-4a1f-b31d-e64899504b81';
    const delayedUuid = '66666666-7777-4888-8999-aaaaaaaaaaaa';

    const events: ChildSessionEvent[] = [];
    const tap = new LocalSubagentTap({
      appDataDir,
      pollIntervalMs: 25,
      onChildEvent: (_root, event) => events.push(event),
    });
    taps.push(tap);
    tap.registerParent(parentUuid);

    mkdirSync(join(brainDir, delayedUuid), { recursive: true });
    await new Promise((resolve) => setTimeout(resolve, 60));
    writeFileSync(
      transcriptPath(appDataDir, delayedUuid),
      JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `<SYSTEM_MESSAGE>\n[Message] sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Delayed arrival\n</SYSTEM_MESSAGE>`,
      }) + '\n',
    );
    await waitFor(() => events.some((e) => e.childSessionId === delayedUuid && e.status === 'running'), 2000);
  });

  it('accumulates per-turn PLANNER_RESPONSE token usage and last-step context occupancy, and resets across wake-ups without double-counting', async () => {
    const appDataDir = makeTempDir();
    const parentUuid = '12121212-3434-4565-8787-909090909090';
    const childUuid = '34343434-5656-4787-8909-121212121212';
    const emitted: ChildSessionEvent[] = [];
    const tap = new LocalSubagentTap({
      appDataDir,
      pollIntervalMs: 25,
      onChildEvent: (_root, event) => emitted.push(event),
    });
    taps.push(tap);
    tap.registerParent(parentUuid);

    const file = transcriptPath(appDataDir, childUuid);
    writeFileSync(
      file,
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T19:00:00Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Turn 1\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 1000,
          cache_read_tokens: 0,
          output_tokens: 200,
          tool_calls: [{ name: 'read_file', args: { Path: '"README.md"' } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'ok',
        }),
        // Include malformed token fields on step 3 to confirm they are ignored safely.
        JSON.stringify({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: -5,
          cache_read_tokens: 'bad',
          output_tokens: Number.NaN,
          tool_calls: [{ name: 'read_file', args: { Path: '"package.json"' } }],
        }),
        JSON.stringify({
          step_index: 4,
          source: 'MODEL',
          type: 'GENERIC',
          status: 'DONE',
          content: 'ok',
        }),
        JSON.stringify({
          step_index: 5,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 300,
          cache_read_tokens: 1200,
          output_tokens: 100,
          content: 'TURN_1_DONE',
        }),
      ].join('\n') + '\n',
    );

    await waitFor(() => emitted.some((e) => e.type === 'status' && e.status === 'completed'));
    const turn1Done = emitted.find((e) => e.type === 'status' && e.status === 'completed');
    expect(turn1Done?.turnUsage).toEqual({
      inputTokens: 1300,
      outputTokens: 300,
      cachedReadTokens: 1200,
    });
    // Last step single-call context occupancy: 300 + 1200 + 100 = 1600 (not cumulative 2800).
    expect(turn1Done?.lastContextTokens).toBe(1600);

    // Wake the same child for Turn 2 via SYSTEM_MESSAGE.
    appendFileSync(
      file,
      [
        JSON.stringify({
          step_index: 6,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T19:01:00Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Turn 2\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 7,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 500,
          cache_read_tokens: 1600,
          output_tokens: 50,
          content: 'TURN_2_DONE',
        }),
      ].join('\n') + '\n',
    );

    await waitFor(() => emitted.filter((e) => e.type === 'status' && e.status === 'completed').length === 2);
    const turn2Done = emitted.filter((e) => e.type === 'status' && e.status === 'completed')[1];
    expect(turn2Done?.turnUsage).toEqual({
      inputTokens: 500,
      outputTokens: 50,
      cachedReadTokens: 1600,
    });
    expect(turn2Done?.lastContextTokens).toBe(2150);
  });

  it('flushes partial turnUsage on failed and interrupted tapped children', async () => {
    const appDataDir = makeTempDir();
    const parentUuid = 'abababab-1212-4343-8585-cdcdcdcdcdcd';
    const failChild = 'efefefef-1212-4343-8585-010101010101';
    const interruptChild = 'dededede-1212-4343-8585-020202020202';
    const emitted: ChildSessionEvent[] = [];
    const tap = new LocalSubagentTap({
      appDataDir,
      pollIntervalMs: 25,
      onChildEvent: (_root, event) => emitted.push(event),
    });
    taps.push(tap);
    tap.registerParent(parentUuid);

    writeFileSync(
      transcriptPath(appDataDir, failChild),
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T19:02:00Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Fail run\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'ERROR',
          input_tokens: 400,
          cache_read_tokens: 100,
          output_tokens: 25,
        }),
      ].join('\n') + '\n',
    );
    writeFileSync(
      transcriptPath(appDataDir, interruptChild),
      [
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T19:02:00Z sender=${parentUuid} priority=MESSAGE_PRIORITY_HIGH content=Interrupt run\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 700,
          cache_read_tokens: 200,
          output_tokens: 80,
          tool_calls: [{ name: 'run_command', args: { CommandLine: '"sleep 60"' } }],
        }),
      ].join('\n') + '\n',
    );

    await waitFor(
      () =>
        emitted.some((e) => e.childSessionId === failChild && e.status === 'failed') &&
        emitted.some((e) => e.childSessionId === interruptChild && e.type === 'update'),
    );
    tap.markChildInterrupted(interruptChild);

    const failedEvent = emitted.find((e) => e.childSessionId === failChild && e.status === 'failed');
    expect(failedEvent?.turnUsage).toEqual({
      inputTokens: 400,
      outputTokens: 25,
      cachedReadTokens: 100,
    });
    expect(failedEvent?.lastContextTokens).toBe(525);

    const interruptedEvent = emitted.find((e) => e.childSessionId === interruptChild && e.status === 'interrupted');
    expect(interruptedEvent?.turnUsage).toEqual({
      inputTokens: 700,
      outputTokens: 80,
      cachedReadTokens: 200,
    });
    expect(interruptedEvent?.lastContextTokens).toBe(980);
  });
});

describe('BridgeServer + LocalSubagentTap integration', () => {
  it('projects tapped children into SubagentsTab & rich tool cards, enforces readOnlyTap, and guards wire safety', async () => {
    const appDataDir = makeTempDir();
    const methodLog = join(makeTempDir(), 'acp-methods.jsonl');
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT, '--app-data-dir', appDataDir],
      directory: process.cwd(),
      port: 0,
      localSubagentTap: true,
      localSubagentTapPollMs: 30,
      env: {
        FAKE_ACP_LOCAL_TAP_DIR: appDataDir,
        FAKE_ACP_LOCAL_TAP_STAYS_RUNNING: '1',
        FAKE_ACP_LOG_METHODS: methodLog,
        FAKE_ACP_REPLY: 'PARENT_TAP_DONE',
      },
      onLog: () => {},
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;

    const stream = openSse(url);
    await stream.ready;
    try {
      const createRes = await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const parentSession = ((await createRes.json()) as { data: { id: string } }).data;
      const parentId = parentSession.id;

      await fetch(`${url}/api/session/${parentId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parts: [{ type: 'text', text: 'run tapped subagents' }] }),
      });

      await stream.until(
        (evts) =>
          evts.some(
            (e) =>
              e.type === 'session.execution.succeeded' &&
              (e.data as { sessionID?: string }).sessionID !== parentId,
          ) &&
          evts.some(
            (e) =>
              e.type === 'session.execution.started' &&
              (e.data as { sessionID?: string }).sessionID !== parentId,
          ),
      );

      // Wait until both child sessions appear under GET /api/session?parentID=...
      let children: Array<{ id: string; title: string; acpSessionId?: string }> = [];
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const listRes = await fetch(`${url}/api/session?parentID=${parentId}`);
        children = ((await listRes.json()) as { data: Array<{ id: string; title: string; acpSessionId?: string }> }).data;
        if (children.length === 2) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(children).toHaveLength(2);

      const completedChild = children.find((c) => c.acpSessionId === 'aaaaaaaa-1111-4222-8333-444444444444');
      const runningChild = children.find((c) => c.acpSessionId === 'bbbbbbbb-1111-4222-8333-444444444444');
      expect(completedChild).toBeDefined();
      expect(runningChild).toBeDefined();

      // Parent <Subagent> cards carry metadata.sessionID pointing to the tapped child sessions.
      const parentMsgsRes = await fetch(`${url}/api/session/${parentId}/message`);
      const parentMsgs = ((await parentMsgsRes.json()) as { data: Array<{ content: Array<Record<string, unknown>> }> }).data;
      const taskParts = parentMsgs
        .flatMap((m) => m.content ?? [])
        .filter((p) => p.type === 'tool' && p.name === 'task');
      expect(taskParts).toHaveLength(2);
      const linkedIds = taskParts.map((p) => ((p.state as Record<string, unknown>)?.metadata as Record<string, unknown>)?.sessionID);
      expect(linkedIds).toContain(completedChild!.id);
      expect(linkedIds).toContain(runningChild!.id);

      // Child transcript carries reasoning + normalized read/edit/shell cards + final text.
      const childMsgsRes = await fetch(`${url}/api/session/${completedChild!.id}/message`);
      expect(childMsgsRes.status).toBe(200);
      const childMsgs = ((await childMsgsRes.json()) as { data: Array<{ content: Array<Record<string, unknown>> }> }).data;
      const childParts = childMsgs.flatMap((m) => m.content ?? []);
      const toolNames = childParts.filter((p) => p.type === 'tool').map((p) => p.name);
      expect(toolNames).toEqual(expect.arrayContaining(['read', 'edit', 'shell']));
      expect(childParts.some((p) => p.type === 'reasoning')).toBe(true);
      expect(childParts.some((p) => p.type === 'text' && String(p.text).includes('TAP_CHILD_DONE'))).toBe(true);

      // readOnlyTap blocks /prompt (409), /command (400), /shell (400) locally without sending to ACP.
      expect(
        (
          await fetch(`${url}/api/session/${completedChild!.id}/prompt`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ parts: [{ type: 'text', text: 'steer' }] }),
          })
        ).status,
      ).toBe(409);
      expect(
        (
          await fetch(`${url}/api/session/${completedChild!.id}/command`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'status', text: '' }),
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await fetch(`${url}/api/session/${completedChild!.id}/shell`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ command: 'echo hi' }),
          })
        ).status,
      ).toBe(400);

      // Idle child interrupt must NOT send session/cancel over ACP.
      const idleIntRes = await fetch(`${url}/api/session/${completedChild!.id}/interrupt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(await idleIntRes.json()).toMatchObject({ interrupted: false });

      // Running child interrupt sends session/cancel once for that child UUID.
      const runIntRes = await fetch(`${url}/api/session/${runningChild!.id}/interrupt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(await runIntRes.json()).toMatchObject({ interrupted: true });

      await new Promise((r) => setTimeout(r, 60));
      const rpcCalls = readFileSync(methodLog, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { method: string; params: { sessionId?: string } | null });

      const tappedIds = new Set([completedChild!.acpSessionId, runningChild!.acpSessionId]);
      const forbiddenOnTapped = rpcCalls.filter(
        (c) =>
          tappedIds.has(c.params?.sessionId) &&
          ['session/load', 'session/resume', 'session/prompt', 'session/set_mode', 'session/set_model', 'session/set_config_option', 'session/delete'].includes(c.method),
      );
      expect(forbiddenOnTapped).toEqual([]);

      const cancelsOnTapped = rpcCalls.filter(
        (c) => c.method === 'session/cancel' && tappedIds.has(c.params?.sessionId),
      );
      expect(cancelsOnTapped).toHaveLength(1);
      expect(cancelsOnTapped[0]?.params?.sessionId).toBe(runningChild!.acpSessionId);

      // Never mutates CLIENT_CAPABILITIES sent on the wire.
      const initCall = rpcCalls.find((c) => c.method === 'initialize') as
        | { params?: { clientCapabilities?: Record<string, unknown> } }
        | undefined;
      expect(initCall?.params?.clientCapabilities).toEqual(CLIENT_CAPABILITIES);
    } finally {
      stream.close();
    }
  });

  it('defers LocalSubagentTap until a subagent tool call arrives and propagates parent cancel & DELETE cleanup', async () => {
    const appDataDir = makeTempDir();
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT, '--app-data-dir', appDataDir],
      directory: process.cwd(),
      port: 0,
      continueMode: true,
      localSubagentTap: true,
      localSubagentTapPollMs: 30,
      env: {
        FAKE_ACP_CAPS_LIST_SESSIONS: '1',
        FAKE_ACP_UUID_SESSIONS: '1',
        FAKE_ACP_HANG: '1',
        FAKE_ACP_HANG_SUBAGENT: '1',
      },
      onLog: () => {},
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;

    // Calling GET /api/session in continueMode triggers discoverAgentSessions() without opening a live session.
    const listRes = await fetch(`${url}/api/session`);
    expect(listRes.status).toBe(200);
    const internals = server as unknown as {
      localTap: (LocalSubagentTap & { ownedParents: Set<string> }) | null;
      acpRecords: Map<string, { session: { id: string } }>;
    };
    expect(internals.localTap).toBeNull();

    // Even after waitForCatalog() + session/new, localTap remains inactive until a subagent is triggered.
    await server.waitForCatalog(4000);
    expect(internals.localTap).toBeNull();

    const stream = openSse(url);
    await stream.ready;
    try {
      const createRes = await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const parentId = ((await createRes.json()) as { data: { id: string } }).data.id;
      expect(internals.localTap).toBeNull();

      await fetch(`${url}/api/session/${parentId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parts: [{ type: 'text', text: 'hang while child runs' }] }),
      });

      await waitFor(() => (internals.localTap?.ownedParents.size ?? 0) === 1);
      const [parentAcpId] = [...internals.localTap!.ownedParents];
      const childUuid = 'cccccccc-1111-4222-8333-444444444444';
      writeFileSync(
        transcriptPath(appDataDir, childUuid),
        JSON.stringify({
          step_index: 0,
          source: 'SYSTEM',
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T22:29:36Z sender=${parentAcpId} priority=MESSAGE_PRIORITY_HIGH content=Still running\n</SYSTEM_MESSAGE>`,
        }) + '\n',
      );

      await stream.until((evts) => evts.some((e) => e.type === 'session.execution.started'));

      // Parent interrupt cancels parent and marks still-running tapped child interrupted.
      await fetch(`${url}/api/session/${parentId}/interrupt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      await stream.until((evts) => evts.some((e) => e.type === 'session.execution.interrupted'));

      // DELETE /api/session/:parentId unregisters parent from localTap cleanly.
      const delRes = await fetch(`${url}/api/session/${parentId}`, { method: 'DELETE' });
      expect(delRes.status).toBe(204);
      expect(internals.localTap?.ownedParents.size).toBe(0);
    } finally {
      stream.close();
    }
  });

  it('promotes parallel swarm(action: "add") workers to Subagent cards bound by exact conversation_id, keeps management swarm calls generic, and projects into SubagentsTab', async () => {
    const appDataDir = makeTempDir();
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT, '--app-data-dir', appDataDir],
      directory: process.cwd(),
      port: 0,
      localSubagentTap: true,
      localSubagentTapPollMs: 25,
      env: {
        FAKE_ACP_LOCAL_TAP_DIR: appDataDir,
        FAKE_ACP_LOCAL_TAP_SWARM: '1',
        FAKE_ACP_REPLY: 'SWARM_COORDINATOR_DONE',
      },
      onLog: () => {},
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;

    const stream = openSse(url);
    await stream.ready;
    try {
      const createRes = await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const parentId = ((await createRes.json()) as { data: { id: string } }).data.id;

      await fetch(`${url}/api/session/${parentId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parts: [{ type: 'text', text: '/swarm audit repo' }] }),
      });

      const swarmChild1 = '941d23b9-d23d-4e6d-b109-56dbe7130ce6';
      const swarmChild2 = '841d23b9-d23d-4e6d-b109-56dbe7130ce7';

      let children: Array<{ id: string; title: string; acpSessionId?: string }> = [];
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const listRes = await fetch(`${url}/api/session?parentID=${parentId}`);
        children = ((await listRes.json()) as { data: Array<{ id: string; title: string; acpSessionId?: string }> }).data;
        if (children.length === 2 && children.every((c) => c.title !== 'Subagent')) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(children).toHaveLength(2);
      const child1 = children.find((c) => c.acpSessionId === swarmChild1);
      const child2 = children.find((c) => c.acpSessionId === swarmChild2);
      expect(child1).toMatchObject({ title: 't01-scanner', acpSessionId: swarmChild1 });
      expect(child2).toMatchObject({ title: 't02-tester', acpSessionId: swarmChild2 });

      // Wait until both child transcripts have finished emitting their final message.
      await stream.until(
        (evts) =>
          evts.filter(
            (e) =>
              e.type === 'session.execution.succeeded' &&
              ((e.data as { sessionID?: string }).sessionID === child1!.id ||
                (e.data as { sessionID?: string }).sessionID === child2!.id),
          ).length >= 2,
      );

      const parentMsgsRes = await fetch(`${url}/api/session/${parentId}/message`);
      const parentMsgs = ((await parentMsgsRes.json()) as { data: Array<{ content: Array<Record<string, unknown>> }> }).data;
      const allTools = parentMsgs.flatMap((m) => m.content ?? []).filter((p) => p.type === 'tool');

      // Only swarm(action: "add") promoted to 'task'; title/status stay generic 'swarm'.
      const taskParts = allTools.filter((p) => p.name === 'task');
      const genericSwarmParts = allTools.filter((p) => p.name === 'swarm');
      expect(taskParts).toHaveLength(2);
      expect(genericSwarmParts).toHaveLength(2);

      const card1 = taskParts.find((p) => ((p.state as Record<string, unknown>)?.input as Record<string, unknown>)?.name === 't01-scanner');
      const card2 = taskParts.find((p) => ((p.state as Record<string, unknown>)?.input as Record<string, unknown>)?.name === 't02-tester');
      expect(((card1?.state as Record<string, unknown>)?.metadata as Record<string, unknown>)).toMatchObject({
        sessionID: child1!.id,
        subagent: swarmChild1,
        status: 'completed',
      });
      expect(((card2?.state as Record<string, unknown>)?.metadata as Record<string, unknown>)).toMatchObject({
        sessionID: child2!.id,
        subagent: swarmChild2,
        status: 'completed',
      });

      const child1Msgs = ((await (await fetch(`${url}/api/session/${child1!.id}/message`)).json()) as {
        data: Array<{ content: Array<Record<string, unknown>> }>;
      }).data;
      const child2Msgs = ((await (await fetch(`${url}/api/session/${child2!.id}/message`)).json()) as {
        data: Array<{ content: Array<Record<string, unknown>> }>;
      }).data;
      expect(child1Msgs.flatMap((m) => m.content ?? []).some((p) => p.type === 'text' && String(p.text).includes('SWARM_WORKER_1_DONE'))).toBe(true);
      expect(child2Msgs.flatMap((m) => m.content ?? []).some((p) => p.type === 'text' && String(p.text).includes('SWARM_WORKER_2_DONE'))).toBe(true);
    } finally {
      stream.close();
    }
  });

  it('publishes tapped child billing totals, single-step context tokens, and native.acp.turnTokens across turns and interrupts', async () => {
    const appDataDir = makeTempDir();
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT, '--app-data-dir', appDataDir],
      directory: process.cwd(),
      port: 0,
      localSubagentTap: true,
      localSubagentTapPollMs: 25,
      env: {
        FAKE_ACP_UUID_SESSIONS: '1',
        FAKE_ACP_HANG: '1',
        FAKE_ACP_HANG_SUBAGENT: '1',
      },
      onLog: () => {},
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;

    const stream = openSse(url);
    await stream.ready;
    try {
      const createRes = await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      const parentId = ((await createRes.json()) as { data: { id: string } }).data.id;

      await fetch(`${url}/api/session/${parentId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parts: [{ type: 'text', text: 'spawn child for token tracking' }] }),
      });

      const internals = server as unknown as {
        localTap: (LocalSubagentTap & { ownedParents: Set<string> }) | null;
      };
      await waitFor(() => (internals.localTap?.ownedParents.size ?? 0) === 1);
      const [parentAcpId] = [...internals.localTap!.ownedParents];

      const childUuid = '77777777-1111-4222-8333-444444444444';
      const interruptedChildUuid = '88888888-1111-4222-8333-444444444444';
      const childFile = transcriptPath(appDataDir, childUuid);
      writeFileSync(
        childFile,
        [
          JSON.stringify({
            step_index: 0,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T19:05:00Z sender=${parentAcpId} priority=MESSAGE_PRIORITY_HIGH content=Turn 1\n</SYSTEM_MESSAGE>`,
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            input_tokens: 1000,
            cache_read_tokens: 0,
            output_tokens: 200,
            tool_calls: [{ name: 'read_file', args: { Path: '"README.md"' } }],
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            status: 'DONE',
            content: 'ok',
          }),
          JSON.stringify({
            step_index: 3,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            input_tokens: 300,
            cache_read_tokens: 1200,
            output_tokens: 100,
            content: 'TURN_1_COMPLETE',
          }),
        ].join('\n') + '\n',
      );
      writeFileSync(
        transcriptPath(appDataDir, interruptedChildUuid),
        [
          JSON.stringify({
            step_index: 0,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T19:05:00Z sender=${parentAcpId} priority=MESSAGE_PRIORITY_HIGH content=Long task\n</SYSTEM_MESSAGE>`,
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            input_tokens: 600,
            cache_read_tokens: 300,
            output_tokens: 50,
            tool_calls: [{ name: 'run_command', args: { CommandLine: '"sleep 60"' } }],
          }),
        ].join('\n') + '\n',
      );

      let children: Array<{ id: string; acpSessionId?: string }> = [];
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const listRes = await fetch(`${url}/api/session?parentID=${parentId}`);
        children = ((await listRes.json()) as { data: Array<{ id: string; acpSessionId?: string }> }).data;
        if (children.length === 2) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const child = children.find((c) => c.acpSessionId === childUuid)!;
      const interruptedChild = children.find((c) => c.acpSessionId === interruptedChildUuid)!;
      expect(child).toBeDefined();
      expect(interruptedChild).toBeDefined();

      // Wait for Turn 1 completion and for the second child's tool call to arrive.
      await stream.until(
        (evts) =>
          evts.some(
            (e) =>
              e.type === 'session.execution.succeeded' &&
              (e.data as { sessionID?: string }).sessionID === child.id,
          ) &&
          evts.some(
            (e) =>
              e.type === 'session.tool.input.started' &&
              (e.data as { sessionID?: string }).sessionID === interruptedChild.id,
          ),
      );

      // Session aggregate matches cumulative Turn 1 billing (never overwritten with single-step context).
      const childAfterT1 = ((await (await fetch(`${url}/api/session/${child.id}`)).json()) as {
        data: { tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } };
      }).data;
      expect(childAfterT1.tokens).toEqual({
        input: 1300,
        output: 300,
        reasoning: 0,
        cache: { read: 1200, write: 0 },
      });

      const stepEndedT1 = stream.events.find(
        (e) => e.type === 'session.step.ended' && (e.data as { sessionID?: string }).sessionID === child.id,
      )?.data as {
        tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
        native?: { acp?: { turnTokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } } };
      };
      expect(stepEndedT1.tokens).toEqual({
        input: 1600,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      });
      expect(stepEndedT1.native?.acp?.turnTokens).toEqual({
        input: 1300,
        output: 300,
        reasoning: 0,
        cache: { read: 1200, write: 0 },
      });

      // Projected history matches the live step payload.
      const msgsT1 = ((await (await fetch(`${url}/api/session/${child.id}/message`)).json()) as {
        data: Array<{
          tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
          native?: { acp?: { turnTokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } } };
        }>;
      }).data;
      expect(msgsT1[0]?.tokens).toEqual(stepEndedT1.tokens);
      expect(msgsT1[0]?.native?.acp?.turnTokens).toEqual(stepEndedT1.native?.acp?.turnTokens);

      // Wake the same child for Turn 2 and confirm cumulative session totals add Turn 2 without double-counting Turn 1.
      appendFileSync(
        childFile,
        [
          JSON.stringify({
            step_index: 4,
            source: 'SYSTEM',
            type: 'SYSTEM_MESSAGE',
            status: 'DONE',
            content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-28T19:06:00Z sender=${parentAcpId} priority=MESSAGE_PRIORITY_HIGH content=Turn 2\n</SYSTEM_MESSAGE>`,
          }),
          JSON.stringify({
            step_index: 5,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            input_tokens: 500,
            cache_read_tokens: 1600,
            output_tokens: 50,
            content: 'TURN_2_COMPLETE',
          }),
        ].join('\n') + '\n',
      );
      await stream.until(
        (evts) =>
          evts.filter(
            (e) =>
              e.type === 'session.execution.succeeded' &&
              (e.data as { sessionID?: string }).sessionID === child.id,
          ).length >= 2,
      );

      const childAfterT2 = ((await (await fetch(`${url}/api/session/${child.id}`)).json()) as {
        data: { tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } };
      }).data;
      expect(childAfterT2.tokens).toEqual({
        input: 1800,
        output: 350,
        reasoning: 0,
        cache: { read: 2800, write: 0 },
      });

      const stepEndedT2 = stream.events.filter(
        (e) => e.type === 'session.step.ended' && (e.data as { sessionID?: string }).sessionID === child.id,
      )[1]?.data as {
        tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } };
        native?: { acp?: { turnTokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } } };
      };
      expect(stepEndedT2.tokens).toEqual({
        input: 2150,
        output: 0,
        reasoning: 0,
        cache: { read: 0, write: 0 },
      });
      expect(stepEndedT2.native?.acp?.turnTokens).toEqual({
        input: 500,
        output: 50,
        reasoning: 0,
        cache: { read: 1600, write: 0 },
      });

      // Interrupting the second child flushes its partial turn usage onto session totals and step.ended.
      const intRes = await fetch(`${url}/api/session/${interruptedChild.id}/interrupt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      expect(await intRes.json()).toMatchObject({ interrupted: true });
      const interruptedData = ((await (await fetch(`${url}/api/session/${interruptedChild.id}`)).json()) as {
        data: { tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } };
      }).data;
      expect(interruptedData.tokens).toEqual({
        input: 600,
        output: 50,
        reasoning: 0,
        cache: { read: 300, write: 0 },
      });
    } finally {
      stream.close();
    }
  });
});
