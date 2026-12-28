/**
 * ACP → opencode event translation.
 *
 * This is the layer that decides *how the conversation looks*. ACP speaks in
 * coarse "chunks" and tool calls; opencode renders messages made of typed
 * parts. Getting this wrong does not throw — the agent streams happily and the
 * UI simply stays empty — so it is worth reading carefully.
 *
 * Translation rules, and why:
 *
 *   agent_message_chunk  → append to a `text` part, emit `message.part.delta`
 *                          followed by `message.part.updated` (the TUI uses the
 *                          delta for streaming and the full part on re-render).
 *   agent_thought_chunk  → same, as a `reasoning` part. Closing it matters:
 *                          a never-closed reasoning part is a spinner that
 *                          never stops.
 *   tool_call / _update  → one `tool` part per `toolCallId`, status mapped from
 *                          ACP's free-form status strings.
 *   plan                 → completed `todowrite` tool part during an active turn
 *                          (feeds `# Todos` and `<SidebarTodo>` in v2.1+).
 *   user_message_chunk   → dropped. The bridge already appended the user's
 *                          message when `/prompt` was called; echoing it again
 *                          duplicates the bubble.
 *
 * Anything unrecognised is ignored *by design* but logged, so a new ACP agent
 * feature shows up as a log line instead of silence.
 */

import type { BridgeEvent, Location, Part, Message, MessageNative, TokenUsageInfo } from '../contract.js';
import { cloneMessageNative, cloneTokenUsage, EVENT, PLACEHOLDER_BACKEND, snapshotActiveModel } from '../contract.js';
import type { BridgeState, SessionRecord } from '../state.js';
import { UPDATE, type SessionUpdate } from '../acp/types.js';
import {
  PATH_KEYS,
  resolveToolMetadata,
  synthesizeMetadataFiles,
  valueByKeyName,
  type MetadataFileSource,
  type SynthesizeDiffOptions,
} from './diffs.js';
import {
  applyChildEvent,
  childCaption,
  isStillRunning,
  type ChildProgress,
  type ChildSessionEvent,
} from '../subagent-sessions.js';

export interface TranslateSink {
  emit(event: Omit<BridgeEvent, 'id' | 'created'> & { created?: number }): BridgeEvent;
}

interface StreamPartState {
  partId: string;
  text: string;
  /** Zero-based index among emitted parts of this kind within `messageId` (unset for silent late reasoning). */
  ordinal?: number;
}

/** Mirrors the single agent `/api/agent` advertises (ACP has no agent list). */

/**
 * The short form of a tool's input, for the client's `session.tool.input.ended`.
 *
 * ★ This text is the ROW'S VISIBLE CAPTION while the call streams, and the TUI also keeps the whole
 * `input` record for the expanded body. Sending the raw input made a file write put the entire new
 * file into the collapsed card: measured on `qwen --acp` writing a 300-line Go test, whose card
 * read `WriteFile: Writing to …/jev_detect_method_test.go [content=package service\n\nimport ( …`
 * and then showed the same content again when expanded.
 *
 * So: a string input is already a one-line caption (a shell command, a search pattern); an object
 * keeps only its short, identifying fields. A field long enough to be a document — `content`,
 * `newText`, `oldText`, anything over `MAX` characters — is dropped, and the caller sees the shape
 * instead (`{path, content…}`) rather than the payload.
 */
function toolInputSummary(input: unknown): string {
  if (input === undefined || input === null) return '{}';
  if (typeof input === 'string') return input;
  if (typeof input !== 'object') return String(input);
  const MAX = 200;
  const short: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === 'string') {
      short[key] = value.length > MAX ? `${value.slice(0, MAX)}…` : value;
      continue;
    }
    if (value === null || typeof value !== 'object') {
      short[key] = value;
      continue;
    }
    const rendered = JSON.stringify(value);
    short[key] = rendered !== undefined && rendered.length > MAX ? '…' : value;
  }
  return JSON.stringify(short);
}

type UsageDialect = 'context' | 'prompt';

/** Snapshot of an in-flight tool call tracked by `AcpTranslator`, used to enrich permission prompts. */
export interface ActiveToolContext {
  partId?: string;
  messageId?: string;
  toolName?: string;
  rawInput?: unknown;
  input?: unknown;
  metadata?: Record<string, unknown>;
  fileSource?: MetadataFileSource;
}

function zeroTokens(): TokenUsageInfo {
  return { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
}

function sumTokenCounts(tokens: TokenUsageInfo): number {
  return tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write;
}

function isZeroTokens(tokens: TokenUsageInfo): boolean {
  return (
    tokens.input === 0 &&
    tokens.output === 0 &&
    tokens.reasoning === 0 &&
    tokens.cache.read === 0 &&
    tokens.cache.write === 0
  );
}

export class AcpTranslator {
  /** Per session+message+kind cursor for the currently open streaming part. */
  private readonly openParts = new Map<string, StreamPartState>();
  /** Next 0-based `ordinal` per session+message+kind (`text` / `reasoning`). */
  private readonly partOrdinals = new Map<string, number>();
  /** Latest valid ACP `usage_update` context occupancy per session, used on `session.step.ended.tokens` to keep OpenCode's Context meter accurate. */
  private readonly lastContextTokens = new Map<string, TokenUsageInfo>();
  /** Per-turn billing tokens from `PromptResponse.usage`, cleared on `beginTurn`/`endTurn`. */
  private readonly turnPromptTokens = new Map<string, TokenUsageInfo>();
  /** Sessions that received a valid `usage_update` during the current turn, cleared on `beginTurn`/`endTurn`. */
  private readonly turnSawUsageUpdate = new Set<string>();
  /** Context window the agent reported (`usage_update.size`), per session. */
  private readonly lastContextSize = new Map<string, number>();
  /** Cumulative session cost, USD only (see applyUsage). */
  private readonly lastCost = new Map<string, number>();
  /**
   * Usage dialect learned per session (in memory for this translator/bridge lifetime):
   * - `'prompt'`: bills per turn via `PromptResponse.usage` (cumulative in `record.session.tokens`).
   * - `'context'`: pure `usage_update` agent (a clean turn saw `usage_update` without `PromptResponse.usage`).
   * - `undefined`: not yet known (before any usage-bearing turn settles cleanly).
   */
  private readonly usageDialect = new Map<string, UsageDialect>();
  /** toolCallId → part id, so updates target the same card. */
  private toolNames = new Map<string, string>();
  private toolInputs = new Map<string, unknown>();
  private readonly toolParts = new Map<string, string>();
  private readonly toolFileSources = new Map<string, MetadataFileSource>();
  /** Tools whose initial `in_progress` frame carried only an unfinished JSON fragment in `arguments`. */
  private readonly deferredToolCalled = new Set<string>();
  private readonly toolLocations = new Map<string, unknown[]>();
  /**
   * Delegated runs per root session: the child's progress and the card that reports it.
   * Fed by `opencode/session/child_update`; see `applyChildUpdate`.
   */
  private readonly children = new Map<string, Map<string, ChildProgress>>();
  /** The `task` card each child belongs to, and the description the agent gave it. */
  private readonly childCards = new Map<string, { callId: string; original: string }>();
  /** Exact child session UUID (`conversation_id` / `childSessionId` / `sessionId`) observed on a `task` card, keyed by `${sessionId}/${callId}`. */
  private readonly toolChildIds = new Map<string, string>();
  /** Bridge-visible `ses_...` target id per `${rootId}:${childAcpId}` when child sessions exist. */
  private readonly visibleChildIds = new Map<string, string>();
  /**
   * The metadata a `task` card must keep. `session.tool.success` rewrites a row's metadata
   * from `toolMetadata(update)` — which is `{}` for an ACP frame with no `rawOutput.metadata`
   * — so the delegated run's state would be wiped the moment the card completes, taking the
   * client's `Background` badge with it. Merged back in at that point.
   */
  private readonly childMeta = new Map<string, Record<string, unknown>>();
  /** Whether the connected agent supports live child-session updates (promotes verb-prefixed delegation tools). */
  private childSessionUpdates = false;
  /** Provisional assistant message id per session for the current turn. */
  private readonly activeMessage = new Map<string, string>();
  /** Last completed assistant message id per session (used only for quiet post-turn thought/tool updates). */
  private readonly lastMessage = new Map<string, string>();
  /** Assistant rows whose `session.step.started` has been emitted. */
  private readonly stepEmitted = new Set<string>();
  /** Prompt dispatch time per session, used as the step's `started`. */
  private readonly turnStartedAt = new Map<string, number>();

  constructor(
    private readonly state: BridgeState,
    private readonly sink: TranslateSink,
    private readonly location: Location,
    private readonly log: (line: string) => void = () => {},
    /** `initialize`'s `agentInfo.name`; opencode wants a name, not ours to invent. */
    private agentName: string = 'acp',
    /**
     * Called when the AGENT announces a title (`session_info_update`). The bridge
     * persists it: the title is bidirectional (derived, agent, user), and the map must
     * hold the latest name so a restore shows it. Optional so the translator stays
     * usable without a map (tests).
     */
    private readonly onTitle?: (record: SessionRecord) => void,
    /**
     * Called when a root session receives a subagent delegation tool call (`name === 'task'`)
     * or a `send_message` wakeup targeting an existing subagent (`hintChildId`).
     * Used by `--bridge-local-tap` to lazily arm local `transcript.jsonl` tailing only once a
     * subagent is actually triggered, keeping startup and non-subagent sessions completely idle.
     */
    private readonly onSubagentToolCall?: (record: SessionRecord, hintChildId?: string) => void,
    /**
     * Called when a `task` card claims a previously-unmatched child during `applyToolCall`
     * (e.g. once `conversation_id` arrives on `tool_call_update`), so the child session can
     * adopt the card's human title even if no further child events follow.
     */
    private readonly onChildCardMatched?: (
      rootRecord: SessionRecord,
      childSessionId: string,
      cardTitle: string,
    ) => void,
    /** Called once when a tool call transitions to `completed`. */
    private readonly onToolCompleted?: (
      record: SessionRecord,
      info: {
        toolName: string;
        reportedName?: string;
        input: unknown;
        locations?: unknown;
        metadata?: Record<string, unknown>;
      },
    ) => void,
  ) {}

  /**
   * Name the agent on rows created from now on.
   *
   * Needed because a translator can be created BEFORE its agent: a turn that could
   * not start still renders its own failure, and it has no `agentInfo.name` to use
   * yet (it reports the placeholder). Without this, every later row in that session
   * — after a retry succeeded — kept saying `acp` in the footer instead of the
   * agent's real name.
   */
  /**
   * Fold one event of a delegated run into the card that reports it.
   *
   * Two slots, both measured against opencode's `Subagent` component:
   *   • the caption — `input.description`, re-sent with `session.tool.called`, because the
   *     row's title is the only free text the client renders;
   *   • the `Background` badge — `metadata.status`, sent with `session.tool.progress`.
   *     The client shows it when the card is `completed` while `metadata.status` is
   *     `running` (`isBackgroundSubagent`), which is exactly a delegated run that
   *     returned its card and kept working.
   *
   * The card is matched by the CHILD's title against a `task` call whose input names it,
   * or — when only one task is open — by that one. An unmatched child keeps accumulating
   * progress and is applied as soon as a card appears.
   */
  applyChildUpdate(record: SessionRecord, event: ChildSessionEvent, visibleChildSessionId?: string): string | undefined {
    const rootId = record.session.id;
    const byChild = this.children.get(rootId) ?? new Map<string, ChildProgress>();
    this.children.set(rootId, byChild);
    const known = typeof event.childSessionId === 'string' ? byChild.get(event.childSessionId) : undefined;
    const progress = applyChildEvent(known, event);
    if (!progress) return undefined;
    byChild.set(progress.childSessionId, progress);
    if (visibleChildSessionId) {
      this.visibleChildIds.set(`${rootId}:${progress.childSessionId}`, visibleChildSessionId);
    }

    const card = this.childCard(rootId, progress, event);
    if (!card) return undefined;

    const childTargetId = this.visibleChildTarget(rootId, progress.childSessionId, visibleChildSessionId);
    this.emitChildCardUpdate(record, progress, card, childTargetId);
    return card.original || undefined;
  }

  private visibleChildTarget(rootId: string, childSessionId: string, override?: string): string {
    return override ?? this.visibleChildIds.get(`${rootId}:${childSessionId}`) ?? childSessionId;
  }

  private emitChildCardUpdate(
    record: SessionRecord,
    progress: ChildProgress,
    card: { callId: string; original: string },
    childTargetId: string,
  ): void {
    const normalizedInput = this.decorateChildCardInput(
      card.original,
      progress,
      this.toolInputs.get(card.callId),
      true,
    );
    const partId = this.toolParts.get(this.toolPartKey(record.session.id, card.callId));
    const existingPart = partId ? this.state.findPart(record, partId) : undefined;
    const messageId = this.activeMessage.get(record.session.id) ?? existingPart?.messageID;
    if (!partId || !messageId) return;
    this.sink.emit({
      type: EVENT.toolCalled,
      data: {
        sessionID: record.session.id,
        assistantMessageID: messageId,
        id: partId,
        input: normalizedInput ?? {},
        executed: true,
        state: undefined,
      },
      location: this.location,
    });
    // The `Background` badge. `tool.progress` only rewrites `metadata` while the client
    // thinks the row is running, so this is what keeps a returned card marked as busy.
    const nextMeta = {
      ...(this.childMeta.get(card.callId) ?? {}),
      status: isStillRunning(progress) ? 'running' : 'completed',
      sessionID: childTargetId,
      subagent: progress.childSessionId,
    };
    this.childMeta.set(card.callId, nextMeta);
    // The projection reads the STORED part, not the event stream: updating only the sink
    // would leave `/api/session/:id/message` (and a reloaded transcript) without it.
    this.updateToolMetadata(record, partId, messageId, nextMeta, normalizedInput);
    this.sink.emit({
      type: EVENT.toolProgress,
      data: {
        sessionID: record.session.id,
        assistantMessageID: messageId,
        id: partId,
        metadata: {
          status: isStillRunning(progress) ? 'running' : 'completed',
          sessionID: childTargetId,
          subagent: progress.childSessionId,
        },
      },
      location: this.location,
    });
    // `session.tool.called` resets `tool.state.status` to "running" in OpenCode's client store
    // (`data.ts`). When the parent card already settled (`completed`/`error`), re-emit its
    // terminal tool event so the card updates caption & metadata without getting stuck spinning.
    if (existingPart?.type === 'tool' && existingPart.state.status === 'completed') {
      this.emitToolSuccessEvent(
        record,
        messageId,
        partId,
        nextMeta,
        displayText(existingPart.state.output) ?? '',
      );
    } else if (existingPart?.type === 'tool' && existingPart.state.status === 'error') {
      this.sink.emit({
        type: EVENT.toolFailed,
        data: {
          sessionID: record.session.id,
          assistantMessageID: messageId,
          id: partId,
          executed: true,
          error: {
            type: 'tool',
            message: existingPart.state.error ?? displayText(existingPart.state.output) ?? 'tool failed',
          },
          metadata: nextMeta,
          ...toolFailedContent(existingPart.state.error),
        },
        location: this.location,
      });
    }
  }

  /** Replace the metadata (and optionally normalized input) of a stored tool part, keeping everything else. */
  private updateToolMetadata(
    record: SessionRecord,
    partId: string,
    messageId: string,
    metadata: Record<string, unknown>,
    input?: unknown,
  ): void {
    const part = this.state.partsOf(record, messageId).find((candidate) => candidate.id === partId);
    if (!part || part.type !== 'tool') return;
    const updated: Part = {
      ...part,
      state: {
        ...part.state,
        ...(input !== undefined ? { input } : {}),
        metadata,
      },
    };
    this.state.upsertPart(record, messageId, updated);
    this.emitPartUpdated(record, messageId, updated);
  }

  /** Which `task` card reports this child. */
  private childCard(
    rootId: string,
    progress: ChildProgress,
    event?: ChildSessionEvent,
  ): { callId: string; original: string } | undefined {
    const key = `${rootId}:${progress.childSessionId}`;
    const mapped = this.childCards.get(key);
    if (mapped) return mapped;

    const claimed = new Set<string>();
    const rootPrefix = `${rootId}:`;
    for (const [entryKey, entry] of this.childCards) {
      if (entryKey.startsWith(rootPrefix)) claimed.add(entry.callId);
    }

    const targetPrompt = (typeof event?.prompt === 'string' && event.prompt.trim()) || progress.prompt;
    const targetChildId = progress.childSessionId.toLowerCase();
    const open: Array<{ callId: string; original: string; prompt?: string }> = [];
    let exactMatch: { callId: string; original: string } | undefined;
    const promptMatches: Array<{ callId: string; original: string }> = [];
    const titleMatches: Array<{ callId: string; original: string }> = [];

    for (const [callId, name] of this.toolNames) {
      if (name !== 'task') continue;
      const toolKey = this.toolPartKey(rootId, callId);
      if (!this.toolParts.has(toolKey)) continue;
      if (claimed.has(callId)) continue;
      const input = this.toolInputs.get(callId);
      const recordInput = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : undefined;
      const rawDesc = recordInput ? valueByKeyName(recordInput, SUBAGENT_DESCRIPTION_KEYS) : undefined;
      const original = typeof rawDesc === 'string' ? rawDesc : '';
      const rawPrompt = recordInput ? valueByKeyName(recordInput, SUBAGENT_PROMPT_KEYS) : undefined;
      const cardPrompt = typeof rawPrompt === 'string' ? rawPrompt.trim() : undefined;

      const cardChildId = this.toolChildIds.get(toolKey);
      if (cardChildId) {
        if (cardChildId.toLowerCase() === targetChildId) {
          exactMatch = { callId, original };
          break;
        }
        continue;
      }

      if (targetPrompt && cardPrompt) {
        const a = cardPrompt.toLowerCase();
        const b = targetPrompt.toLowerCase();
        if (a === b || a.includes(b) || b.includes(a)) {
          promptMatches.push({ callId, original });
        }
      }
      if (progress.title && original) {
        const a = original.toLowerCase();
        const b = progress.title.toLowerCase();
        if (a.includes(b) || b.includes(a)) {
          titleMatches.push({ callId, original });
        }
      }
      open.push({ callId, original, prompt: cardPrompt });
    }

    const promptMatch = promptMatches.length === 1 ? promptMatches[0] : undefined;
    const titleMatch = titleMatches.length === 1 ? titleMatches[0] : undefined;
    const fallbackSingle =
      open.length === 1 && !(targetPrompt && open[0]!.prompt)
        ? { callId: open[0]!.callId, original: open[0]!.original }
        : undefined;
    const chosen = exactMatch ?? promptMatch ?? titleMatch ?? fallbackSingle;
    if (chosen) {
      this.childCards.set(key, chosen);
      return chosen;
    }
    return undefined;
  }

  private decorateChildCardInput(
    original: string,
    progress: ChildProgress | undefined,
    rawInput: unknown,
    normalize = false,
  ): unknown {
    const caption = progress ? childCaption(progress) : undefined;
    const text = caption ? (original ? `${original} (${caption})` : caption) : original;
    const base =
      rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
        ? { ...(rawInput as Record<string, unknown>), ...(text ? { description: text } : {}) }
        : text
          ? { description: text }
          : rawInput;
    return normalize ? withClientInputKey(base, 'other', undefined, 'task') : base;
  }

  setChildSessionUpdates(enabled: boolean): void {
    this.childSessionUpdates = enabled;
  }

  setAgentName(name: string | undefined): void {
    // `acp` is this translator's own placeholder and `unknown` is what an agent that
    // reported nothing gets: neither may overwrite a real name.
    if (!name || name === 'acp' || name === 'unknown') return;
    this.agentName = name;
  }

  /**
   * While muted, `apply` drops every update. The one caller is the `/cd` re-load: the
   * agent re-delivers the whole conversation over `session/load`, and those frames are
   * the very rows the live transcript already holds. Without the mute they would pass
   * through `ensureMessage` (apply() creates an assistant row when none is active) and
   * render the entire history a second time.
   */
  private muted = false;

  mute(): void {
    this.muted = true;
  }

  unmute(): void {
    this.muted = false;
  }

  /** Called when a prompt starts: opens the assistant message for the turn. */
  beginTurn(record: SessionRecord): string {
    // A fresh turn is neither cancelled nor interrupted until it says so, and any terminal
    // outcome from the previous turn must not leak into the running turn's SessionInfo. A
    // failed turn followed by a retry/continue otherwise stays `failed` in GET /api/session
    // until the new turn ends, even while its reasoning/tool events are actively streaming.
    record.interruptRequested = false;
    delete record.session.outcome;
    const messageId = this.state.newId('msg');
    const model = snapshotActiveModel(record);
    const message: Message = {
      id: messageId,
      sessionID: record.session.id,
      role: 'assistant',
      time: { created: Date.now() },
      ...(model ? { model } : {}),
    };
    this.state.addMessage(record, message);
    this.lastMessage.delete(record.session.id);
    this.activeMessage.set(record.session.id, messageId);
    this.turnStartedAt.set(record.session.id, Date.now());
    this.stepEmitted.delete(messageId);
    record.busy = true;
    this.clearSessionPrefix(this.openParts, record.session.id);
    this.clearSessionPrefix(this.partOrdinals, record.session.id);
    this.clearSessionPrefix(this.toolParts, record.session.id);
    this.turnPromptTokens.delete(record.session.id);
    this.turnSawUsageUpdate.delete(record.session.id);

    this.sink.emit({
      type: EVENT.turnWait,
      data: { sessionID: record.session.id },
      location: this.location,
    });
    this.sink.emit({
      type: EVENT.sessionStatus,
      data: { sessionID: record.session.id, status: 'busy' },
      location: this.location,
    });
    this.sink.emit({
      type: EVENT.messageUpdated,
      data: { sessionID: record.session.id, messageID: messageId, role: 'assistant' },
      location: this.location,
    });
    // The assistant row is created by `ensureStep()` on the FIRST visible part,
    // not here: emitting it at prompt acceptance painted an empty row before the
    // agent had produced anything (the extra blank line before the first reply).
    this.sink.emit({
      type: EVENT.executionStarted,
      data: { sessionID: record.session.id },
      location: this.location,
    });
    return messageId;
  }

  /** Snapshot the active confirmed model onto `messageId` after pre-prompt gates finish. */
  snapshotTurnModel(record: SessionRecord, messageId: string): void {
    const message = this.state.getMessage(record, messageId);
    if (!message) return;
    const model = snapshotActiveModel(record);
    if (model) message.model = model;
  }

  /** Emit `session.step.started` exactly once, immediately before the first part. */
  private ensureStep(record: SessionRecord, messageId: string): void {
    if (this.stepEmitted.has(messageId)) return;
    this.stepEmitted.add(messageId);
    const message = this.state.getMessage(record, messageId);
    if (message && !message.model) {
      const snap = snapshotActiveModel(record);
      if (snap) message.model = snap;
    }
    const model = message?.model ?? (record.pendingModel ? undefined : record.model);
    this.sink.emit({
      type: EVENT.stepStarted,
      data: {
        sessionID: record.session.id,
        assistantMessageID: messageId,
        agent: this.agentName,
        started: this.turnStartedAt.get(record.session.id) ?? Date.now(),
        model: model
          ? {
              id: model.modelID,
              providerID: model.providerID,
              ...(model.variant ? { variant: model.variant } : {}),
            }
          : { id: 'unknown', providerID: PLACEHOLDER_BACKEND },
      },
      location: this.location,
    });
  }

  /** Called when the prompt settles (normal or cancelled). */
  endTurn(record: SessionRecord, opts: { error?: string; interrupted?: boolean } = {}): void {
    const messageId = this.activeMessage.get(record.session.id);
    if (messageId) this.ensureStep(record, messageId);
    // A tool the agent never reported on must not outlive the turn: the UI shows
    // a spinner for as long as the row says "running", and nothing else will ever
    // update it once the turn is over.
    this.closeOpenToolCalls(record, 'the turn ended before this tool reported a result');
    // Close any part left open — an unclosed reasoning part is a stuck spinner.
    if (messageId) {
      // Close through the same path a tool boundary uses. The first version of this loop closed
      // the stored part but emitted no `session.text.ended` here; a separate block then sent one
      // `text.ended`/`reasoning.ended` taken from the *first* part of each kind. With more than
      // one text part in a turn (intro, tools, summary) that event carried the intro while the
      // client applies it to the *last* text entry, so the summary was overwritten with the intro
      // and the screen showed the intro twice. Reusing closeOpenTextParts emits the event with the
      // text of the part it actually closes.
      this.closeOpenTextParts(record, messageId);
      const message = this.state.getMessage(record, messageId);
      if (message) {
        if (opts.error) {
          message.error = { name: 'AcpError', message: opts.error };
        }
        message.time = { ...message.time, completed: Date.now() };
        this.sink.emit({
          type: EVENT.messageUpdated,
          data: { sessionID: record.session.id, messageID: messageId, completed: true },
          location: this.location,
        });
      }
    }

    // Close the v2 execution envelope. The text/reasoning `ended` events were emitted by
    // closeOpenTextParts above, each carrying the text of the part it closed.
    const finishing = messageId ? this.state.getMessage(record, messageId) : undefined;
    // `session.step.ended` is what puts cost/tokens on the assistant row; the
    // sidebar's context meter reads them from there and shows nothing without
    // them. `finish` mirrors the ACP stop reason.
    if (messageId) {
      const promptTokens = this.turnPromptTokens.get(record.session.id);
      const sawUsageUpdate = this.turnSawUsageUpdate.has(record.session.id);
      this.turnPromptTokens.delete(record.session.id);
      this.turnSawUsageUpdate.delete(record.session.id);
      if (opts.error) {
        this.sink.emit({
          type: EVENT.stepFailed,
          data: {
            sessionID: record.session.id,
            assistantMessageID: messageId,
            error: { name: 'AcpError', message: opts.error },
            finish: 'error',
          },
          location: this.location,
        });
      } else {
        // Learn `'context'` only when this clean turn actually received a `usage_update`
        // and no `PromptResponse.usage`, so a stale snapshot from an earlier aborted
        // turn cannot mark an empty turn `'context'`.
        if (
          !promptTokens &&
          !opts.interrupted &&
          sawUsageUpdate &&
          !this.usageDialect.has(record.session.id) &&
          this.lastContextTokens.has(record.session.id)
        ) {
          this.usageDialect.set(record.session.id, 'context');
        }
        const { tokens, native } = this.resolveStepUsage(record.session.id, promptTokens, sawUsageUpdate);
        const cost = this.lastCost.get(record.session.id) ?? 0;
        // Persist on the stored message so History API projection (`projectMessage`) matches
        // the live `session.step.ended` payload after TUI reload or tab switches.
        if (finishing) {
          finishing.cost = cost;
          finishing.tokens = cloneTokenUsage(tokens);
          if (native) {
            finishing.native = cloneMessageNative(native);
          }
        }
        this.sink.emit({
          type: EVENT.stepEnded,
          data: {
            sessionID: record.session.id,
            assistantMessageID: messageId,
            finish: 'stop',
            cost,
            tokens: cloneTokenUsage(tokens),
            ...(native ? { native: cloneMessageNative(native) } : {}),
          },
          location: this.location,
        });
      }
    }
    if (finishing) {
      // Three outcomes, because the client's store switches on all three: it
      // flips a session from running to idle on any of them, but records the
      // matching `outcome` (`succeeded` / `failed` / `interrupted`). A cancelled
      // turn reported as `succeeded` shows up in the UI as one that finished on
      // its own — so the stop reason, not just "the turn ended", picks the event.
      const outcome = opts.error
        ? EVENT.executionFailed
        : opts.interrupted
          ? EVENT.executionInterrupted
          : EVENT.executionSucceeded;
      // ★ `session.execution.interrupted` REQUIRES a `reason`
      // (`sessionID` + `reason: user | shutdown | superseded | inactivity`).
      //
      // Only `sessionID` was sent, and the event was unusable: the client's handler branches on
      // `event.data.reason === "shutdown"`, so the field is part of the contract, not decoration.
      // Measured on a real session: the bridge logged `prompt settled stopReason="cancelled"`,
      // the turn ended and later Esc presses answered `{interrupted:false}` — all correct — while
      // the screen kept its spinner, so the user's verdict was "cancel does not work".
      //
      // `user` is the right reason for this path: it only fires because someone asked to stop.
      // The other outcomes carry an `error` instead and have no `reason` field.
      this.sink.emit({
        type: outcome,
        data:
          outcome === EVENT.executionInterrupted
            ? { sessionID: record.session.id, reason: 'user' }
            : { sessionID: record.session.id, error: opts.error },
        location: this.location,
      });
    }

    const completedAt = Date.now();
    record.busy = false;
    record.session.time = { ...record.session.time, updated: completedAt, idle: completedAt };
    record.session.outcome = opts.error
      ? 'failed'
      : opts.interrupted
        ? 'interrupted'
        : 'succeeded';
    this.sink.emit({
      type: EVENT.sessionIdle,
      data: { sessionID: record.session.id },
      location: this.location,
    });
    this.sink.emit({
      type: EVENT.turnIdle,
      data: { sessionID: record.session.id },
      location: this.location,
    });
    this.sink.emit({
      type: EVENT.sessionStatus,
      data: { sessionID: record.session.id, status: 'idle' },
      location: this.location,
    });
    if (messageId) this.lastMessage.set(record.session.id, messageId);
    this.activeMessage.delete(record.session.id);
    this.clearSessionPrefix(this.openParts, record.session.id);
    this.clearSessionPrefix(this.partOrdinals, record.session.id);
  }

  /** True when the session's active turn still has a tool call in `pending` or `running` state. */
  hasOpenToolCalls(record: SessionRecord): boolean {
    const messageId = this.activeMessage.get(record.session.id);
    if (!messageId) return false;
    return this.state
      .partsOf(record, messageId)
      .some((part) => part.type === 'tool' && (part.state.status === 'pending' || part.state.status === 'running'));
  }

  /**
   * Settle a turn this record can never finish, and drop its turn bookkeeping.
   *
   * Called when a restore is abandoned (`BridgeServer.abandonRestore`): the tab stays remembered
   * but unbound, and nothing will ever send the `PromptResponse` that normally closes a turn. If a
   * frame reached this record before the failure and opened one (`beginTurn`), the client is left
   * with `session.execution.started`, `session.status busy` and a spinner that never settles — the
   * measured symptom of the cross-session leak. So close exactly when there IS something to close
   * (`busy` or an active assistant message); a clean record emits nothing, so a normal failed
   * restore is not mislabelled `interrupted`.
   */
  abandon(record: SessionRecord): void {
    const messageId = this.activeMessage.get(record.session.id);
    if (record.busy || messageId !== undefined) {
      this.endTurn(record, { interrupted: true });
    }
    this.activeMessage.delete(record.session.id);
    this.turnStartedAt.delete(record.session.id);
    this.turnPromptTokens.delete(record.session.id);
    this.turnSawUsageUpdate.delete(record.session.id);
    const prefix = `${record.session.id}/`;
    for (const key of [...this.openParts.keys()]) {
      if (key.startsWith(prefix)) this.openParts.delete(key);
    }
    for (const message of record.messages) this.stepEmitted.delete(message.id);
    record.busy = false;
  }

  /** Handle one ACP `session/update`. */
  apply(record: SessionRecord, update: SessionUpdate): void {
    if (this.muted) return;
    // ACP reserves `_meta` for extensions. Merge it (never overwrite) so an
    // agent's keys survive, and keep it on the session: opencode's HTTP schemas
    // have no field for it, so it is preserved rather than either dropped or
    // invented into a surface that would ignore it.
    const meta = update['_meta'];
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      record.meta = { ...record.meta, ...(meta as Record<string, unknown>) };
    }
    switch (update.sessionUpdate) {
      case UPDATE.agentMessageChunk: {
        // ★ An empty chunk creates NOTHING. Measured on the owner's qwen session (2026-12-09): three
        // empty `agent_message_chunk` frames arrived after the turn; each one ran `ensureMessage` →
        // a new assistant row and `busy`, and the 300 ms out-of-turn settle then closed it. The TUI
        // rendered three extra `Qwen Code · model · 300 ms` lines under the reply. `appendText`
        // already drops empty text, but it runs AFTER the row exists — so the check belongs here,
        // before anything is created.
        if (this.textOf(update).length === 0) return;
        const messageId = this.activeMessage.get(record.session.id) ?? this.ensureMessage(record);
        this.appendText(record, messageId, update, 'text');
        return;
      }
      case UPDATE.agentThoughtChunk: {
        if (this.textOf(update).length === 0) return;
        const messageId =
          this.activeMessage.get(record.session.id) ??
          this.lastMessage.get(record.session.id) ??
          this.ensureMessage(record);
        this.appendText(record, messageId, update, 'reasoning');
        return;
      }
      case UPDATE.userMessageChunk:
        // Already rendered when /prompt was accepted.
        return;
      case UPDATE.toolCall:
      case UPDATE.toolCallUpdate:
        this.applyToolCall(record, update);
        return;
      case UPDATE.plan:
        this.applyPlan(record, update);
        return;
      case UPDATE.usageUpdate:
        this.applyUsage(record, update);
        return;
      case UPDATE.sessionInfoUpdate: {
        // The standard way a backend announces a session's title. It is the only
        // title source left now that the the backend projection store is not read; a
        // backend that never sends it leaves the directory basename in place.
        const title = typeof update['title'] === 'string' ? update['title'].trim() : '';
        if (!title || title === record.session.title) return;
        // A user rename is an explicit choice and outranks later agent updates (including a
        // session/list refresh), so it is never overwritten back to an old agent title.
        if (record.titleFromUser) return;
        record.session.title = title;
        // Marks the title as the agent's: the derived fallback must never replace
        // it, and a later `session/list` lookup may refine it.
        record.titleFromAgent = true;
        this.onTitle?.(record);
        this.log(`title from the backend: ${title}`);
        this.sink.emit({
          type: EVENT.sessionUpdated,
          data: { session: record.session },
          location: this.location,
        });
        // The TUI's store has a case for `session.renamed` and none for
        // `session.updated`, so this is the frame that actually moves the title.
        this.sink.emit({
          type: EVENT.sessionRenamed,
          data: { sessionID: record.session.id, title },
          location: this.location,
        });
        return;
      }
      case UPDATE.availableCommandsUpdate:
      case UPDATE.currentModeUpdate:
        // Not surfaced yet; log so it is visible rather than silent.
        this.log(`ignoring ${update.sessionUpdate}`);
        return;
      default:
        this.log(`unknown session/update: ${update.sessionUpdate}`);
    }
  }

  /**
   * Mark every tool call of this session that has not finished as cancelled.
   *
   * ACP: "The Client **SHOULD** preemptively mark all non-finished tool calls
   * pertaining to the current turn as `cancelled` as soon as it sends the
   * `session/cancel` notification."
   *
   * opencode has no `cancelled` tool state, so the terminal state it does have is
   * used, carrying the reason as the tool's output. The point is the same either
   * way: a row must not be left spinning while it waits for an update that the
   * aborted turn will never send. Returns how many rows were closed.
   */
  /**
   * Close every tool call the agent left unfinished.
   *
   * Called on abort *and* at normal turn end: an agent may simply stop reporting
   * on a call, and a tool row that still says "running" after the turn is over is
   * a spinner that never stops. `reason` lands in the row's output, so the UI says
   * why rather than just going red.
   */
  closeOpenToolCalls(record: SessionRecord, reason: string): number {
    let cancelled = 0;
    for (const [messageId, parts] of record.parts) {
      for (const part of parts) {
        if (part.type !== 'tool') continue;
        if (part.state.status !== 'pending' && part.state.status !== 'running') continue;
        const output = reason;
        const updated: Part = {
          ...part,
          state: {
            ...part.state,
            status: 'error',
            // The reason goes in `error` (what the client paints), not `output`
            // (what the tool produced) — a cancelled `write` would otherwise show
            // the file's content as the reason.
            error: reason,
            output: part.state.output,
            time: { ...part.state.time, end: Date.now() },
          },
        };
        this.state.upsertPart(record, messageId, updated);
        this.emitPartUpdated(record, messageId, updated);
        this.sink.emit({
          type: EVENT.toolFailed,
          data: {
            sessionID: record.session.id,
            assistantMessageID: messageId,
            id: updated.id,
            executed: true,
            // Structured for the same reason as the failure event above.
            error: { type: 'tool', message: reason },
            metadata: {},
            // ★ No `content` at all — never `[]`. See `toolFailedContent`.
          },
          location: this.location,
        });
        cancelled += 1;
      }
    }
    return cancelled;
  }

  /**
   * ACP reports context usage as `{used, size}`. opencode tracks input/output
   * separately, so map `used` onto `input` and keep the rest zeroed rather than
   * inventing a split the agent never sent.
   */
  private applyUsage(record: SessionRecord, update: SessionUpdate): void {
    const hasUsed = typeof update.used === 'number' && Number.isFinite(update.used) && update.used >= 0;
    const used = hasUsed ? (update.used as number) : undefined;
    // `used` is tokens in context; `size` is the window the percentage is drawn
    // against. The TUI reads the window off the model's `limit.context`, so it is
    // kept per session for `modelCatalog()` to serve.
    if (typeof update.size === 'number' && Number.isFinite(update.size) && update.size > 0) {
      this.lastContextSize.set(record.session.id, update.size);
    }
    // ★ A context count cannot exceed its window. opencode's ACP adapter sends
    // `used = input+output+reasoning+cache` for the whole agentic turn, which can
    // be several times the window; treating it as "context" made the TUI show
    // e.g. 3.0M (304%) for a 1M model. Keep the previous (plausible) row instead.
    const size = this.lastContextSize.get(record.session.id);
    if (used !== undefined && size !== undefined && used > size) {
      this.log(
        `[bridge] usage_update used=${used} exceeds size=${size}; not a context count, keeping the previous usage`,
      );
      return;
    }
    // The cost travels as `{amount, currency}` and is CUMULATIVE for the session.
    // Our event field is a plain number; an amount in another currency would be a
    // wrong number, so only USD is carried (the honest part of a currency-blind field).
    const rawCost = update.cost;
    let cost = 0;
    if (rawCost && typeof rawCost === 'object' && !Array.isArray(rawCost)) {
      const amount = (rawCost as { amount?: unknown }).amount;
      const currency = (rawCost as { currency?: unknown }).currency;
      if (
        typeof amount === 'number' &&
        Number.isFinite(amount) &&
        (currency === undefined || String(currency).toUpperCase() === 'USD')
      ) {
        cost = amount;
      }
    }
    this.lastCost.set(record.session.id, cost);
    record.session.cost = cost;
    if (used !== undefined) {
      const tokens = { input: used, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
      // Remembered so `session.step.ended` can carry context occupancy when a
      // pure `usage_update` session does not report `PromptResponse.usage`.
      this.lastContextTokens.set(record.session.id, tokens);
      this.turnSawUsageUpdate.add(record.session.id);
      // Once a session has accumulated real per-turn `PromptResponse.usage`, keep those
      // cumulative totals on `session.usage.updated` instead of letting a mid-turn
      // context snapshot (`used`, with `output`/`cache` zeroed) wipe `session.tokens`.
      if (this.usageDialect.get(record.session.id) !== 'prompt') {
        record.session.tokens = cloneTokenUsage(tokens);
      }
    }
    this.emitSessionUsage(record.session.id, record.session.tokens);
  }

  /**
   * Resolve `session.step.ended` `{ tokens, native }`:
   * - `tokens` feeds OpenCode's built-in TUI `Context` meter, so whenever a valid
   *   `usage_update` snapshot (`lastContextTokens`) exists for a dual-reporting turn
   *   (received this turn, or needed to keep `total > size` from pinning `>100%`),
   *   emit `lastContextTokens` on `tokens` and carry full per-turn billing in
   *   `native.acp.turnTokens` (OpenCode v2 `Session.Message.Native`).
   * - Pure `PromptResponse.usage` sessions (no `usage_update` seen) keep
   *   `promptTokens` directly on `tokens` with no `native` override.
   * - Pure `'context'` sessions keep `lastContextTokens` (including on interrupts)
   *   with no `native` override.
   * - `'prompt'` or unknown-dialect turns settling without `promptTokens` (e.g.
   *   cancelled via Esc or omitted usage) preserve `lastContextTokens` on `tokens`
   *   so the built-in `Context` meter does not blank out, while setting
   *   `native.acp.turnTokens` to zeros so usage plugins never leak context occupancy
   *   as uncached billing input.
   */
  private resolveStepUsage(
    sessionId: string,
    promptTokens: TokenUsageInfo | undefined,
    sawUsageUpdate: boolean,
  ): { tokens: TokenUsageInfo; native?: MessageNative } {
    const lastContext = this.lastContextTokens.get(sessionId);
    if (promptTokens) {
      const size = this.lastContextSize.get(sessionId);
      const total = sumTokenCounts(promptTokens);
      if (lastContext && (sawUsageUpdate || (size !== undefined && total > size))) {
        return {
          tokens: lastContext,
          native: { acp: { turnTokens: promptTokens } },
        };
      }
      return { tokens: promptTokens };
    }
    const dialect = this.usageDialect.get(sessionId);
    if (dialect === 'context') {
      return { tokens: lastContext ?? zeroTokens() };
    }
    if (lastContext && !isZeroTokens(lastContext)) {
      return {
        tokens: lastContext,
        native: { acp: { turnTokens: zeroTokens() } },
      };
    }
    return { tokens: zeroTokens() };
  }

  /** The context window the agent reported for this session, if it sent one. */
  contextWindowFor(sessionId: string): number | undefined {
    return this.lastContextSize.get(sessionId);
  }

  /** Clear the cached context window when the session switches to a different model. */
  clearContextWindow(sessionId: string): void {
    this.lastContextSize.delete(sessionId);
  }

  /** Read-only snapshot of an active tool call for permission linkage (`source`, input, metadata). */
  activeToolContext(record: SessionRecord, toolCallId: string | undefined): ActiveToolContext | undefined {
    if (!toolCallId) return undefined;
    const partId = this.toolParts.get(this.toolPartKey(record.session.id, toolCallId));
    const part = partId ? this.state.findPart(record, partId) : undefined;
    const toolPart = part?.type === 'tool' ? part : undefined;
    const messageId = toolPart?.messageID ?? this.activeMessage.get(record.session.id);
    const toolName = this.toolNames.get(toolCallId) ?? toolPart?.tool;
    const rawInput = this.toolInputs.get(toolCallId);
    const input = toolPart?.state.input;
    const metadata = toolPart?.state.metadata;
    const fileSource = this.toolFileSources.get(toolCallId);
    if (!partId && !toolName && rawInput === undefined && input === undefined && metadata === undefined) {
      return undefined;
    }
    return {
      ...(partId ? { partId } : {}),
      ...(messageId ? { messageId } : {}),
      ...(toolName ? { toolName } : {}),
      ...(rawInput !== undefined ? { rawInput } : {}),
      ...(input !== undefined ? { input } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      ...(fileSource !== undefined ? { fileSource } : {}),
    };
  }

  /**
   * Usage from the prompt RESULT rather than a `usage_update` frame.
   *
   * opencode reports `{inputTokens, outputTokens, thoughtTokens, cachedReadTokens}` in the
   * `session/prompt` response and never sends a `usage_update`; leaving the result's usage
   * unread made the sidebar's context meter (which reads tokens off `session.step.ended`)
   * and the footer show nothing. Call this before `endTurn`.
   */
  recordPromptUsage(record: SessionRecord, usage: unknown): void {
    if (!usage || typeof usage !== 'object') return;
    const raw = usage as {
      inputTokens?: unknown;
      outputTokens?: unknown;
      thoughtTokens?: unknown;
      cachedReadTokens?: unknown;
      cachedWriteTokens?: unknown;
      totalTokens?: unknown;
    };
    const isFiniteNumber = (value: unknown): value is number =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0;
    const hasUsageField =
      isFiniteNumber(raw.inputTokens) ||
      isFiniteNumber(raw.outputTokens) ||
      isFiniteNumber(raw.thoughtTokens) ||
      isFiniteNumber(raw.cachedReadTokens) ||
      isFiniteNumber(raw.cachedWriteTokens) ||
      isFiniteNumber(raw.totalTokens);
    if (!hasUsageField) return;
    // Receiving numeric `PromptResponse.usage` fields (even all zeros) proves this
    // session speaks the `PromptResponse.usage` dialect.
    const prevDialect = this.usageDialect.get(record.session.id);
    this.usageDialect.set(record.session.id, 'prompt');
    const isPromptTransition = prevDialect !== 'prompt';
    const number = (value: unknown): number => (isFiniteNumber(value) ? value : 0);
    const rawInput = number(raw.inputTokens);
    const rawOutput = number(raw.outputTokens);
    const rawReasoning = number(raw.thoughtTokens);
    const rawCacheRead = number(raw.cachedReadTokens);
    const rawCacheWrite = number(raw.cachedWriteTokens);
    const rawTotal = isFiniteNumber(raw.totalTokens) ? raw.totalTokens : undefined;
    // OpenCode's TokenUsage.Info contract treats `output` and `reasoning` as disjoint
    // (`output + reasoning` = total generated tokens). Some ACP agents (e.g. OpenCode ACP)
    // report disjoint counts (`totalTokens = input + cache + output + thoughtTokens`), while
    // others (e.g. Gemini/Antigravity ACP) report `outputTokens` inclusive of `thoughtTokens`
    // (`totalTokens = input + cache + output`, without adding `thoughtTokens`). Normalize to
    // disjoint `output = outputTokens - thoughtTokens` when `totalTokens` proves overlap.
    const outputIncludesThought =
      rawTotal !== undefined &&
      rawReasoning > 0 &&
      rawOutput >= rawReasoning &&
      rawTotal === rawInput + rawCacheRead + rawCacheWrite + rawOutput;
    const tokens = {
      input: rawInput,
      output: outputIncludesThought ? rawOutput - rawReasoning : rawOutput,
      reasoning: rawReasoning,
      cache: { read: rawCacheRead, write: rawCacheWrite },
    };
    if (isZeroTokens(tokens)) {
      if (isPromptTransition && !isZeroTokens(record.session.tokens)) {
        // Discard any provisional context snapshot written by `applyUsage` before this
        // session was known to report cumulative `PromptResponse.usage`.
        record.session.tokens = zeroTokens();
        this.emitSessionUsage(record.session.id, zeroTokens());
      }
      return;
    }
    // Keep the full per-turn `PromptResponse.usage` for this turn. When the session
    // also provides valid `usage_update` context occupancy, `endTurn` puts
    // `lastContextTokens` on `session.step.ended.tokens` (so the built-in Context
    // meter never shows >100%) and attaches this full breakdown under
    // `session.step.ended.native.acp.turnTokens` for usage plugins (e.g. CacheHit).
    this.turnPromptTokens.set(record.session.id, tokens);
    // `session.usage.updated` carries the cumulative session aggregate (which TUI plugins
    // like CacheHit read via `session.get()`), while `session.step.ended` carries this turn.
    // On the non-'prompt' -> 'prompt' transition, replace any provisional `usage_update`
    // context snapshot instead of summing billing tokens on top of it.
    const baseTokens = isPromptTransition ? zeroTokens() : record.session.tokens;
    const nextSessionTokens = {
      input: baseTokens.input + tokens.input,
      output: baseTokens.output + tokens.output,
      reasoning: baseTokens.reasoning + tokens.reasoning,
      cache: {
        read: baseTokens.cache.read + tokens.cache.read,
        write: baseTokens.cache.write + tokens.cache.write,
      },
    };
    record.session.tokens = nextSessionTokens;
    this.emitSessionUsage(record.session.id, nextSessionTokens);
  }

  /**
   * Record a single-step context occupancy snapshot without mutating `session.cost`,
   * overwriting `session.tokens`, or emitting a duplicate `session.usage.updated`.
   */
  recordContextTokens(record: SessionRecord, used: number): void {
    if (!Number.isFinite(used) || used <= 0) return;
    this.lastContextTokens.set(record.session.id, {
      input: used,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    });
    this.turnSawUsageUpdate.add(record.session.id);
  }

  // ---------------------------------------------------------------- internals

  private emitSessionUsage(sessionId: string, tokens: TokenUsageInfo): void {
    this.sink.emit({
      type: EVENT.sessionUsageUpdated,
      data: {
        sessionID: sessionId,
        cost: this.lastCost.get(sessionId) ?? 0,
        tokens: cloneTokenUsage(tokens),
      },
      location: this.location,
    });
  }

  private toolPartKey(sessionId: string, callId: string): string {
    return `${sessionId}/${callId}`;
  }

  private clearSessionPrefix(map: Map<string, unknown>, sessionId: string): void {
    const prefix = `${sessionId}/`;
    for (const key of map.keys()) {
      if (key.startsWith(prefix)) map.delete(key);
    }
  }

  private ensureMessage(record: SessionRecord): string {
    return this.beginTurn(record);
  }

  private textOf(update: SessionUpdate): string {
    const content = update['content'];
    if (typeof content === 'string') return content;
    // ★ 真实 ACP 形状：content 是【单个块对象】{type:'text', text} ✓
    //   少了这条就会静默返回空串 ✗ → part 永远不产生 ✗ → 界面一片空白 ✓
    //   （单元测试抓到的 ✓）
    if (content && typeof content === 'object' && !Array.isArray(content)) {
      const block = content as { type?: string; text?: string };
      if (typeof block.text === 'string') return block.text;
    }
    if (Array.isArray(content)) {
      return content
        .map((block) => {
          const b = block as { type?: string; text?: string };
          return b.type === 'text' && typeof b.text === 'string' ? b.text : '';
        })
        .join('');
    }
    if (typeof update['text'] === 'string') return update['text'];
    return '';
  }

  /** Flush/close any currently open streaming text or reasoning parts before a blocking dialog. */
  flushOpenTextParts(record: SessionRecord): void {
    const messageId = this.activeMessage.get(record.session.id);
    if (messageId) this.closeOpenTextParts(record, messageId);
  }

  private closeOpenTextParts(
    record: SessionRecord,
    messageId: string,
    except?: 'text' | 'reasoning',
  ): void {
    const prefix = `${record.session.id}/${messageId}/`;
    for (const [key, open] of [...this.openParts]) {
      if (!key.startsWith(prefix)) continue;
      const kind = key.slice(prefix.length) as 'text' | 'reasoning';
      if (kind === except) continue;
      const existing = this.state.findPart(record, open.partId);
      if (existing && (existing.type === 'text' || existing.type === 'reasoning')) {
        existing.time = { ...existing.time, end: Date.now() };
        this.emitPartUpdated(record, messageId, existing);
        if (open.ordinal !== undefined) {
          this.sink.emit({
            type: existing.type === 'text' ? EVENT.textEnded : EVENT.reasoningEnded,
            data: {
              sessionID: record.session.id,
              assistantMessageID: messageId,
              ordinal: open.ordinal,
              text: existing.text,
            },
            location: this.location,
          });
        }
      }
      this.openParts.delete(key);
    }
  }

  private appendText(
    record: SessionRecord,
    messageId: string,
    update: SessionUpdate,
    kind: 'text' | 'reasoning',
  ): void {
    const text = this.textOf(update);
    if (!text) return;
    this.ensureStep(record, messageId);
    // A turn can end (prompt result) while the agent keeps streaming — dsh's
    // background jobs do exactly that. The late part belongs in the history, but
    // its `reasoning.started` would make the TUI show a "thinking" spinner on a
    // completed message, which then vanishes (reported 2026-10-20). Record it with
    // an end time and emit no reasoning UI events; late tool/text keep their
    // static-history behaviour.
    const late = !record.busy;
    this.closeOpenTextParts(record, messageId, kind);
    const key = `${record.session.id}/${messageId}/${kind}`;
    const ordinalKey = key;
    const isSilentLateReasoning = late && kind === 'reasoning';
    let open = this.openParts.get(key);
    if (!open) {
      let ordinal: number | undefined;
      if (!isSilentLateReasoning) {
        ordinal = this.partOrdinals.get(ordinalKey) ?? 0;
        this.partOrdinals.set(ordinalKey, ordinal + 1);
      }
      open = { partId: this.state.newId('prt'), text: '', ordinal };
      this.openParts.set(key, open);
    }
    open.text += text;

    const part: Part =
      kind === 'text'
        ? {
            id: open.partId,
            sessionID: record.session.id,
            messageID: messageId,
            type: 'text',
            text: open.text,
            time: { start: Date.now() },
          }
        : {
            id: open.partId,
            sessionID: record.session.id,
            messageID: messageId,
            type: 'reasoning',
            text: open.text,
            // `late`: closed on arrival, so a reload renders it as static history
            // instead of an active Thought row.
            time: late ? { start: Date.now(), end: Date.now() } : { start: Date.now() },
          };

    const { created } = this.state.upsertPart(record, messageId, part);
    if (isSilentLateReasoning) {
      if (created) this.log('[bridge] late reasoning recorded without a UI event (the turn has ended)');
      return;
    }
    if (!created) {
      // Delta first: the TUI appends from it and uses the full part to re-render.
      this.sink.emit({
        type: EVENT.messagePartDelta,
        data: {
          sessionID: record.session.id,
          messageID: messageId,
          partID: open.partId,
          field: kind === 'text' ? 'text' : 'reasoning',
          delta: text,
          time: Date.now(),
        },
        location: this.location,
      });
    }

    // opencode v2 events. `started` only on first sighting so the client
    // creates the assistant content block exactly once.
    if (created) {
      this.sink.emit({
        type: kind === 'text' ? EVENT.textStarted : EVENT.reasoningStarted,
        data: {
          sessionID: record.session.id,
          assistantMessageID: messageId,
          ordinal: open.ordinal,
          ...(kind === 'reasoning' ? { state: {} } : {}),
        },
        location: this.location,
      });
    }
    this.sink.emit({
      type: kind === 'text' ? EVENT.textDelta : EVENT.reasoningDelta,
      data: {
        sessionID: record.session.id,
        assistantMessageID: messageId,
        ordinal: open.ordinal,
        delta: text,
      },
      location: this.location,
    });

    this.emitPartUpdated(record, messageId, part);
  }

  private applyToolCall(record: SessionRecord, update: SessionUpdate): void {
    const callId = String(update['toolCallId'] ?? '');
    if (!callId) return;

    // The tool NAME is fixed at first sighting ("shell", "websearch"): the TUI picks
    // the row component by it. A later title is the tool's argument ("echo hello"),
    // so letting it overwrite the name turned a shell card into an unknown tool.
    //
    // ★ `"tool"` is NOT a name — it is the inference's fallback for a frame that carried nothing
    // identifying. Measured on the owner's metabase session: 20 background `job_output` results
    // arrived (docker/uberjar logs) whose first frame had no `name`, no `title` and no `rawInput`;
    // the fallback was frozen, so every one of them stayed a generic `✓ tool` card even though a
    // later frame had the title. A fallback must stay upgradable; a real name must not.
    const storedName = this.toolNames.get(callId);
    const knownName = storedName === 'tool' ? undefined : storedName;
    // ACP's `name` is "the optional programmatic name of the invoked tool"
    // (`read_file`); `title` is prose ("Reading configuration file") and `kind` is the
    // category. The client picks the row component from this, so a bridge that sends
    // the title makes a `shell` row render as an unknown tool — "Writing command…".
    const reported = update['name'];
    const reportedName =
      typeof reported === 'string' && reported.length > 0
        ? reported
        : String(update['title'] ?? update['kind'] ?? 'tool');
    // ★ A delegated agent's card has to be recognisable as one.
    //
    // opencode's TUI renders a dedicated `Subagent` row — with a "Delegating…" pending
    // label and a click that opens the child — only when the tool name is `task`
    // (`canonicalToolName`: `if (name === "task") return "subagent"`). Everything else,
    // including ACP's own `kind: "think"`, falls through to the generic card, so a user
    // cannot tell a subagent from a shell command.
    //
    // Measured on every agent in our matrix, the word is the agent's OWN tool name:
    //   `dsh --profile acp`   no `name`, `title: "subagent"` (title falls back to the tool
    //                         name when there is no prose)
    //   `<profile>`          `name: "subagent"`
    //   `opencode acp`        no `name`, title falls back to its tool name (`"task"`)
    //   `claude-agent-acp`    `name: "Agent"` / `"Task"` (its renderer checks exactly these
    //                         two — `renderer.ts`, `toolUse.name === "Agent" || "Task"`)
    //   `codex-acp`           titles its subagent activity `Start subagent <name>` /
    //                         `Interact with subagent <name>` / `Interrupt …` / `Complete …`
    //                         (`SubagentActivityReporter.ts`), while `name` stays the
    //                         underlying tool (`exec_command`)
    // Everything else is a bare noun and is matched as such. `codex-acp` is the one shape
    // that has to be read out of the TITLE, and it is the ONE agent-gated branch in this
    // file: `title` is prose everywhere else, and another adapter writing
    // "Start subagent …" as a caption is not far-fetched. The gate uses the name the
    // agent reported in `initialize` — not the launch command — so it survives `npx`,
    // a local checkout path, or a wrapper script, and an adapter that renames itself is
    // still matched by the `codex` stem.
    const isCodex = /codex/i.test(this.agentName);
    // The title is checked on its own, not only when `name` is missing: `codex-acp`
    // sends `name: "exec_command"` WITH a subagent title, so a name-first chain would
    // never look at it. Gated on the agent name so no other adapter's prose is read.
    const raw = update['rawInput'];
    const previous = this.toolInputs.get(callId);
    const merged = mergeToolInput(previous, raw);
    if (merged !== undefined) this.toolInputs.set(callId, merged);
    if (Array.isArray(update['locations']) && update['locations'].length > 0) {
      this.toolLocations.set(callId, update['locations']);
    }

    const title = typeof update['title'] === 'string' ? update['title'] : '';
    const isCodexSubagent = isCodex && SUBAGENT_VERB_TITLE.test(title);

    const toolKey = this.toolPartKey(record.session.id, callId);
    const partId = this.toolParts.get(toolKey);
    const existing = partId ? this.state.findPart(record, partId) : undefined;
    const lastInput = existing?.type === 'tool' ? existing.state.input : undefined;
    // ACP: "All fields except `toolCallId` are optional in updates. Only the fields being
    // changed need to be included", and its own example is that an omitted `name` leaves the
    // existing one unchanged. `status` on a `tool_call_update` is the same: omission means
    // "unchanged", NOT the `pending` default that applies to the initial `tool_call`.
    // Measured with `dsh --profile <profile>`, which sends the completed `rawInput` in a
    // frame with no `status` at all: resetting there moved every finished tool backwards,
    // back to the "Writing command…" placeholder with nothing to open.
    // ★ "absent" and "null" are different things in ACP. The spec's rule that
    // "omission and null are equivalent" is stated ONLY for `rawInput`/`rawOutput`; for every
    // other field an update means "only the fields being changed need to be included", so an
    // ABSENT key leaves the value alone while a present one — even `null` — replaces it.
    // Zed models this explicitly (`MaybeUndefined::{Undefined, Null, Value}` in
    // `acp/terminal_updates.rs`, pinned by `patch_preserves_omission_and_null`).
    // Testing `=== undefined` conflated the two.
    const namesStatus = Object.prototype.hasOwnProperty.call(update, 'status');
    const status =
      !namesStatus && existing?.type === 'tool' ? existing.state.status : mapToolStatus(update['status']);

    // A `pending` frame whose input is obviously partial (`{}` or only `cwd`) is a
    // placeholder: opencode fills in the command/query with the next update. Creating
    // the row now (or locking `toolNames` on it) would freeze that placeholder into the TUI's card.
    if (!existing && status === 'pending' && isPartialToolInput(merged)) return;

    const messageId = existing?.messageID ?? this.activeMessage.get(record.session.id) ?? this.ensureMessage(record);
    this.ensureStep(record, messageId);

    // ★ The name is decided HERE, after the input is known and non-partial, because the input is
    // the most reliable signal an adapter gives us (see `inferToolName`). It is still fixed at
    // first non-partial sighting: a later frame's title must never rename the row (`knownName`).
    // ★ `merged`, NOT `normalized`: `withClientInputKey` adds client-expected keys, so inferring
    // from it would read our own synthesised field as if the agent had sent it.
    const resolvedName =
      knownName && knownName !== 'swarm'
        ? knownName
        : isCodexSubagent
          ? 'task'
          : resolveSubagentOrInferToolName(
              knownName ?? reportedName,
              update['kind'],
              merged,
              update['content'],
              update,
              this.childSessionUpdates,
            );
    const presentation = resolveToolPresentation({
      name: resolvedName,
      rawInput: merged,
      kind: update['kind'],
      title: update['title'],
      update,
      prevMetadata: existing?.type === 'tool' ? (existing.state.metadata ?? {}) : {},
      prevFileSource: this.toolFileSources.get(callId) ?? 0,
      directory: record.session.directory,
    });
    this.toolFileSources.set(callId, presentation.fileSource);
    const childSubagentId = this.childMeta.get(callId)?.['subagent'];
    const childProgress =
      typeof childSubagentId === 'string'
        ? this.children.get(record.session.id)?.get(childSubagentId)
        : undefined;
    let normalized = presentation.normalizedInput;
    // Only demote single-shot terminal calls: streaming tool calls may supply
    // rawInput or diff blocks on a later tool_call_update, and OpenCode v2 locks
    // the card component on tool.input.started.
    const isSingleShotTerminal = !existing && (status === 'completed' || status === 'error');
    const name = isSingleShotTerminal
      ? fallbackToolNameForMissingCardInput(
          presentation.name,
          normalized,
          presentation.metadata,
          [reportedName, update['title']],
        )
      : presentation.name;
    if (name !== presentation.name) {
      normalized = compactLongGenericInput(name, normalized);
    }
    if (childProgress) {
      const cardEntry = this.childCards.get(`${record.session.id}:${childProgress.childSessionId}`);
      const baseDesc =
        cardEntry?.original ??
        (normalized &&
        typeof normalized === 'object' &&
        !Array.isArray(normalized) &&
        typeof (normalized as Record<string, unknown>)['description'] === 'string'
          ? String((normalized as Record<string, unknown>)['description'])
          : '');
      normalized = this.decorateChildCardInput(baseDesc, childProgress, normalized);
    }
    if (knownName === undefined || knownName !== name) this.toolNames.set(callId, name);
    const hintChildId = name === 'task' ? extractChildSessionId(update) : undefined;
    if (hintChildId) {
      this.toolChildIds.set(toolKey, hintChildId);
    }
    if (!record.session.parentID) {
      if (name === 'task') {
        this.onSubagentToolCall?.(record, hintChildId);
      } else if (
        (typeof reportedName === 'string' && reportedName.toLowerCase() === 'send_message') ||
        name === 'send_message'
      ) {
        const recordInput =
          merged && typeof merged === 'object' && !Array.isArray(merged)
            ? (merged as Record<string, unknown>)
            : undefined;
        const recipient = recordInput ? valueByKeyName(recordInput, ['recipient', 'conversationid']) : undefined;
        this.onSubagentToolCall?.(record, typeof recipient === 'string' ? recipient.trim() : undefined);
      }
    }

    let id = partId;
    if (!id) {
      this.closeOpenTextParts(record, messageId);
      id = this.state.newId('prt');
      this.toolParts.set(toolKey, id);
    }
    const mergedMetadata = {
      ...presentation.metadata,
      ...(this.childMeta.get(callId) ?? {}),
    };
    const part: Part = {
      id,
      sessionID: record.session.id,
      messageID: messageId,
      type: 'tool',
      callID: callId,
      tool: name,
      state: {
        status,
        input: normalized,
        output: existing?.type === 'tool' ? existing.state.output : undefined,
        // A result frame says whether the call produced output or failed. ACP's
        // `rawOutput.error` is the failure sentence; keeping it apart from `output` is
        // what lets a reloaded failed call render as a failure (see `toolState`).
        ...(status === 'completed' ? { ...pickOutput(update) } : {}),
        ...(status === 'error' ? { error: toolError(update) ?? toolOutput(update) ?? 'tool failed' } : {}),
        // A delegated run's state or synthesized edit diff rides on the card
        // (`metadata.status` for Background, `metadata.files` for `<Edit>`). Stored here
        // and merged before `nextMetadata` so later frames that omit `rawInput`/`content`
        // keep earlier diffs, while newer diffs or agent metadata still update them.
        metadata: mergedMetadata,
        // The LATEST title, not the first: dsh's early frames carry a generic one
        // ("bash all commands") and the in_progress frame carries the real command.
        // Keeping the first froze the generic caption into the card and into the
        // reloaded projection.
        title:
          typeof update['title'] === 'string'
            ? update['title']
            : existing?.type === 'tool'
              ? existing.state.title
              : undefined,
        // ACP's `kind` decides the row's presentation for agents that never name the tool
        // (`execute` → shell card). Recorded once, from the first frame that has it.
        kind:
          typeof update['kind'] === 'string'
            ? update['kind']
            : existing?.type === 'tool'
              ? existing.state.kind
              : undefined,
        time: {
          start: existing?.type === 'tool' ? existing.state.time.start : Date.now(),
          ...(status === 'completed' || status === 'error' ? { end: Date.now() } : {}),
        },
      },
    };
    this.state.upsertPart(record, messageId, part);
    this.emitPartUpdated(record, messageId, part);

    // ---- opencode v2 tool events -------------------------------------------
    // The TUI builds tool rows exclusively from these. `input.started` is the
    // only one that creates the row, so it must be first and exactly once.
    const deferToolCalled =
      status !== 'completed' && status !== 'error' && hasStreamingJsonFragmentInput(merged);
    if (!existing) {
      this.emitToolCreatedEvents(record, messageId, id, name, normalized, !deferToolCalled);
      if (deferToolCalled) this.deferredToolCalled.add(toolKey);
    } else if (this.deferredToolCalled.has(toolKey)) {
      if (!deferToolCalled) {
        this.deferredToolCalled.delete(toolKey);
        this.sink.emit({
          type: EVENT.toolInputEnded,
          data: {
            sessionID: record.session.id,
            assistantMessageID: messageId,
            id,
            text: toolInputSummary(normalized),
          },
          location: this.location,
        });
        this.sink.emit({
          type: EVENT.toolCalled,
          data: {
            sessionID: record.session.id,
            assistantMessageID: messageId,
            id,
            input: normalized === undefined ? {} : normalized,
            executed: true,
            state: undefined,
          },
          location: this.location,
        });
      }
    } else if (JSON.stringify(normalized ?? null) !== JSON.stringify(lastInput)) {
      // ★ The row was created with the input of its FIRST frame — and agents stream that
      // input. `dsh --profile <profile>` announces a bash call with
      // `rawInput: {arguments: '{"'}` and fills the command in over the following frames;
      // because `tool.called` was only ever sent for a NEW part, the client kept the empty
      // snapshot and showed "Writing command…" for a call that had long since finished
      // (measured: one `tool.called` per call, carrying `{"arguments": "{\""`).
      // Re-send it whenever the input actually changed: that is what the client re-reads.
      this.sink.emit({
        type: EVENT.toolCalled,
        data: {
          sessionID: record.session.id,
          assistantMessageID: messageId,
          id,
          input: normalized === undefined ? {} : normalized,
          executed: true,
          state: undefined,
        },
        location: this.location,
      });
    }
    // A finished call must end EVERY progress indicator, and the client's activity
    // summary ("Sending", the per-turn spinner and its "Sending · Ns" counter) only
    // goes quiet when `message.updated` says the message is completed. A failed tool is
    // finished exactly like a successful one: dsh's `Write` answers
    // `[tool error: FS_STALE_VERSION]`, and that turn then showed a spinner forever.
    // This does not excuse the turn — `executionStarted` already marked the session
    // busy, and `endTurn` sets the real end time and the outcome.
    if (status === 'completed' || status === 'error') {
      this.markMessageCompleted(record, messageId);
    }

    const toolResult = part.type === 'tool' ? part.state.output : undefined;
    if (status === 'completed') {
      this.emitToolSuccessEvent(record, messageId, id, mergedMetadata, displayText(toolResult) ?? '');
      if (existing?.type !== 'tool' || existing.state.status !== 'completed') {
        const locations = this.toolLocations.get(callId) ?? update['locations'];
        this.onToolCompleted?.(record, {
          toolName: name,
          ...(typeof reportedName === 'string' ? { reportedName } : {}),
          input: normalized,
          ...(locations !== undefined ? { locations } : {}),
          metadata: mergedMetadata,
        });
      }
      this.toolLocations.delete(callId);
    } else if (status === 'error') {
      this.toolLocations.delete(callId);
      this.sink.emit({
        type: EVENT.toolFailed,
        data: {
          sessionID: record.session.id,
          assistantMessageID: messageId,
          id,
          executed: true,
          // A STRUCTURED error, not a string: opencode v2's tool part declares
          // `state.error: SessionError.Error` = `{type, message}`, and its `InlineTool`
          // renders `stripAnsi(props.part.state.error.message)`. A bare string there made
          // that read `undefined` and the whole TUI died with
          // "Expected a `string`, got `undefined`" the moment any tool failed.
          // ★ Never `String(anObject)`. `part.state.output` is the tool's RAW output, which
          // is frequently a record (`{formatted_output, exit_code}` from a shell, a JSON error
          // body from a backend), and `String({})` is the literal text "[object Object]" —
          // which is what a user saw on a failed tool card. `displayText` keeps a string as it
          // is and serialises anything else; the fallback only applies when there is nothing.
          error: { type: 'tool', message: toolError(update) ?? displayText(toolResult) ?? 'tool failed' },
          metadata: mergedMetadata,
          ...toolFailedContent(part.type === 'tool' ? part.state.error : undefined),
        },
        location: this.location,
      });
    }

    if (name === 'task') {
      const byChild = this.children.get(record.session.id);
      if (byChild) {
        for (const pending of byChild.values()) {
          if (this.childCards.has(`${record.session.id}:${pending.childSessionId}`)) continue;
          const card = this.childCard(record.session.id, pending);
          if (!card) continue;
          const childTargetId = this.visibleChildTarget(record.session.id, pending.childSessionId);
          this.emitChildCardUpdate(record, pending, card, childTargetId);
          if (card.original) this.onChildCardMatched?.(record, pending.childSessionId, card.original);
        }
      }
    }
  }

  private emitToolCreatedEvents(
    record: SessionRecord,
    messageId: string,
    id: string,
    name: string,
    normalized: unknown,
    emitCalled = true,
  ): void {
    this.sink.emit({
      type: EVENT.toolInputStarted,
      data: { sessionID: record.session.id, assistantMessageID: messageId, id, name },
      location: this.location,
    });
    this.sink.emit({
      type: EVENT.toolInputEnded,
      data: {
        sessionID: record.session.id,
        assistantMessageID: messageId,
        id,
        text: toolInputSummary(normalized),
      },
      location: this.location,
    });
    if (!emitCalled) return;
    this.sink.emit({
      type: EVENT.toolCalled,
      data: {
        sessionID: record.session.id,
        assistantMessageID: messageId,
        id,
        // The client stores `running`/`completed` inputs as a record and runs
        // `Object.entries` over it; `null`/`undefined` crashes the whole TUI
        // ("Object.entries requires that input parameter not be null or undefined").
        // A tool whose first frame carries no input still gets an empty record, and
        // the real input arrives (and replaces it) with the next update.
        input: normalized === undefined ? {} : normalized,
        executed: true,
        state: undefined,
      },
      location: this.location,
    });
  }

  private emitToolSuccessEvent(
    record: SessionRecord,
    messageId: string,
    id: string,
    metadata: Record<string, unknown>,
    text: string,
  ): void {
    this.sink.emit({
      type: EVENT.toolSuccess,
      data: {
        sessionID: record.session.id,
        assistantMessageID: messageId,
        id,
        executed: true,
        metadata,
        // `content` is REQUIRED here and must be non-empty (`Schema.NonEmptyArray`), so a tool
        // that produced nothing still gets one empty text entry instead of `[]`.
        content: [{ type: 'text', text }],
        resultState: undefined,
      },
      location: this.location,
    });
  }

  private markMessageCompleted(record: SessionRecord, messageId: string): void {
    const message = this.state.getMessage(record, messageId);
    if (message && message.time.completed === undefined) {
      message.time = { ...message.time, completed: Date.now() };
      this.sink.emit({
        type: EVENT.messageUpdated,
        data: { sessionID: record.session.id, messageID: messageId, completed: true },
        location: this.location,
      });
    }
  }

  /**
   * ACP `plan` updates → completed `todowrite` tool part.
   *
   * OpenCode v2.1+ renders `# Todos` cards and the right-hand `<SidebarTodo>` panel
   * client-side from the latest completed `todowrite` tool part's `state.input.todos`
   * (`packages/tui/src/util/todo.ts`). When a `plan` arrives outside an active turn,
   * log it without starting a phantom busy turn.
   */
  private applyPlan(record: SessionRecord, update: SessionUpdate): void {
    const todos = normalizePlanEntries(update['entries']);
    if (!todos) return;
    const messageId = this.activeMessage.get(record.session.id);
    if (!record.busy || !messageId) {
      this.log(`[bridge] ACP plan update (${todos.length} entries) outside an active turn`);
      return;
    }

    this.ensureStep(record, messageId);
    this.closeOpenTextParts(record, messageId);

    const id = this.state.newId('prt');
    const now = Date.now();
    const input = { todos };
    const part: Part = {
      id,
      sessionID: record.session.id,
      messageID: messageId,
      type: 'tool',
      callID: `plan_${id}`,
      tool: 'todowrite',
      state: {
        status: 'completed',
        input,
        metadata: {},
        time: { start: now, end: now },
      },
    };
    this.state.upsertPart(record, messageId, part);
    this.emitPartUpdated(record, messageId, part);
    this.emitToolCreatedEvents(record, messageId, id, 'todowrite', input);
    this.markMessageCompleted(record, messageId);
    this.emitToolSuccessEvent(record, messageId, id, {}, '');
  }

  private emitPartUpdated(record: SessionRecord, messageId: string, part: Part): void {
    const time = Date.now();
    this.sink.emit({
      type: EVENT.messagePartUpdated,
      data: { sessionID: record.session.id, messageID: messageId, part, time },
      location: this.location,
    });
    // Frames stamped `time.now()` are what fill the client's "Sending · Ns" counter.
    // Every part update is a frame, so an unstamped one leaves that counter spinning
    // at whatever it last read; the stale-tool case below depends on it stopping.
    this.sink.emit({ type: EVENT.sessionTimeUpdated, data: { sessionID: record.session.id, time }, location: this.location });
    this.state.touch(record.session.id);
  }
}

/**
 * ACP statuses are free-form strings in practice. Map conservatively: an
 * unknown status becomes `running`, never `completed`, so the UI keeps showing
 * activity instead of claiming a tool finished when it did not.
 */
/**
 * Is this input obviously a placeholder? opencode's pending frame carries `{}` (or
 * only `{cwd}`) and the command/query arrives with `in_progress`; publishing the
 * placeholder is what pinned every shell card to "Writing command…".
 *
 * `undefined` is NOT partial: a tool that never sends an input has nothing to wait
 * for.
 */
export function isPartialToolInput(input: unknown): boolean {
  if (input === undefined || input === null) return false;
  if (typeof input === 'string') return input.trim() === '' || looksLikeJsonFragment(input);
  if (Array.isArray(input)) return false;
  if (typeof input === 'object') {
    const keys = Object.keys(input as Record<string, unknown>);
    if (keys.length === 0) return true;
    if (hasStreamingJsonFragmentInput(input)) return true;
    return keys.every((key) => WORKDIR_KEY_SET.has(key.toLowerCase()));
  }
  return false;
}

/**
 * Does `input` carry only an unfinished JSON fragment in `arguments` (plus optional workdir keys)?
 *
 * opencode v2.6.7's client store ignores `session.tool.called` once a tool leaves `"streaming"`,
 * so emitting `session.tool.called` on `{ arguments: '{"' }` freezes the card before the real
 * command arrives on the next update.
 */
function hasStreamingJsonFragmentInput(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const record = input as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) return false;
  let sawFragment = false;
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (WORKDIR_KEY_SET.has(lower)) continue;
    if (lower === 'arguments') {
      const val = record[key];
      if (typeof val === 'string' && (val.trim() === '' || looksLikeJsonFragment(val))) {
        sawFragment = true;
        continue;
      }
    }
    return false;
  }
  return sawFragment;
}

/** `rawOutput.metadata` plus synthesized `metadata.files` from ACP diffs or edit inputs. */
export function toolMetadata(
  update: SessionUpdate,
  options?: Omit<SynthesizeDiffOptions, 'update'>,
): Record<string, unknown> {
  const raw = update['rawOutput'];
  const rawMeta =
    raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as { metadata?: unknown }).metadata &&
    typeof (raw as { metadata?: unknown }).metadata === 'object' &&
    !Array.isArray((raw as { metadata?: unknown }).metadata)
      ? ((raw as { metadata: Record<string, unknown> }).metadata)
      : {};
  const files = synthesizeMetadataFiles({ update, ...options });
  return files ? { ...rawMeta, files } : rawMeta;
}

/** `rawOutput.error` is the agent's own reason a tool failed. */
/** The text a completed call produced, if this frame carries it. */
function pickOutput(update: SessionUpdate): { output?: string } {
  const output = toolOutput(update);
  return output === undefined ? {} : { output };
}

/**
 * The `content` field of a `session.tool.failed` event: present only when there is something
 * to put in it.
 *
 * ★ `[]` is not a legal value. The spec declares `content` a `NonEmptyArray(Tool.Content)`
 * (`minItems: 1`; optional on `failed`, required on `success`), and opencode v2.3's client
 * acts on that: with image preview off — the default — it rewrites tool content through
 * `[r(n[0]), ...n.slice(1).map(r)]`, and `r` reads `n[0].type`. On `[]` that is
 * `undefined.type`, the handler throws (`TypeError: undefined is not an object (evaluating
 * 'd.type')`, logged by the TUI as an uncaught exception), and every later event in the
 * same dispatch — including `session.execution.interrupted`, which is what clears the
 * spinner — is lost. Measured: double-Esc on a turn with a shell tool in flight left the
 * prompt footer on `esc interrupt` and the tool row spinning, while the bridge had closed
 * the turn and `/api/session/active` was empty.
 */
function toolFailedContent(text: string | undefined): { content?: Array<{ type: 'text'; text: string }> } {
  return text ? { content: [{ type: 'text', text }] } : {};
}

/**
 * A human-readable string for a tool's raw output.
 *
 * `String(value)` is wrong for anything but a primitive: the bridge's tool output is often an
 * object (`{formatted_output, exit_code}`), and the user saw exactly `[object Object]` on a
 * failed card. JSON keeps the fields visible; an empty object yields undefined so the caller's
 * own fallback applies instead of a meaningless `{}`.
 */
function displayText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value.length > 0 ? value : undefined;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    const text = JSON.stringify(value);
    if (text && text !== '{}' && text !== '[]') return text;
  } catch {
    /* a cyclic record cannot be rendered */
  }
  return undefined;
}

export function toolError(update: SessionUpdate): string | undefined {
  const raw = update['rawOutput'];
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const error = (raw as { error?: unknown }).error;
    if (typeof error === 'string' && error.length > 0) return error;
  }
  return undefined;
}

/**
 * Argument names that ARE the value the client reads, compared without case.
 *
 * ACP says `rawInput` is "any JSON value" and gives `kind` as the display category, so an
 * agent may name its arguments anything — `file_path`, `filePath`, `Path`. Case matters to
 * the TUI, which reads exactly `input.path` / `input.content` / `input.offset` / `input.limit`
 * / `input.command` (`packages/tui/src/routes/session/index.tsx`). Measured on `agy acp`
 * (2026-11-29): `write_file` sends `{Path, Content}`, `edit_file` `{Path, Target, Replacement}`,
 * `read_file` `{Path, StartLine, EndLine}`, `run_command` `{CommandLine}` — every one of them
 * rendered an empty card (a Write card drew a single empty line numbered `1`).
 */
/** The whole new body of a write. Deliberately excludes `target`/`replacement`. */
const CONTENT_KEYS = ['content', 'file_text', 'new_content', 'text', 'newtext', 'new_str'] as const;
/** One half of an old/new edit pair: its presence means this is an EDIT, not a write. */
const OLD_SIDE_KEYS = ['old_string', 'oldtext', 'old_str', 'target'] as const;
export const COMMAND_KEYS = ['command', 'commandline', 'cmd', 'script', 'shell'] as const;
const START_LINE_KEYS = ['startline', 'start_line'] as const;
const END_LINE_KEYS = ['endline', 'end_line'] as const;
/** `<Glob>` / `<Grep>` read `input.pattern`; a code-search tool may name it anything. */
export const PATTERN_KEYS = ['pattern', 'regex', 'file_pattern', 'glob', 'query', 'search'] as const;
/** `<WebSearch>` reads `input.query`. */
export const QUERY_KEYS = ['query', 'search_query', 'q'] as const;
/** `<WebFetch>` reads `input.url`. */
export const URL_KEYS = ['url', 'uri'] as const;
/** `<Shell>` renders `cd <workdir> && <command>` from `input.workdir`. */
const WORKDIR_KEYS = ['workdir', 'working_directory', 'workingdirectory', 'cwd'] as const;
const WORKDIR_KEY_SET = new Set<string>(WORKDIR_KEYS);
/** `<Subagent>` reads `input.description` and `input.agent` (`TypeName` / `subagent_type`). */
const SUBAGENT_DESCRIPTION_KEYS = ['description', 'role', 'title', 'name'] as const;
const SUBAGENT_PROMPT_KEYS = ['prompt', 'brief'] as const;
const SUBAGENT_AGENT_KEYS = ['agent', 'subagent_type', 'subagenttype', 'typename'] as const;
const CHILD_SESSION_ID_KEYS = [
  'conversation_id',
  'conversationid',
  'childsessionid',
  'child_session_id',
  'sessionid',
  'session_id',
  'subagent',
] as const;

function addClientStringKey(
  record: Record<string, unknown>,
  added: Record<string, unknown>,
  targetKey: string,
  sourceKeys: readonly string[],
): void {
  if (Object.prototype.hasOwnProperty.call(record, targetKey)) return;
  const value = valueByKeyName(record, sourceKeys);
  if (typeof value === 'string' && value.trim().length > 0) added[targetKey] = value;
}

function hasStringByKeyName(record: Record<string, unknown>, names: readonly string[]): boolean {
  return typeof valueByKeyName(record, names) === 'string';
}

function numberByKeyName(record: Record<string, unknown>, names: readonly string[]): number | undefined {
  const value = valueByKeyName(record, names);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Add the input keys the opencode TUI reads.
 *
 * ACP declares `rawInput` as "any JSON value" and gives `kind` as the display category, so
 * an agent may name its file argument anything. The TUI, meanwhile, renders `read`/`edit`
 * rows from `input.path`, a `write` body from `input.content`, a read range from
 * `input.offset`/`input.limit`, and a shell row from `input.command`. Without this bridge
 * an agent that follows the spec shows up as an empty "Reading file…" / "Preparing edit…"
 * row, which is exactly what a `{file_path}`-shaped agent produced (measured on v2.2.0).
 *
 * Two layers, most reliable first:
 *   1. an argument NAMED like the client's field (`Path`, `CommandLine`, `StartLine`) —
 *      its key already says what it is, so it works for a relative path and for a `kind`
 *      the agent left as `other`;
 *   2. the `kind`/`title` category plus the first value that looks like a path/command.
 *
 * Only ADDS keys; never overwrites what the agent sent, and never deletes the agent's own
 * keys. An edit's old/new pair is NOT copied onto `content`: that is a snippet, not the
 * file, and it belongs in `metadata.files` (see `translate/diffs.ts`).
 */
export function withClientInputKey(input: unknown, kind: unknown, title: unknown, toolName?: string): unknown {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  const k = typeof kind === 'string' ? kind.toLowerCase() : '';
  const t = typeof title === 'string' ? title.toLowerCase() : '';
  const wantsPath = ['read', 'edit', 'delete', 'move', 'write'].includes(k) || ['read', 'edit'].includes(t);
  const isExecuteLike = k === 'execute' || t === 'bash' || t === 'shell';
  const added: Record<string, unknown> = {};

  if (typeof record['path'] !== 'string') {
    const named = valueByKeyName(record, PATH_KEYS);
    const path = typeof named === 'string' && named.length > 0 ? named : wantsPath ? firstPathLike(record) : undefined;
    if (path) added['path'] = path;
  }
  if (typeof record['content'] !== 'string' && !hasStringByKeyName(record, OLD_SIDE_KEYS)) {
    const content = valueByKeyName(record, CONTENT_KEYS);
    if (typeof content === 'string') added['content'] = content;
  }
  if (typeof record['command'] !== 'string') {
    const named = valueByKeyName(record, COMMAND_KEYS);
    const fromKey =
      typeof named === 'string' && named.trim().length > 0 && !looksLikeJsonFragment(named) ? named : undefined;
    const command = fromKey ?? (isExecuteLike ? firstCommand(record) : undefined);
    if (command) added['command'] = command;
  }
  // ACP's read range is `StartLine`/`EndLine`; the TUI draws `:offset-(offset+limit-1)`.
  const start = numberByKeyName(record, START_LINE_KEYS);
  const end = numberByKeyName(record, END_LINE_KEYS);
  if (typeof record['offset'] !== 'number' && start !== undefined && start > 0) added['offset'] = start;
  if (typeof record['limit'] !== 'number' && start !== undefined && end !== undefined && start > 0 && end >= start) {
    added['limit'] = end - start + 1;
  }
  if (!isCanonicalTodoArray(record['todos'])) {
    const todos = extractChecklistTodos(record);
    if (todos) added['todos'] = todos;
  }
  // Scope card-specific aliases to the resolved card so generic tools are not polluted
  // and `query`/`search` only feed `input.pattern` on non-websearch search cards.
  const normalizedTool = toolName?.toLowerCase();
  const isCodeSearchTool =
    normalizedTool === 'glob' ||
    normalizedTool === 'grep' ||
    (normalizedTool === undefined && k === 'search');
  const isWebsearch = normalizedTool === 'websearch';
  const isWebfetch = normalizedTool === 'webfetch' || (normalizedTool === undefined && k === 'fetch');
  const isShell = normalizedTool === 'shell' || normalizedTool === 'bash' || (normalizedTool === undefined && isExecuteLike);
  const isSubagent = normalizedTool === 'task' || normalizedTool === 'subagent';
  if (isCodeSearchTool) addClientStringKey(record, added, 'pattern', PATTERN_KEYS);
  if (isWebsearch) addClientStringKey(record, added, 'query', QUERY_KEYS);
  if (isWebfetch) addClientStringKey(record, added, 'url', URL_KEYS);
  if (isShell) addClientStringKey(record, added, 'workdir', WORKDIR_KEYS);
  if (isSubagent) {
    addClientStringKey(record, added, 'description', SUBAGENT_DESCRIPTION_KEYS);
    addClientStringKey(record, added, 'agent', SUBAGENT_AGENT_KEYS);
  }
  return Object.keys(added).length === 0 ? input : { ...record, ...added };
}

/**
 * The value that can stand in for `input.command`, or undefined while it is still streaming.
 *
 * An agent may announce a tool with its arguments half-arrived — measured with
 * `dsh --profile <profile>`, whose first `tool_call` for a bash tool carried
 * `rawInput: {arguments: '{"'}` and filled the rest in on the following update. Taking the
 * first string there put `{"` on screen as the command, which is the `$ {` the owner saw.
 * So a value that is an unfinished JSON fragment (`{`, `[`, or a string that will not parse
 * as an object of arguments) is skipped rather than displayed.
 */
function firstCommand(record: Record<string, unknown>): string | undefined {
  for (const value of Object.values(record)) {
    if (typeof value !== 'string' || value.trim().length === 0) continue;
    if (looksLikeJsonFragment(value)) continue;
    return value;
  }
  return undefined;
}

/** A string that is (or may still become) a serialized argument object, not a command. */
function looksLikeJsonFragment(value: string): boolean {
  const head = value.trimStart();
  if (head.startsWith('{') || head.startsWith('[')) return true;
  return false;
}

/** The first value that looks like a filesystem path, whatever key the agent used. */
function firstPathLike(record: Record<string, unknown>): string | undefined {
  for (const value of Object.values(record)) {
    if (typeof value === 'string' && /^(?:\/|~\/|\.{1,2}\/)/.test(value) && value.length > 1) return value;
  }
  return undefined;
}

/**
 * ACP: a `tool_call`'s status "defaults to `pending`", while on a `tool_call_update` an
 * omitted field means "unchanged" (the caller keeps the previous state and never asks here).
 */
export function mapToolStatus(status: unknown): 'pending' | 'running' | 'completed' | 'error' {
  switch (String(status ?? '').toLowerCase()) {
    case 'pending':
      return 'pending';
    case 'completed':
    case 'success':
      return 'completed';
    case 'failed':
    case 'error':
      return 'error';
    case 'in_progress':
    case 'running':
      return 'running';
    // Not a status ACP defines on the wire (tool calls are pending / in_progress /
    // completed / failed), but agents do send it, and the old default made it
    // 'running' — a spinner that never stops.
    case 'cancelled':
    case 'canceled':
      return 'error';
    // ACP's stated default for a `tool_call` that names no status.
    default:
      return 'pending';
  }
}

/** Best-effort extraction of a tool's textual result from an ACP update. */
/** The tool names agents use for a delegated agent, as measured (see `applyToolCall`). */
/**
 * The name opencode's TUI renders a tool card with.
 *
 * ★ The TUI picks its row component by NAME (`packages/tui/src/mini/tool.ts`: `write`, `edit`,
 * `read`, `shell`, `grep`, …) and falls back to `${name} ${JSON.stringify(input)}` for anything it
 * does not recognise. Measured with `qwen --acp`, whose file write is named `WriteFile`: the
 * collapsed card read `WriteFile {"path":"…","content":"package service\n\nimport ( …"}`, i.e. the
 * whole new file in the caption, and expanding it showed the same content again.
 *
 * ACP's `kind` is the portable answer — the spec defines it as the tool's category (`edit`, `read`,
 * `search`, `execute`, `fetch`, `delete`, `move`) precisely so a client can pick a presentation
 * without knowing the agent's vocabulary. So: keep a name the TUI already knows, otherwise map the
 * kind, otherwise leave the agent's word alone (the fallback is honest, it is just not pretty).
 *
 * `edit` covers both "rewrite the file" and "patch part of it"; the agent's own name decides which,
 * because only that distinguishes a whole-file write from an edit.
 */
const MANAGEMENT_TOOL = /agent|message|job|task_|_task|manager|delegate/i;

/**
 * A name that spells out WEB search. It must win before the `query`/`search`-means-grep
 * rules: measured across 15 live sessions, every `search_web` call carrying `{ query }`
 * was routed to `<Grep>` and stuck on "Searching content…".
 */
const WEB_SEARCH_NAME = /(^|[^a-z])(web[_ -]?search|search[_ -]?web)([^a-z]|$)/;

/**
 * A name that spells out file-finding. It must win over the `pattern`-means-grep shape:
 * `<Glob>` and `<Grep>` both read `input.pattern`, and only the name says WHICH search —
 * OpenCode v2 renders `<Glob>` for file-finding and has no content-search confusion there.
 * The separator class includes a space because an agent may omit `name`, and the fallback
 * name is then the human title: `find_files` arrives as `Find files` (`name` is optional
 * in the ACP schema).
 */
const GLOB_NAME = /(^|[^a-z])(glob|find[_ -]?files|list[_ -]?files)([^a-z]|$)/;

/**
 * `apply_patch` names a MULTI-file change. `<Edit>` renders only `metadata.files[0]`,
 * `<ApplyPatch>` renders every entry — so a patch-named call must never land on `edit`,
 * even when its shape (one path + an old/new pair) looks like a plain edit.
 */
const PATCH_NAME = /(^|[^a-z])apply[^a-z0-9]*patch([^a-z]|$)/;

const NATIVE_TOOL_NAMES = new Set([
  'bash', 'shell', 'edit', 'write', 'read', 'list', 'glob', 'grep', 'webfetch', 'websearch',
  'task', 'patch', 'batch', 'lsp', 'todowrite', 'question', 'skill', 'invalid',
]);

export type NormalizedTodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';

export interface NormalizedTodo {
  content: string;
  status: NormalizedTodoStatus;
}

const CHECKLIST_ARRAY_KEYS = ['todos', 'steps', 'plan', 'entries'] as const;
const CHECKLIST_TEXT_KEYS = ['content', 'title', 'step', 'text'] as const;
const CANONICAL_TODO_STATUSES = new Set<string>(['pending', 'in_progress', 'completed', 'cancelled']);
const CHECKLIST_STATUS_MAP: Record<string, NormalizedTodoStatus> = {
  pending: 'pending',
  todo: 'pending',
  not_started: 'pending',
  'not-started': 'pending',
  in_progress: 'in_progress',
  'in-progress': 'in_progress',
  running: 'in_progress',
  active: 'in_progress',
  done: 'completed',
  complete: 'completed',
  completed: 'completed',
  cancelled: 'cancelled',
  canceled: 'cancelled',
  skipped: 'cancelled',
  failed: 'cancelled',
};

function parseChecklistItem(item: unknown, requireKnownStatus: boolean): NormalizedTodo | undefined {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
  const obj = item as Record<string, unknown>;
  const rawText = valueByKeyName(obj, CHECKLIST_TEXT_KEYS);
  if (typeof rawText !== 'string' || rawText.trim().length === 0) return undefined;
  const rawStatus = valueByKeyName(obj, ['status']);
  const mapped = typeof rawStatus === 'string' ? CHECKLIST_STATUS_MAP[rawStatus.trim().toLowerCase()] : undefined;
  if (requireKnownStatus && !mapped) return undefined;
  return { content: rawText, status: mapped ?? 'pending' };
}

export function normalizePlanEntries(entries: unknown): NormalizedTodo[] | undefined {
  if (!Array.isArray(entries)) return undefined;
  const result: NormalizedTodo[] = [];
  for (const item of entries) {
    const todo = parseChecklistItem(item, false);
    if (todo) result.push(todo);
  }
  return result;
}

export function extractChecklistTodos(input: unknown): NormalizedTodo[] | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  for (const key of CHECKLIST_ARRAY_KEYS) {
    const rawList = valueByKeyName(record, [key]);
    if (!Array.isArray(rawList) || rawList.length === 0) continue;
    const parsed: NormalizedTodo[] = [];
    let valid = true;
    for (const item of rawList) {
      const todo = parseChecklistItem(item, true);
      if (!todo) {
        valid = false;
        break;
      }
      parsed.push(todo);
    }
    if (valid) return parsed;
  }
  return undefined;
}

function isCanonicalTodoArray(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const obj = item as Record<string, unknown>;
    return (
      typeof obj['content'] === 'string' &&
      obj['content'].length > 0 &&
      typeof obj['status'] === 'string' &&
      CANONICAL_TODO_STATUSES.has(obj['status'])
    );
  });
}

/**
 * Which row component opencode's TUI should draw for a tool call.
 *
 * ★ The TUI picks it by NAME (`packages/tui/src/mini/tool.ts`: `write`, `edit`, `read`, `shell`,
 * `grep`, …) and falls back to `${name} ${JSON.stringify(input)}` for any name it does not know.
 * Agents name their tools however they like and describe them badly, so the name alone is not
 * enough. Measured across the matrix, one file write arrives as five different shapes:
 *
 *   `opencode acp`   name `write`,  title `write`,            kind `edit`
 *   `qwen --acp`     no name,       title `WriteFile`,        kind `edit`
 *   `gemini --acp`   no name,       title `Writing to ../…`,  kind `edit`
 *   `pi-acp`         no name,       title `write`,            kind `edit`
 *   `dsh --profile acp`  no name,   title `write`,            kind `other`
 *
 * and a shell command as four more (`bash`/`other`, `Shell`/`execute`, `run_command`/`execute`,
 * and — worst — pi-acp's `echo probe`/`execute`, where the "name" is the command ITSELF). A bridge
 * that forwards any of those verbatim puts the entire new file into the collapsed caption.
 *
 * So the decision is layered, most reliable first:
 *   1. a name the TUI already knows — nothing to do;
 *   2. the SHAPE of `rawInput`: `command`/`cmd` means shell, `path`+`content` means write,
 *      `path`+`old_string` means edit, `pattern` means grep. Field names are far more stable
 *      across adapters than tool names, and they are what the tool will actually DO;
 *   3. the agent's own word, read as a verb (`WriteFile`, `ReadFile`, `run_command`, `bash`);
 *   4. `kind`, the ACP category — only as a last resort, because it is the least specific
 *      (`dsh` sends `other` for everything, `codex-acp` sends `read` for a shell command).
 */
export function hasDiffContent(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) => block !== null && typeof block === 'object' && !Array.isArray(block) && (block as { type?: unknown }).type === 'diff',
  );
}

export function inferToolName(reported: string, kind: unknown, input: unknown, content?: unknown): string {
  if (NATIVE_TOOL_NAMES.has(reported)) return reported;
  const words = reported.toLowerCase();
  if (WEB_SEARCH_NAME.test(words)) return 'websearch';
  if (PATCH_NAME.test(words)) return 'patch';

  const fromShape = toolNameFromInput(input, kind);
  if (hasDiffContent(content) && fromShape !== 'write') return 'edit';
  if (fromShape) {
    // A name that contradicts the shape is usually the agent's own alias for the same act
    // (`WriteFile` with `{path, content}`); the shape wins because it is what runs.
    // The one exception is grep vs glob: both cards read `input.pattern`, so the shape
    // cannot tell them apart and only the name can.
    if (fromShape === 'grep' && GLOB_NAME.test(words)) return 'glob';
    return fromShape;
  }

  // ★ A tool that MANAGES other agents or jobs (`list_agents`, `send_message`, `job_list`,
  // `subagent_manager`) is not itself a file/shell/search tool: its name merely contains a word
  // that looks like one. The TUI's generic card is the right rendering for it, so it keeps its name.
  if (MANAGEMENT_TOOL.test(reported)) return reported;

  // ★ Two vocabularies, because `kind: "other"` is the spec's "I cannot classify this" and one
  // must not read generic English into a tool name on that basis: `echo-open` became `read`
  // because it contains `open`. With a directional `kind`, any of the usual verbs may refine it;
  // with `other`, only an unambiguous name — one that SPELLS OUT the act (`bash`, `exec_command`,
  // `WriteFile`, `read_file`) — is trusted. `dsh --profile acp` sends `other` for everything, so
  // refusing to read the name at all would leave its shell rows on the generic card.
  const directional =
    kind === undefined || kind === null || (typeof kind === 'string' && kind.toLowerCase() !== 'other');
  // Multi-word prose titles (e.g. "Create options widget for news summary") under
  // `kind: "other"` are human captions, not tool identifiers; keep only explicit
  // file-finding names ("Find files", "List files").
  const trimmed = words.trim();
  if (!directional && /\s/.test(trimmed)) {
    return /^(?:find|list)\s+files$/.test(trimmed) ? 'glob' : reported;
  }
  // `\b` does not fire between `exec` and `_` (`exec_command`), so separators are explicit.
  if (/(^|[^a-z])(exec|shell|bash|command)([^a-z]|$)/.test(words)) return 'shell';
  if (/(^|[^a-z])(write|writefile|overwrite)([^a-z]|$)/.test(words)) return 'write';
  if (directional && /(^|[^a-z])(create|save)([^a-z]|$)/.test(words)) return 'write';
  if (/(^|[^a-z])(read|readfile)([^a-z]|$)/.test(words)) return 'read';
  if (!directional) {
    if (GLOB_NAME.test(words)) return 'glob';
    if (/(^|[^a-z])(run|list|find)([^a-z]|$)/.test(words)) return reported;
    if (/(^|[^a-z])(grep|search)([^a-z]|$)/.test(words)) return 'grep';
    if (/(^|[^a-z])patch([^a-z]|$)/.test(words)) return 'patch';
    if (/(^|[^a-z])edit([^a-z]|$)/.test(words)) return 'edit';
    return reported;
  }
  if (/(^|[^a-z])(run|open|view|cat)([^a-z]|$)/.test(words)) return 'shell';
  if (/(^|[^a-z])(edit|replace_in)([^a-z]|$)/.test(words)) return 'edit';
  // OpenCode v2 has no `list` renderer — file-finding names land on `glob`, the card that
  // actually exists (`<Glob>` reads `input.pattern`).
  if (/(^|[^a-z])(glob|ls|list|find)([^a-z]|$)/.test(words)) return 'glob';
  if (/(^|[^a-z])(grep|search|rg)([^a-z]|$)/.test(words)) return 'grep';
  if (/(^|[^a-z])(fetch|http|url|web)([^a-z]|$)/.test(words)) return 'webfetch';

  switch (kind) {
    case 'read':
      return 'read';
    case 'search':
      return 'grep';
    case 'execute':
      return 'shell';
    case 'fetch':
      return 'webfetch';
    case 'delete':
    case 'move':
      return 'patch';
    case 'edit':
      return 'edit';
    default:
      return reported;
  }
}

/**
 * A name locked as `edit` whose metadata carries MORE THAN ONE file is really a patch:
 * `<Edit>` renders only `metadata.files[0]` while `<ApplyPatch>` renders every entry, so
 * the row must move to the card that shows all the files. Monotonic — `edit` may become
 * `patch` on a later frame; a `patch` is never demoted.
 */
export function upgradeToPatchToolName(name: string, metadata: Record<string, unknown> | undefined): string {
  if (name !== 'edit') return name;
  const files = metadata?.['files'];
  return Array.isArray(files) && files.length > 1 ? 'patch' : name;
}

const GENERIC_INPUT_VALUE_LIMIT = 200;
const GENERIC_INPUT_PREVIEW_LIMIT = 120;

/**
 * Keep a long primitive input string from becoming the whole caption of the TUI's
 * generic tool card.
 *
 * opencode's TUI renders an unknown tool with `genericToolSummary`, which calls
 * `primitiveInputSummary(input)` and joins every top-level string/number/boolean into
 * the one-line header. A DSH `compress` call carries its full block summary in
 * `input.content`, so the card caption became multiple kilobytes of text. Keep a short
 * preview in the original primitive field and move the full value into a nested object:
 * the TUI's summary ignores objects, while expanding the card renders the full value.
 * Known tools are untouched because their card renderers read those fields directly.
 */
export function compactLongGenericInput(name: string, input: unknown): unknown {
  if (NATIVE_TOOL_NAMES.has(name)) return input;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input;
  const record = input as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...record };
  for (const [key, value] of Object.entries(record)) {
    if (typeof value !== 'string' || value.length <= GENERIC_INPUT_VALUE_LIMIT) continue;
    const firstLine = value
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? value.trim();
    const preview =
      firstLine.length > GENERIC_INPUT_PREVIEW_LIMIT
        ? `${firstLine.slice(0, GENERIC_INPUT_PREVIEW_LIMIT - 1)}…`
        : firstLine;
    next[key] = preview;
    next[`${key}Full`] = { text: value };
    changed = true;
  }
  return changed ? next : input;
}

/**
 * Normalize client input keys, synthesize/preserve `metadata.files`, and apply the
 * monotonic `edit` → `patch` upgrade in one shared live/replay step.
 */
export function resolveToolPresentation(options: {
  name: string;
  rawInput: unknown;
  kind: unknown;
  title: unknown;
  update: SessionUpdate;
  prevMetadata: Record<string, unknown>;
  prevFileSource: MetadataFileSource;
  directory?: string;
}): {
  name: string;
  normalizedInput: unknown;
  metadata: Record<string, unknown>;
  fileSource: MetadataFileSource;
} {
  const normalizedInput =
    options.rawInput === undefined
      ? undefined
      : compactLongGenericInput(
          options.name,
          withClientInputKey(options.rawInput, options.kind, options.title, options.name),
        );
  const resolvedMeta = resolveToolMetadata(options.update, options.prevMetadata, options.prevFileSource, {
    toolName: options.name,
    input: normalizedInput,
    directory: options.directory,
  });
  return {
    name: upgradeToPatchToolName(options.name, resolvedMeta.metadata),
    normalizedInput,
    metadata: resolvedMeta.metadata,
    fileSource: resolvedMeta.fileSource,
  };
}

function nonEmptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

function nonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

function isNativeCardName(name: string): boolean {
  const lower = name.toLowerCase();
  return NATIVE_TOOL_NAMES.has(lower) || lower === 'apply_patch';
}

/**
 * Whether a tool call has the input/metadata its specialized OpenCode v2 card needs
 * to render instead of stalling on a placeholder spinner (e.g. `<Grep>` shows
 * "Searching content…" forever when `input.pattern` is absent, even after completion).
 */
function hasRequiredToolCardInput(
  toolName: string,
  input: unknown,
  metadata: Record<string, unknown> | undefined,
): boolean {
  const record =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : undefined;
  const meta = metadata ?? {};
  switch (toolName.toLowerCase()) {
    case 'grep':
    case 'glob':
      return nonEmptyString(record?.['pattern']);
    case 'webfetch':
      return nonEmptyString(record?.['url']);
    case 'websearch':
      return nonEmptyString(record?.['query']);
    case 'read':
    case 'write':
      return nonEmptyString(record?.['path']);
    case 'edit':
      return nonEmptyString(record?.['path']) || nonEmptyArray(meta['files']);
    case 'patch':
    case 'apply_patch':
      return (
        nonEmptyString(record?.['patchText']) ||
        nonEmptyArray(meta['files']) ||
        nonEmptyArray(meta['applied'])
      );
    case 'shell':
    case 'bash':
      return nonEmptyString(record?.['command']) || nonEmptyString(meta['shellID']);
    case 'skill':
      return nonEmptyString(record?.['id']) || nonEmptyString(meta['name']);
    default:
      return true;
  }
}

/**
 * Fall back to the first non-blank, non-native candidate name when a finalized tool call
 * lacks the field required by its inferred native card, so OpenCode v2 renders
 * `<GenericTool>` (with expandable output) instead of a stalled placeholder.
 * Returns `toolName` unchanged if no suitable candidate is available.
 */
export function fallbackToolNameForMissingCardInput(
  toolName: string,
  input: unknown,
  metadata: Record<string, unknown> | undefined,
  candidates: readonly unknown[],
): string {
  if (hasRequiredToolCardInput(toolName, input, metadata)) return toolName;
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !nonEmptyString(candidate)) continue;
    if (candidate !== toolName && !isNativeCardName(candidate)) {
      return candidate;
    }
  }
  return toolName;
}

/** The tool's category read off its argument names — the one signal that survives every adapter. */
function toolNameFromInput(input: unknown, kind: unknown): string | undefined {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const keys = new Set(Object.keys(input as Record<string, unknown>).map((key) => key.toLowerCase()));
  const has = (...names: string[]): boolean => names.some((name) => keys.has(name));
  const k = typeof kind === 'string' ? kind.toLowerCase() : '';

  // Shell first: a command field is unambiguous, whatever else travels with it.
  if (has(...COMMAND_KEYS, 'arguments')) return 'shell';
  if (extractChecklistTodos(input)) return 'todowrite';
  // `kind: "fetch"` plus a URL is fetch, and plus a query is web-search intent; `query`
  // alone otherwise stays content search, because code-search adapters name their argument `query` too.
  if (k === 'fetch' && has(...URL_KEYS)) return 'webfetch';
  if (k === 'fetch' && has(...QUERY_KEYS)) return 'websearch';
  if (has('pattern', 'regex', 'file_pattern', 'query', 'search')) return 'grep';
  if (has('glob') && !has(...CONTENT_KEYS, ...OLD_SIDE_KEYS, 'new_string')) return 'glob';
  if (has(...PATH_KEYS)) {
    if (has(...OLD_SIDE_KEYS, 'edits', 'patch')) return 'edit';
    if (has(...CONTENT_KEYS)) return 'write';
    if (has(...START_LINE_KEYS, ...END_LINE_KEYS, 'offset', 'limit')) return 'read';
    // A bare `{path}` with `kind: "edit"|"delete"|"move"` belongs to that edit/patch
    // operation (often paired with ACP `diff` blocks in `content`), not a `read`.
    if (k === 'edit' || k === 'delete' || k === 'move') return undefined;
    return 'read';
  }
  if (has(...URL_KEYS)) return 'webfetch';
  return undefined;
}

const SUBAGENT_NAME = /^(subagents?|task|agent)$/i;
const VERB_SUBAGENT_NAME = /^(?:(?:invoke|spawn|run|launch|start|delegate)_?)?(?:subagents?|task|agent)$/i;
/** `codex-acp` verb-prefixes its subagent activity instead of naming the tool. */
const SUBAGENT_VERB_TITLE = /^(start|interact with|interrupt|complete) subagent\b/i;

function childIdFromObject(obj: unknown): string | undefined {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return undefined;
  const record = obj as Record<string, unknown>;
  const direct = valueByKeyName(record, CHILD_SESSION_ID_KEYS);
  if (typeof direct === 'string' && direct.trim().length > 0) return direct.trim();
  const nestedMeta = record['metadata'];
  if (nestedMeta && typeof nestedMeta === 'object' && !Array.isArray(nestedMeta)) {
    const nested = valueByKeyName(nestedMeta as Record<string, unknown>, CHILD_SESSION_ID_KEYS);
    if (typeof nested === 'string' && nested.trim().length > 0) return nested.trim();
  }
  return undefined;
}

function childIdFromJsonText(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    return childIdFromObject(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

function contentBlockText(block: unknown): string | undefined {
  if (!block || typeof block !== 'object') return undefined;
  const b = block as { text?: unknown; content?: { text?: unknown } };
  if (typeof b.text === 'string') return b.text;
  if (typeof b.content?.text === 'string') return b.content.text;
  return undefined;
}

function extractChildSessionId(update: SessionUpdate): string | undefined {
  const raw = update['rawOutput'];
  if (typeof raw === 'string') {
    const parsed = childIdFromJsonText(raw);
    if (parsed) return parsed;
  } else {
    const fromRaw = childIdFromObject(raw);
    if (fromRaw) return fromRaw;
  }

  const fromMeta = childIdFromObject(update['metadata']) ?? childIdFromObject(update['_meta']);
  if (fromMeta) return fromMeta;

  const content = update['content'];
  if (typeof content === 'string') return childIdFromJsonText(content);
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const block of content) {
      const text = contentBlockText(block);
      if (!text) continue;
      const fromBlock = childIdFromJsonText(text);
      if (fromBlock) return fromBlock;
      texts.push(text);
    }
    if (texts.length > 1) return childIdFromJsonText(texts.join(''));
    return undefined;
  }
  const text = contentBlockText(content);
  return text ? childIdFromJsonText(text) : undefined;
}

function isSwarmAddToolCall(reported: string, input: unknown): boolean {
  if (reported.trim().toLowerCase() !== 'swarm') return false;
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const action = valueByKeyName(input as Record<string, unknown>, ['action']);
  return typeof action === 'string' && action.trim().toLowerCase() === 'add';
}

function hasSessionIdField(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const val = valueByKeyName(obj as Record<string, unknown>, ['sessionid', 'childsessionid', 'subagent']);
  return typeof val === 'string' && val.trim().length > 0;
}

export function hasChildSessionReference(update: SessionUpdate | undefined, input?: unknown): boolean {
  if (hasSessionIdField(input)) return true;
  if (!update) return false;
  const raw = update['rawOutput'];
  const rawMeta =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { metadata?: unknown }).metadata : undefined;
  return (
    hasSessionIdField(rawMeta) ||
    hasSessionIdField(update['metadata']) ||
    hasSessionIdField(update['_meta'])
  );
}

export function isSubagentToolName(
  reported: string,
  options?: { allowVerbPrefixed?: boolean },
): boolean {
  if (SUBAGENT_NAME.test(reported)) return true;
  return Boolean(options?.allowVerbPrefixed) && VERB_SUBAGENT_NAME.test(reported);
}

/** Shared live/replay tool-name resolution including gated verb-prefixed delegation tools. */
export function resolveSubagentOrInferToolName(
  reportedName: string,
  kind: unknown,
  input: unknown,
  content?: unknown,
  update?: SessionUpdate,
  childSessionUpdates?: boolean,
): string {
  if (childSessionUpdates && isSwarmAddToolCall(reportedName, input)) {
    return 'task';
  }
  const allowVerbPrefixed = Boolean(childSessionUpdates) || hasChildSessionReference(update, input);
  return isSubagentToolName(reportedName, { allowVerbPrefixed })
    ? 'task'
    : inferToolName(reportedName, kind, input, content);
}

/** Merge an incoming ACP `rawInput` update with the prior snapshot for the same call. */
export function mergeToolInput(previous: unknown, raw: unknown): unknown {
  if (raw === null || raw === undefined) return previous;
  if (
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    previous &&
    typeof previous === 'object' &&
    !Array.isArray(previous)
  ) {
    return { ...(previous as Record<string, unknown>), ...(raw as Record<string, unknown>) };
  }
  return raw;
}

export function toolOutput(update: SessionUpdate): string | undefined {
  // ★ Order and shape follow Zed, which is what the ecosystem is actually debugged
  // against (`crates/acp_thread/src/acp_thread.rs`):
  //
  //   1. the negotiated `_meta.terminal_output` dialect — the only place a *finished*
  //      command's text arrives from agents that use it (`CLIENT_CAPABILITIES` announces
  //      the key; the agent switches dialect on it), and
  //   2. `content`, because ACP defines it as the blocks shown to the user — Zed stops
  //      looking at `rawOutput` entirely once any `content` exists, and
  //   3. `rawOutput` last, pretty-printed when it is a record. Zed's `raw_output_text`
  //      does exactly that (`to_string_pretty`) instead of guessing at field names, so an
  //      agent that only sends `{output, isError}` still renders something legible
  //      without this bridge having to know any agent's private shape.
  const meta = update['_meta'] as
    | { terminal_output?: { data?: unknown }; terminal_output_delta?: { data?: unknown } }
    | undefined;
  const negotiated = meta?.terminal_output?.data ?? meta?.terminal_output_delta?.data;
  if (typeof negotiated === 'string' && negotiated.length > 0) return negotiated;

  const content = update['content'];
  if (Array.isArray(content)) {
    const text = content
      .map((block) => {
        const b = block as { type?: string; text?: string; content?: { text?: string } };
        if (typeof b.text === 'string') return b.text;
        if (b.content && typeof b.content.text === 'string') return b.content.text;
        return '';
      })
      .join('');
    if (text) return text;
  }

  const raw = update['rawOutput'];
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object') {
    // Indented, not one line: the TUI collapses a card's output to a handful of rows, so
    // structure costs nothing on screen and a single 300-character line is unreadable.
    try {
      return JSON.stringify(raw, null, 2);
    } catch {
      return undefined;
    }
  }
  return undefined;
}
