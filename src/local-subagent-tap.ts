/**
 * Fork-only passive `O_RDONLY` tailer for Antigravity (`agy`) local subagent
 * `transcript.jsonl` files under `${appDataDir}/brain/<childUuid>/.system_generated/logs/`.
 *
 * Strictly read-only local plain-text file observation: never reads `.pb` state,
 * auth/settings files, `acp-server-*.log`, or internal Language Server ports, and
 * never sends `session/load`, `session/resume`, or `session/prompt` for tapped UUIDs.
 */

import {
  constants,
  existsSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import type { ChildSessionEvent, ChildTurnUsage } from './subagent-sessions.js';

const DEFAULT_POLL_INTERVAL_MS = 200;
const PENDING_DIR_TTL_MS = 60_000;
const READ_CHUNK_BYTES = 64 * 1024;
const SYSTEM_HEADER_PEEK_BYTES = 64 * 1024;
const MAX_SYSTEM_HEADER_BYTES = 2 * 1024 * 1024;
const MAX_SYSTEM_HEADER_LINES = 5;
const DEFAULT_MTIME_SLACK_MS = 5_000;
const DISCOVERY_CONCURRENCY = 16;
const UUID_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SYSTEM_MESSAGE_TYPE_RE = /"type"\s*:\s*"SYSTEM_MESSAGE"/;
const SENDER_RE = /\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;
const MESSAGE_CONTENT_RE = /\bpriority=[^\s]+\s+content=([\s\S]*?)(?:\r?\n<\/SYSTEM_MESSAGE>|$)/;
const LEADING_TIMESTAMPS_RE = /^(?:(?:Created|Completed) At: [^\n]*\r?\n)+/;

export interface LocalSubagentTapOptions {
  appDataDir?: string;
  pollIntervalMs?: number;
  /** Bridge start timestamp (ms); defaults to `Date.now()`. Used to derive `minMtimeMs` with slack. */
  startedAtMs?: number;
  /** Ignore historical `transcript.jsonl` files whose `mtimeMs` is older than this cutoff. */
  minMtimeMs?: number;
  onChildEvent: (rootAcpSessionId: string, event: ChildSessionEvent) => void;
  onLog?: (line: string) => void;
}

interface RawToolCall {
  name?: unknown;
  args?: unknown;
}

interface TranscriptLine {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  status?: unknown;
  thinking?: unknown;
  content?: unknown;
  tool_calls?: unknown;
  input_tokens?: unknown;
  cache_read_tokens?: unknown;
  output_tokens?: unknown;
}

interface PendingTool {
  toolCallId: string;
  name: string;
}

interface TappedChild {
  childUuid: string;
  parentUuid: string;
  rootUuid: string;
  depth: number;
  filePath: string;
  offset: number;
  decoder: StringDecoder;
  partialLine: string;
  pendingTools: PendingTool[];
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  watcher: FSWatcher | null;
  turnUsage?: ChildTurnUsage;
  lastContextTokens?: number;
}

function readTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

interface CandidateFile {
  uuid: string;
  filePath: string;
  senderUuid: string;
  prompt?: string;
  afterHeaderOffset: number;
}

/** Resolve Antigravity `--app-data-dir` / `--app_data_dir` from agent args, else `~/.gemini/antigravity-cli`. */
export function resolveAgyAppDataDir(args: readonly string[] = []): string {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if ((arg === '--app-data-dir' || arg === '--app_data_dir') && typeof args[i + 1] === 'string') {
      return args[i + 1]!;
    }
    if (arg.startsWith('--app-data-dir=')) {
      return arg.slice('--app-data-dir='.length);
    }
    if (arg.startsWith('--app_data_dir=')) {
      return arg.slice('--app_data_dir='.length);
    }
  }
  return join(homedir(), '.gemini', 'antigravity-cli');
}

function decodeToolArgs(rawArgs: unknown): Record<string, unknown> {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return {};
  const decoded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawArgs as Record<string, unknown>)) {
    if (typeof value === 'string') {
      try {
        decoded[key] = JSON.parse(value);
      } catch {
        decoded[key] = value;
      }
    } else {
      decoded[key] = value;
    }
  }
  return decoded;
}

function parseSystemMessage(content: unknown): { sender?: string; prompt?: string } {
  if (typeof content !== 'string') return {};
  const senderMatch = SENDER_RE.exec(content);
  if (!senderMatch) return {};
  const contentMatch = MESSAGE_CONTENT_RE.exec(content);
  const prompt = contentMatch?.[1]?.trim();
  return {
    sender: senderMatch[1],
    ...(prompt ? { prompt } : {}),
  };
}

/** Read bytes `[offset, size)` strictly via `O_RDONLY`, returning new byte offset. */
async function readFileChunks(
  filePath: string,
  offset: number,
  onChunk: (chunk: Buffer) => boolean | void,
  maxBytes?: number,
): Promise<number> {
  let fh: Awaited<ReturnType<typeof open>> | undefined;
  let pos = offset;
  try {
    fh = await open(filePath, constants.O_RDONLY);
    const fileStat = await fh.stat();
    if (fileStat.size <= offset) return offset;
    const remaining = maxBytes !== undefined ? Math.min(fileStat.size - offset, maxBytes) : fileStat.size - offset;
    let total = 0;
    while (total < remaining) {
      const len = Math.min(READ_CHUNK_BYTES, remaining - total);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      if (bytesRead <= 0) break;
      const slice = bytesRead === len ? buf : buf.subarray(0, bytesRead);
      pos += bytesRead;
      total += bytesRead;
      if (onChunk(slice) === false) break;
    }
    return pos;
  } catch {
    return pos;
  } finally {
    if (fh !== undefined) {
      try {
        await fh.close();
      } catch {
        /* ignore close errors */
      }
    }
  }
}

type HeaderLineResult =
  | { status: 'ok'; line: string; nextOffset: number }
  | { status: 'incomplete' }
  | { status: 'non_system' };

/**
 * Read one `\n`-terminated line starting at `offset`, within `maxBytes`.
 * Aborts after the first `SYSTEM_HEADER_PEEK_BYTES` (64 KB) if the prefix does not look like
 * a `SYSTEM_MESSAGE` header, while allowing legitimate large `SYSTEM_MESSAGE` prompts up to
 * `MAX_SYSTEM_HEADER_BYTES` (2 MB).
 */
async function readHeaderLine(filePath: string, offset: number, maxBytes: number): Promise<HeaderLineResult> {
  const chunks: Buffer[] = [];
  let total = 0;
  let nlOffset: number | undefined;
  let verifiedSystemHeader = false;
  let rejectedNonSystem = false;
  await readFileChunks(
    filePath,
    offset,
    (chunk) => {
      const nl = chunk.indexOf(0x0a);
      if (nl >= 0) {
        chunks.push(chunk.subarray(0, nl));
        nlOffset = offset + total + nl + 1;
        return false;
      }
      chunks.push(Buffer.from(chunk));
      total += chunk.length;
      if (!verifiedSystemHeader && total >= SYSTEM_HEADER_PEEK_BYTES) {
        const prefix = Buffer.concat(chunks).toString('utf8');
        if (!SYSTEM_MESSAGE_TYPE_RE.test(prefix)) {
          rejectedNonSystem = true;
          return false;
        }
        verifiedSystemHeader = true;
      }
      return true;
    },
    maxBytes,
  );
  if (rejectedNonSystem) return { status: 'non_system' };
  if (nlOffset === undefined) {
    return total >= maxBytes ? { status: 'non_system' } : { status: 'incomplete' };
  }
  return {
    status: 'ok',
    line: Buffer.concat(chunks).toString('utf8').trim(),
    nextOffset: nlOffset,
  };
}

export class LocalSubagentTap {
  private readonly appDataDir: string;
  private readonly brainDir: string;
  private readonly pollIntervalMs: number;
  private readonly minMtimeMs: number;
  private readonly onChildEvent: (rootAcpSessionId: string, event: ChildSessionEvent) => void;
  private readonly onLog: (line: string) => void;

  private readonly ownedParents = new Set<string>();
  private readonly tapped = new Map<string, TappedChild>();
  private readonly ignoredNonSystemDirs = new Set<string>();
  private readonly ignoredStaleDirs = new Set<string>();
  private readonly hintedChildDirs = new Set<string>();
  private readonly cachedForeignSenders = new Map<string, string>();
  private readonly pendingDirs = new Map<string, number>();
  private readonly dirtyChildren = new Set<string>();
  private watcher: FSWatcher | null = null;
  private watchingBrainDir = false;
  private discoveryDirty = true;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private scanning = false;
  private rescanRequested = false;
  private closed = false;

  constructor(options: LocalSubagentTapOptions) {
    this.appDataDir = options.appDataDir ?? resolveAgyAppDataDir();
    this.brainDir = join(this.appDataDir, 'brain');
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.minMtimeMs = options.minMtimeMs ?? (options.startedAtMs ?? Date.now()) - DEFAULT_MTIME_SLACK_MS;
    this.onChildEvent = options.onChildEvent;
    this.onLog = options.onLog ?? (() => {});
  }

  registerParent(acpSessionId: string, hintChildUuid?: string): void {
    if (this.closed || !acpSessionId) return;
    const isNewParent = !this.ownedParents.has(acpSessionId);
    if (isNewParent) {
      this.ownedParents.add(acpSessionId);
      for (const [uuid, sender] of this.cachedForeignSenders) {
        if (sender === acpSessionId) this.cachedForeignSenders.delete(uuid);
      }
    }
    const validHint = hintChildUuid && UUID_DIR_RE.test(hintChildUuid) ? hintChildUuid : undefined;
    if (validHint) {
      this.hintedChildDirs.add(validHint);
      this.ignoredStaleDirs.delete(validHint);
      this.cachedForeignSenders.delete(validHint);
      this.pendingDirs.delete(validHint);
    }
    if (!isNewParent && !validHint) return;
    this.discoveryDirty = true;
    this.ensureWatching();
    this.triggerScan();
  }

  unregisterParent(acpSessionId: string): void {
    this.ownedParents.delete(acpSessionId);
    for (const [childUuid, child] of this.tapped) {
      if (child.rootUuid === acpSessionId) {
        child.watcher?.close();
        child.watcher = null;
        this.dirtyChildren.delete(childUuid);
        this.tapped.delete(childUuid);
      }
    }
    if (this.ownedParents.size === 0) {
      this.stopWatching();
    } else {
      this.syncPollTimer();
    }
  }

  markParentCancelled(rootAcpSessionId: string): void {
    for (const child of this.tapped.values()) {
      if (child.rootUuid === rootAcpSessionId && child.status === 'running') {
        this.emitStatus(child, 'interrupted');
      }
    }
  }

  markChildInterrupted(childAcpSessionId: string): void {
    const child = this.tapped.get(childAcpSessionId);
    if (child && child.status === 'running') {
      this.emitStatus(child, 'interrupted');
    }
  }

  close(): void {
    this.closed = true;
    this.rescanRequested = false;
    this.stopWatching();
    for (const child of this.tapped.values()) {
      child.watcher?.close();
      child.watcher = null;
    }
    this.ownedParents.clear();
    this.tapped.clear();
    this.ignoredNonSystemDirs.clear();
    this.ignoredStaleDirs.clear();
    this.hintedChildDirs.clear();
    this.cachedForeignSenders.clear();
    this.pendingDirs.clear();
    this.dirtyChildren.clear();
  }

  private ensureWatching(): void {
    if (this.closed || this.ownedParents.size === 0) return;
    this.refreshFsWatcher();
    this.syncPollTimer();
  }

  private needsChildPolling(child: TappedChild): boolean {
    return child.status === 'running' || !child.watcher;
  }

  private needsPollTimer(): boolean {
    if (this.closed || this.ownedParents.size === 0) return false;
    if (!this.watchingBrainDir) return true;
    if (this.pendingDirs.size > 0) return true;
    for (const child of this.tapped.values()) {
      if (this.needsChildPolling(child)) return true;
    }
    return false;
  }

  private syncPollTimer(): void {
    if (this.needsPollTimer()) {
      if (!this.pollTimer) {
        this.pollTimer = setInterval(() => this.triggerScan(), this.pollIntervalMs);
        this.pollTimer.unref?.();
      }
    } else if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private refreshFsWatcher(): void {
    if (this.closed || this.ownedParents.size === 0) return;
    if (this.watcher && this.watchingBrainDir) return;
    const target = existsSync(this.brainDir) ? this.brainDir : existsSync(this.appDataDir) ? this.appDataDir : undefined;
    if (!target) return;
    const isBrain = target === this.brainDir;
    if (this.watcher && !isBrain) return;
    this.watcher?.close();
    this.watcher = null;
    try {
      this.watcher = watch(target, () => {
        if (!this.closed) {
          if (!this.watchingBrainDir && existsSync(this.brainDir)) {
            this.refreshFsWatcher();
          }
          this.discoveryDirty = true;
          this.triggerScan();
        }
      });
      this.watchingBrainDir = isBrain;
      if (isBrain) this.discoveryDirty = true;
      this.watcher.on('error', () => {
        this.watcher?.close();
        this.watcher = null;
        this.watchingBrainDir = false;
        this.discoveryDirty = true;
        this.syncPollTimer();
      });
    } catch {
      this.watcher = null;
      this.watchingBrainDir = false;
    }
  }

  private attachChildWatcher(child: TappedChild): void {
    child.watcher?.close();
    child.watcher = null;
    if (this.closed) return;
    try {
      const watcher = watch(child.filePath, (eventType) => {
        if (this.closed) return;
        if (eventType === 'rename' && child.watcher === watcher) {
          this.attachChildWatcher(child);
          this.syncPollTimer();
        }
        this.dirtyChildren.add(child.childUuid);
        this.triggerScan();
      });
      watcher.on('error', () => {
        watcher.close();
        if (child.watcher === watcher) {
          child.watcher = null;
          this.syncPollTimer();
        }
      });
      child.watcher = watcher;
    } catch {
      child.watcher = null;
    }
  }

  private stopWatching(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
      this.watchingBrainDir = false;
    }
  }

  private triggerScan(): void {
    if (this.closed || this.ownedParents.size === 0) return;
    if (this.scanning) {
      this.rescanRequested = true;
      return;
    }
    void this.scan();
  }

  private async scan(): Promise<void> {
    if (this.closed || this.scanning || this.ownedParents.size === 0) return;
    this.scanning = true;
    try {
      do {
        this.rescanRequested = false;
        this.refreshFsWatcher();
        if (this.discoveryDirty || !this.watchingBrainDir) {
          this.discoveryDirty = false;
          await this.discoverNewChildren();
        } else if (this.pendingDirs.size > 0) {
          await this.discoverNewChildren([...this.pendingDirs.keys()]);
        }
        if (this.closed) return;

        const childrenToTail = new Set<TappedChild>();
        for (const uuid of this.dirtyChildren) {
          const child = this.tapped.get(uuid);
          if (child) childrenToTail.add(child);
        }
        this.dirtyChildren.clear();
        for (const child of this.tapped.values()) {
          if (this.needsChildPolling(child)) {
            childrenToTail.add(child);
          }
        }
        for (const child of childrenToTail) {
          if (this.closed) return;
          await this.tailChild(child);
        }
      } while (this.rescanRequested && !this.closed && this.ownedParents.size > 0);
    } finally {
      this.scanning = false;
      this.syncPollTimer();
    }
  }

  private markStaleDir(uuid: string): void {
    this.pendingDirs.delete(uuid);
    this.hintedChildDirs.delete(uuid);
    this.ignoredStaleDirs.add(uuid);
  }

  private trackPendingDir(uuid: string): void {
    const now = Date.now();
    const firstSeen = this.pendingDirs.get(uuid) ?? now;
    if (now - firstSeen >= PENDING_DIR_TTL_MS) {
      this.markStaleDir(uuid);
      return;
    }
    this.pendingDirs.set(uuid, firstSeen);
  }

  private async inspectCandidate(uuid: string): Promise<CandidateFile | undefined> {
    const filePath = join(this.brainDir, uuid, '.system_generated', 'logs', 'transcript.jsonl');
    const isHinted = this.hintedChildDirs.has(uuid);
    let fileStat;
    try {
      fileStat = await stat(filePath);
    } catch {
      let dirStat;
      try {
        dirStat = await stat(join(this.brainDir, uuid));
      } catch {
        this.pendingDirs.delete(uuid);
        return undefined;
      }
      if (dirStat.mtimeMs < this.minMtimeMs && !isHinted) {
        this.markStaleDir(uuid);
        return undefined;
      }
      this.trackPendingDir(uuid);
      return undefined;
    }
    if (fileStat.mtimeMs < this.minMtimeMs && !isHinted) {
      this.markStaleDir(uuid);
      return undefined;
    }

    let offset = 0;
    for (let lineIndex = 0; lineIndex < MAX_SYSTEM_HEADER_LINES; lineIndex += 1) {
      const remainingBytes = MAX_SYSTEM_HEADER_BYTES - offset;
      if (remainingBytes <= 0) break;
      const next = await readHeaderLine(filePath, offset, remainingBytes);
      if (next.status === 'incomplete') {
        this.trackPendingDir(uuid);
        return undefined; // Wait until the line finishes writing (bounded by PENDING_DIR_TTL_MS).
      }
      if (next.status === 'non_system') break;

      let header: TranscriptLine;
      try {
        header = JSON.parse(next.line) as TranscriptLine;
      } catch {
        break;
      }
      if (header.type !== 'SYSTEM_MESSAGE') break;
      const parsed = parseSystemMessage(header.content);
      if (parsed.sender) {
        this.pendingDirs.delete(uuid);
        return {
          uuid,
          filePath,
          senderUuid: parsed.sender,
          ...(parsed.prompt ? { prompt: parsed.prompt } : {}),
          afterHeaderOffset: next.nextOffset,
        };
      }
      offset = next.nextOffset;
    }

    this.pendingDirs.delete(uuid);
    this.ignoredNonSystemDirs.add(uuid);
    return undefined;
  }

  private async discoverNewChildren(subset?: string[]): Promise<void> {
    let entries: string[];
    if (subset) {
      entries = subset;
    } else {
      try {
        entries = await readdir(this.brainDir);
      } catch {
        return;
      }
    }
    if (this.closed) return;

    const toInspect = entries.filter(
      (uuid) =>
        UUID_DIR_RE.test(uuid) &&
        !this.tapped.has(uuid) &&
        !this.ignoredNonSystemDirs.has(uuid) &&
        !this.ignoredStaleDirs.has(uuid) &&
        !this.cachedForeignSenders.has(uuid),
    );

    const candidates: CandidateFile[] = [];
    for (let i = 0; i < toInspect.length; i += DISCOVERY_CONCURRENCY) {
      if (this.closed) return;
      const batch = toInspect.slice(i, i + DISCOVERY_CONCURRENCY);
      const results = await Promise.all(batch.map((uuid) => this.inspectCandidate(uuid)));
      for (const candidate of results) {
        if (candidate) candidates.push(candidate);
      }
    }
    if (this.closed) return;

    // Resolve parent->child lineage iteratively so depth >= 2 children attach cleanly
    // even if readdir yields the grandchild before its parent.
    let progress = true;
    while (progress && candidates.length > 0) {
      progress = false;
      for (let i = candidates.length - 1; i >= 0; i -= 1) {
        const candidate = candidates[i]!;
        const lineage = this.resolveLineage(candidate.senderUuid);
        if (!lineage) continue;

        candidates.splice(i, 1);
        progress = true;
        const child: TappedChild = {
          childUuid: candidate.uuid,
          parentUuid: candidate.senderUuid,
          rootUuid: lineage.rootUuid,
          depth: lineage.depth,
          filePath: candidate.filePath,
          offset: candidate.afterHeaderOffset,
          decoder: new StringDecoder('utf8'),
          partialLine: '',
          pendingTools: [],
          status: 'running',
          watcher: null,
        };
        this.tapped.set(candidate.uuid, child);
        this.attachChildWatcher(child);
        this.onLog(
          `[bridge] local tap attached child=${candidate.uuid} parent=${candidate.senderUuid} root=${lineage.rootUuid} depth=${lineage.depth}`,
        );
        this.onChildEvent(child.rootUuid, {
          rootSessionId: child.rootUuid,
          childSessionId: child.childUuid,
          parentSessionId: child.parentUuid,
          depth: child.depth,
          ...(candidate.prompt ? { prompt: candidate.prompt } : {}),
          type: 'status',
          status: 'running',
        });
        await this.tailChild(child);
      }
    }

    // Cache foreign sender UUIDs so unrelated dirs are not re-opened unless that sender registers later.
    for (const foreign of candidates) {
      this.cachedForeignSenders.set(foreign.uuid, foreign.senderUuid);
    }
  }

  private resolveLineage(senderUuid: string): { rootUuid: string; depth: number } | undefined {
    if (this.ownedParents.has(senderUuid)) {
      return { rootUuid: senderUuid, depth: 1 };
    }
    const parentChild = this.tapped.get(senderUuid);
    if (parentChild) {
      return { rootUuid: parentChild.rootUuid, depth: parentChild.depth + 1 };
    }
    return undefined;
  }

  private async tailChild(child: TappedChild): Promise<void> {
    let text = '';
    child.offset = await readFileChunks(child.filePath, child.offset, (chunk) => {
      text += child.decoder.write(chunk);
    });
    if (this.closed) return;
    if (text) this.consumeText(child, text);
  }

  private consumeText(child: TappedChild, chunk: string): void {
    const combined = child.partialLine + chunk;
    const lines = combined.split('\n');
    child.partialLine = lines.pop() ?? '';
    for (const raw of lines) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      let entry: TranscriptLine;
      try {
        entry = JSON.parse(trimmed) as TranscriptLine;
      } catch {
        continue;
      }
      this.handleTranscriptLine(child, entry);
    }
  }

  private handleTranscriptLine(child: TappedChild, entry: TranscriptLine): void {
    if (entry.type === 'SYSTEM_MESSAGE') {
      const parsed = parseSystemMessage(entry.content);
      if (parsed.sender && this.resolveLineage(parsed.sender) && child.status !== 'running') {
        this.emitStatus(child, 'running', parsed.prompt);
      }
      return;
    }

    if (entry.type === 'PLANNER_RESPONSE') {
      if (child.status === 'interrupted') return;
      if (child.status !== 'running') {
        this.emitStatus(child, 'running');
      }
      this.accumulateTurnUsage(child, entry);
      if (typeof entry.thinking === 'string' && entry.thinking.length > 0) {
        this.emitUpdate(child, {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: entry.thinking },
        });
      }

      // Consecutive GENERIC steps pair positionally with the immediately preceding PLANNER_RESPONSE.
      child.pendingTools = [];
      const rawCalls = Array.isArray(entry.tool_calls) ? (entry.tool_calls as RawToolCall[]) : [];
      const stepIndex = typeof entry.step_index === 'number' ? entry.step_index : 0;
      for (let idx = 0; idx < rawCalls.length; idx += 1) {
        const call = rawCalls[idx];
        const name = typeof call?.name === 'string' && call.name.length > 0 ? call.name : 'tool';
        const toolCallId = `${child.childUuid}:step:${stepIndex}:${idx}`;
        const decodedArgs = decodeToolArgs(call?.args);
        child.pendingTools.push({ toolCallId, name });
        this.emitUpdate(child, {
          sessionUpdate: 'tool_call',
          toolCallId,
          name,
          title: name,
          status: 'in_progress',
          rawInput: decodedArgs,
        });
      }

      if (typeof entry.content === 'string' && entry.content.length > 0) {
        this.emitUpdate(child, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: entry.content },
        });
      }

      const statusStr = typeof entry.status === 'string' ? entry.status.toUpperCase() : 'DONE';
      if (statusStr === 'ERROR' || statusStr === 'FAILED') {
        this.emitStatus(child, 'failed');
      } else if (statusStr === 'DONE' && rawCalls.length === 0) {
        this.emitStatus(child, 'completed');
      }
      return;
    }

    if (entry.type === 'GENERIC') {
      if (child.status === 'interrupted') return;
      const pending = child.pendingTools.shift();
      if (!pending) return;
      const rawText = typeof entry.content === 'string' ? entry.content : '';
      const text = rawText.replace(LEADING_TIMESTAMPS_RE, '');
      const statusStr = typeof entry.status === 'string' ? entry.status.toUpperCase() : 'DONE';
      const failed = statusStr === 'ERROR' || statusStr === 'FAILED';
      this.emitUpdate(child, {
        sessionUpdate: 'tool_call_update',
        toolCallId: pending.toolCallId,
        status: failed ? 'failed' : 'completed',
        ...(text ? { content: [{ type: 'text', text }] } : {}),
      });
    }
  }

  private accumulateTurnUsage(child: TappedChild, entry: TranscriptLine): void {
    const input = readTokenCount(entry.input_tokens);
    const cachedRead = readTokenCount(entry.cache_read_tokens);
    const output = readTokenCount(entry.output_tokens);
    const stepTotal = input + cachedRead + output;
    if (stepTotal <= 0) return;

    const current = child.turnUsage ?? { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0 };
    child.turnUsage = {
      inputTokens: current.inputTokens + input,
      outputTokens: current.outputTokens + output,
      cachedReadTokens: current.cachedReadTokens + cachedRead,
    };
    child.lastContextTokens = stepTotal;
  }

  private emitStatus(
    child: TappedChild,
    status: 'running' | 'completed' | 'failed' | 'interrupted',
    prompt?: string,
  ): void {
    child.status = status;
    let turnUsage: ChildTurnUsage | undefined;
    let lastContextTokens: number | undefined;
    if (status === 'interrupted') {
      child.pendingTools = [];
    }
    if (status === 'completed' || status === 'failed' || status === 'interrupted') {
      turnUsage = child.turnUsage;
      lastContextTokens = child.lastContextTokens;
      child.turnUsage = undefined;
      child.lastContextTokens = undefined;
    }
    this.onChildEvent(child.rootUuid, {
      rootSessionId: child.rootUuid,
      childSessionId: child.childUuid,
      parentSessionId: child.parentUuid,
      depth: child.depth,
      ...(prompt ? { prompt } : {}),
      ...(turnUsage ? { turnUsage } : {}),
      ...(lastContextTokens !== undefined ? { lastContextTokens } : {}),
      type: 'status',
      status,
    });
  }

  private emitUpdate(child: TappedChild, update: { sessionUpdate: string; [key: string]: unknown }): void {
    this.onChildEvent(child.rootUuid, {
      rootSessionId: child.rootUuid,
      childSessionId: child.childUuid,
      parentSessionId: child.parentUuid,
      depth: child.depth,
      type: 'update',
      update,
    });
  }
}
