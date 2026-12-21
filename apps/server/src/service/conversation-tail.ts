import {
  CONVERSATION_STREAM_MIN_INTERVAL_MS, ConversationBlockSchema, LOCAL_MACHINE_CODE,
  type AgentId, type ConversationEvent, type ConversationResetReason, type ConversationSessionId,
} from "@orca-board/contract";
import { makeBlockId } from "../adapters/block-sanitizer.ts";
import type { LocatedSession, ProviderConversationReader, SessionLocateResult } from "../adapters/conversation-types.ts";
import { createTailCursorAtOffset, initTailCursorAtEof, readIncrementalJsonl, type JsonlTailCursor } from "../adapters/jsonl-cursor-reader.ts";
import type { FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { AgentRuntimeTarget } from "./board-service.ts";
import type { ConversationOutputStore } from "./conversation-output-store.ts";
import { applyJsonlLinesToState, createBlockStreamState, shouldFallbackToTerminal, type BlockStreamState } from "./conversation-parser.ts";
import { logUnrecognizedRecordOnce, type ParsedStreamSegment } from "./conversation-queue-state.ts";
import { buildConversationTelemetry, serializeTelemetryKey } from "./conversation-telemetry.ts";
import type { DeliveryMatcher } from "./delivery-matcher.ts";

const REMOTE_WORKING_POLL_MS = 1000;
const SESSION_RECHECK_IDLE_POLLS = 5;
const RECENT_EVENT_RING_SIZE = 200;

interface TailSubscriber { readonly buffer: ConversationEvent[]; notify: (() => void) | null; closed: boolean; }

export interface ConversationTailDeps {
  readonly agentId: AgentId; readonly logger: ServerLogger; readonly outputStore: ConversationOutputStore;
  readonly deliveryMatcher: DeliveryMatcher; readonly homeDir?: string; readonly now: () => Date; readonly warnedUnrecognizedKeys?: Set<string>;
  readonly getRuntime: () => AgentRuntimeTarget | null; readonly locateSession: (runtime: AgentRuntimeTarget) => Promise<SessionLocateResult>;
  readonly getFileReader: (runtime: AgentRuntimeTarget) => FileSliceReaderPort | null;
  readonly getProviderReader: (provider: AgentRuntimeTarget["summary"]["provider"]) => ProviderConversationReader | null;
  readonly persistSession: (session: LocatedSession, title: string | null, hasNewActivity?: boolean) => void;
  readonly snapshotKnownSessionIds: () => readonly ConversationSessionId[];
  readonly onConversationSeqAdvanced: (agentId: AgentId, seq: number) => void; readonly onEmpty: (agentId: AgentId) => void;
}

function waitForTailWake(sub: TailSubscriber, signal: AbortSignal | undefined): Promise<void> {
  if (sub.buffer.length > 0 || sub.closed || signal?.aborted === true) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => { sub.notify = null; resolve(); };
    sub.notify = (): void => { signal?.removeEventListener("abort", onAbort); sub.notify = null; resolve(); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function shouldRelocateSession(runtime: AgentRuntimeTarget, session: LocatedSession | null, idlePolls: number, forceRelocate: boolean): boolean {
  const skip = runtime.summary.machineCode === LOCAL_MACHINE_CODE && session !== null && session.fileExists && runtime.summary.status !== "working";
  return forceRelocate || session === null || (!skip && idlePolls >= SESSION_RECHECK_IDLE_POLLS);
}

function buildInitialReplayFrames(params: {
  readonly afterSeq: number | undefined; readonly currentSeq: number; readonly recentEvents: readonly ConversationEvent[];
  readonly agentId: AgentId; readonly currentSessionId: ConversationSessionId | null; readonly nowIso: string;
}): readonly ConversationEvent[] {
  if (params.afterSeq === undefined) return [];
  const oldest = params.recentEvents[0]?.seq ?? null;
  if (params.afterSeq > params.currentSeq || (oldest !== null && params.afterSeq < oldest - 1)) {
    return [{ kind: "conversation_reset", seq: params.currentSeq, serverTime: params.nowIso, agentId: params.agentId, reason: "resync", sessionId: params.currentSessionId }];
  }
  return params.recentEvents.filter((ev) => ev.seq > (params.afterSeq ?? 0));
}

export class ActiveConversationTail {
  private readonly deps: ConversationTailDeps;
  private readonly knownSessionIds: Set<ConversationSessionId>;
  private readonly warnedUnrecognizedKeys: Set<string>;
  private readonly subscribers = new Set<TailSubscriber>();
  private readonly recentEvents: ConversationEvent[] = [];
  private seq = 0;
  private currentSession: LocatedSession | null = null;
  private cursor: JsonlTailCursor | null = null;
  private cursorInitialized = false;
  private initialPollCompleted = false;
  private pendingNewSessionReadFromZero = false;
  private pendingSessionSwitchInit = false;
  private state: BlockStreamState = createBlockStreamState();
  private lastEmittedTelemetryKey: string | null = null;
  private inFallback = false;
  private idlePollsWithoutGrowth = 0;
  private pollTimer: NodeJS.Timeout | null = null;
  private polling = false;
  private pendingNudge = false;
  private pendingForceRelocate = false;
  private disposed = false;

  constructor(deps: ConversationTailDeps) {
    this.deps = deps; this.knownSessionIds = new Set(deps.snapshotKnownSessionIds());
    this.warnedUnrecognizedKeys = deps.warnedUnrecognizedKeys ?? new Set<string>();
  }
  getSeq(): number { return this.seq; }
  getCurrentSessionId(): ConversationSessionId | null { return this.currentSession?.sessionId ?? null; }
  getCurrentByteOffset(): number | null { return this.cursor !== null ? this.cursor.byteOffset : null; }
  isIdle(): boolean { return this.subscribers.size === 0 && !this.deps.deliveryMatcher.hasPending(this.deps.agentId, this.deps.now().getTime()); }
  private snapshotTelemetryKey(runtime: AgentRuntimeTarget): string {
    return serializeTelemetryKey(buildConversationTelemetry(runtime.terminal, runtime.summary.provider, this.state.telemetry));
  }

  private pushEvent(event: ConversationEvent): void {
    this.recentEvents.push(event);
    if (this.recentEvents.length > RECENT_EVENT_RING_SIZE) this.recentEvents.shift();
    for (const sub of this.subscribers) {
      if (sub.closed) continue;
      sub.buffer.push(event);
      if (sub.notify !== null) sub.notify();
    }
    if (event.seq > 0) this.deps.onConversationSeqAdvanced(this.deps.agentId, event.seq);
  }

  private emitReset(reason: ConversationResetReason, sessionId: ConversationSessionId | null): void {
    this.seq += 1;
    this.pushEvent({ kind: "conversation_reset", seq: this.seq, serverTime: this.deps.now().toISOString(), agentId: this.deps.agentId, reason, sessionId });
  }

  private emitSessionSwitch(previous: ConversationSessionId | null, next: LocatedSession): void {
    this.seq += 1;
    const nowIso = this.deps.now().toISOString();
    const divider = ConversationBlockSchema.parse({
      kind: "divider", id: makeBlockId("sw", this.seq, 0), sessionId: next.sessionId,
      timestamp: nowIso, reason: "session_switched", summary: null, previousSessionId: previous,
    });
    if (divider.kind !== "divider") return;
    this.pushEvent({ kind: "conversation_session_switched", seq: this.seq, serverTime: nowIso, agentId: this.deps.agentId, previousSessionId: previous, sessionId: next.sessionId, divider });
  }

  private emitParsedSegments(sessionId: ConversationSessionId, segments: readonly ParsedStreamSegment[]): void {
    const nowIso = this.deps.now().toISOString();
    for (const seg of segments) {
      if (seg.queueSnapshot !== null) {
        this.seq += 1;
        this.pushEvent({ kind: "conversation_queue_updated", seq: this.seq, serverTime: nowIso, agentId: this.deps.agentId, sessionId, queuedMessages: [...seg.queueSnapshot] });
      }
      if (seg.appended.length > 0) {
        this.seq += 1;
        this.pushEvent({ kind: "conversation_blocks_appended", seq: this.seq, serverTime: nowIso, agentId: this.deps.agentId, sessionId, blocks: [...seg.appended] });
      }
      for (const block of seg.updated) {
        this.seq += 1;
        this.pushEvent({ kind: "conversation_block_updated", seq: this.seq, serverTime: nowIso, agentId: this.deps.agentId, sessionId, block });
      }
      for (const hit of seg.matchedDeliveries) {
        this.seq += 1;
        this.pushEvent({ kind: "conversation_delivery_updated", seq: this.seq, serverTime: nowIso, agentId: this.deps.agentId, messageId: hit.messageId, deliveryState: "read", matchedBlockId: hit.matchedBlockId });
      }
    }
  }

  private emitTelemetryIfChanged(runtime: AgentRuntimeTarget, sessionId: ConversationSessionId | null): void {
    const telemetry = buildConversationTelemetry(runtime.terminal, runtime.summary.provider, this.state.telemetry);
    const key = serializeTelemetryKey(telemetry);
    if (this.lastEmittedTelemetryKey === key) return;
    this.lastEmittedTelemetryKey = key;
    this.seq += 1;
    this.pushEvent({ kind: "conversation_telemetry_updated", seq: this.seq, serverTime: this.deps.now().toISOString(), agentId: this.deps.agentId, sessionId, telemetry });
  }

  private async ensureLocatedSession(
    runtime: AgentRuntimeTarget, fileReader: FileSliceReaderPort, providerReader: ProviderConversationReader, forceRelocate: boolean,
  ): Promise<LocatedSession | null> {
    if (this.currentSession !== null && !forceRelocate) return this.currentSession;
    const located = await this.deps.locateSession(runtime);
    if (located.kind === "unsupported") {
      if (!this.inFallback) { this.inFallback = true; this.emitReset("fallback_to_terminal", null); }
      return null;
    }
    if (located.kind !== "located") return null;
    const prev = this.currentSession;
    const wasKnown = this.knownSessionIds.has(located.session.sessionId);
    this.knownSessionIds.add(located.session.sessionId);
    this.deps.persistSession(located.session, null, false);
    this.currentSession = located.session;
    if (prev === null && this.initialPollCompleted && !wasKnown) this.pendingNewSessionReadFromZero = true;
    if (prev !== null && prev.sessionId !== located.session.sessionId) {
      this.cursor = null; this.cursorInitialized = false; this.state = createBlockStreamState(); this.lastEmittedTelemetryKey = null; this.inFallback = false;
      if (wasKnown) { this.pendingSessionSwitchInit = true; await this.initializeCursorForSession(runtime, fileReader, providerReader, located.session); }
      else { this.deps.deliveryMatcher.anchorSessionWatermark(this.deps.agentId, located.session.sessionId, 0); this.cursorInitialized = true; }
      this.emitSessionSwitch(prev.sessionId, located.session);
    }
    return this.currentSession;
  }

  private async initializeCursorForSession(
    runtime: AgentRuntimeTarget, fileReader: FileSliceReaderPort, providerReader: ProviderConversationReader, session: LocatedSession,
  ): Promise<boolean> {
    if (this.pendingNewSessionReadFromZero) {
      this.pendingNewSessionReadFromZero = false; this.deps.deliveryMatcher.anchorSessionWatermark(this.deps.agentId, session.sessionId, 0);
      this.cursor = null; this.cursorInitialized = true; return true;
    }
    const isSwitch = this.pendingSessionSwitchInit; this.pendingSessionSwitchInit = false;
    const init = await initTailCursorAtEof(fileReader, session.filePath);
    if (!init.exists) {
      this.deps.deliveryMatcher.anchorSessionWatermark(this.deps.agentId, session.sessionId, 0);
      this.cursor = null; this.cursorInitialized = true; return false;
    }
    const nowMs = this.deps.now().getTime();
    this.deps.deliveryMatcher.anchorSessionWatermark(this.deps.agentId, session.sessionId, init.eofCompleteOffset);
    const earliestPending = this.deps.deliveryMatcher.getEarliestPendingOffset(this.deps.agentId, session.sessionId, nowMs, isSwitch);
    const rewindOffset = earliestPending !== null && earliestPending < init.eofCompleteOffset ? earliestPending : null;
    const warmupLines = rewindOffset !== null ? init.warmupLines.filter((line) => line.endOffset <= rewindOffset) : init.warmupLines;
    if (warmupLines.length > 0) {
      applyJsonlLinesToState({
        lines: warmupLines, state: this.state, reader: providerReader, agentId: this.deps.agentId,
        sessionId: session.sessionId, filePath: session.filePath, fullFilePath: session.fullFilePath,
        outputStore: this.deps.outputStore, deliveryMatcher: null,
        ...(this.deps.homeDir !== undefined ? { homeDir: this.deps.homeDir } : {}), nowMs,
      });
    }
    if (rewindOffset !== null) {
      this.cursor = await createTailCursorAtOffset(fileReader, session.filePath, rewindOffset);
      this.cursorInitialized = true; this.lastEmittedTelemetryKey = this.snapshotTelemetryKey(runtime);
      return true;
    }
    this.cursor = init.cursor; this.cursorInitialized = true; this.lastEmittedTelemetryKey = this.snapshotTelemetryKey(runtime);
    return false;
  }

  private async runPollBody(runtime: AgentRuntimeTarget, forceRelocate: boolean): Promise<void> {
    const nowMs = this.deps.now().getTime();
    this.deps.deliveryMatcher.hasPending(this.deps.agentId, nowMs);
    const providerReader = this.deps.getProviderReader(runtime.summary.provider);
    const fileReader = this.deps.getFileReader(runtime);
    if (providerReader === null || fileReader === null) return;
    const shouldRelocate = shouldRelocateSession(runtime, this.currentSession, this.idlePollsWithoutGrowth, forceRelocate);
    const session = await this.ensureLocatedSession(runtime, fileReader, providerReader, shouldRelocate);
    if (shouldRelocate) this.idlePollsWithoutGrowth = 0;
    if (session === null) { this.initialPollCompleted = true; return; }
    if (!this.cursorInitialized && !(await this.initializeCursorForSession(runtime, fileReader, providerReader, session))) {
      this.initialPollCompleted = true; return;
    }
    this.initialPollCompleted = true;
    const inc = await readIncrementalJsonl(fileReader, session.filePath, this.cursor);
    this.cursor = inc.nextCursor;
    if (inc.rotated) { this.state = createBlockStreamState(); this.lastEmittedTelemetryKey = null; this.inFallback = false; this.emitReset("file_rotated", session.sessionId); return; }
    if (!inc.exists || inc.lines.length === 0) {
      if (!inc.exists && session.fileExists) this.currentSession = { ...session, fileExists: false };
      this.idlePollsWithoutGrowth += 1; return;
    }
    if (!session.fileExists) this.currentSession = { ...session, fileExists: true };
    this.idlePollsWithoutGrowth = 0;
    const applied = applyJsonlLinesToState({
      lines: inc.lines, state: this.state, reader: providerReader, agentId: this.deps.agentId,
      sessionId: session.sessionId, filePath: session.filePath, fullFilePath: session.fullFilePath,
      outputStore: this.deps.outputStore, deliveryMatcher: this.deps.deliveryMatcher,
      ...(this.deps.homeDir !== undefined ? { homeDir: this.deps.homeDir } : {}), nowMs,
      onUnrecognizedRecord: (signal) => { logUnrecognizedRecordOnce({ seenKeys: this.warnedUnrecognizedKeys, logger: this.deps.logger, agentId: this.deps.agentId, session, signal }); },
    });
    this.deps.persistSession(this.currentSession ?? session, this.state.latestTitle, true);
    if (shouldFallbackToTerminal(this.state) && !this.inFallback) { this.inFallback = true; this.emitReset("fallback_to_terminal", session.sessionId); return; }
    this.emitParsedSegments(session.sessionId, applied.segments);
    this.emitTelemetryIfChanged(runtime, session.sessionId);
  }

  async pollOnce(forceRelocate = false): Promise<void> {
    if (this.disposed) return;
    if (this.polling) { this.pendingNudge = true; if (forceRelocate) this.pendingForceRelocate = true; return; }
    this.polling = true;
    try {
      const runtime = this.deps.getRuntime();
      if (runtime === null) { this.dispose(); return; }
      await this.runPollBody(runtime, forceRelocate);
    } catch (err: unknown) {
      this.deps.logger.debug("conversation_tail_poll_failed", { agentId: this.deps.agentId, error: err });
    } finally {
      this.polling = false;
      const shouldImmediate = this.pendingNudge && !this.disposed;
      const relocateNext = this.pendingForceRelocate;
      this.pendingNudge = false; this.pendingForceRelocate = false;
      this.scheduleNextPoll(shouldImmediate, relocateNext);
    }
  }

  private scheduleNextPoll(immediate: boolean, forceRelocate = false): void {
    if (this.disposed) return;
    if (this.isIdle()) { this.stopTimer(); this.deps.onEmpty(this.deps.agentId); return; }
    const runtime = this.deps.getRuntime();
    if (runtime === null) { this.dispose(); return; }
    const isRemote = runtime.summary.machineCode !== LOCAL_MACHINE_CODE;
    if (isRemote && runtime.summary.status !== "working" && !immediate) { this.stopTimer(); return; }
    const delayMs = immediate || !isRemote ? CONVERSATION_STREAM_MIN_INTERVAL_MS : REMOTE_WORKING_POLL_MS;
    this.stopTimer();
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollOnce(forceRelocate).catch((err: unknown) => { this.deps.logger.debug("conversation_tail_timer_failed", { error: err }); });
    }, delayMs);
  }

  nudge(forceRelocate: boolean): void {
    if (this.disposed || this.isIdle()) return;
    void this.pollOnce(forceRelocate).catch((err: unknown) => { this.deps.logger.debug("conversation_tail_nudge_failed", { error: err }); });
  }

  private async *drainSubscriber(sub: TailSubscriber, replay: readonly ConversationEvent[], signal: AbortSignal | undefined): AsyncGenerator<ConversationEvent, void, void> {
    try {
      for (const frame of replay) { if (signal?.aborted === true) return; yield frame; }
      while (signal?.aborted !== true && (!sub.closed || sub.buffer.length > 0)) {
        if (sub.buffer.length === 0) { await waitForTailWake(sub, signal); continue; }
        const next = sub.buffer.shift();
        if (next !== undefined) yield next;
      }
    } finally {
      sub.closed = true; this.subscribers.delete(sub);
      if (this.isIdle()) { this.stopTimer(); this.deps.onEmpty(this.deps.agentId); }
    }
  }

  subscribe(afterSeq: number | undefined, signal?: AbortSignal): AsyncGenerator<ConversationEvent, void, void> {
    const sub: TailSubscriber = { buffer: [], notify: null, closed: false };
    this.subscribers.add(sub);
    const replay = buildInitialReplayFrames({
      afterSeq, currentSeq: this.seq, recentEvents: this.recentEvents,
      agentId: this.deps.agentId, currentSessionId: this.currentSession?.sessionId ?? null, nowIso: this.deps.now().toISOString(),
    });
    this.nudge(true);
    return this.drainSubscriber(sub, replay, signal);
  }

  private stopTimer(): void { if (this.pollTimer !== null) { clearTimeout(this.pollTimer); this.pollTimer = null; } }

  dispose(): void {
    this.disposed = true; this.stopTimer();
    for (const sub of this.subscribers) { sub.closed = true; if (sub.notify !== null) sub.notify(); }
    this.subscribers.clear();
  }
}
