import {
  CONVERSATION_STREAM_MIN_INTERVAL_MS, LOCAL_MACHINE_CODE,
  type AgentId, type ConversationEvent, type ConversationResetReason, type ConversationSessionId,
} from "@orca-board/contract";
import type { LocatedSession, ProviderConversationReader, SessionLocateResult } from "../adapters/conversation-types.ts";
import { createTailCursorAtOffset, initTailCursorAtEof, readIncrementalJsonl, type JsonlTailCursor } from "../adapters/jsonl-cursor-reader.ts";
import type { FileSliceReaderPort } from "../adapters/local-file-slice-reader.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import type { AgentRuntimeTarget } from "./board-service.ts";
import type { ConversationOutputStore } from "./conversation-output-store.ts";
import { applyJsonlLinesToState, createBlockStreamState, shouldFallbackToTerminal, type BlockStreamState } from "./conversation-parser.ts";
import { logUnrecognizedRecordOnce, type ParsedStreamSegment } from "./conversation-queue-state.ts";
import { buildConversationTelemetry, serializeTelemetryKey, type ExplainedConversationTelemetry } from "./conversation-telemetry.ts";
import { buildInitialReplayFrames, buildSessionSwitchedEvent, drainTailSubscriber, waitForPromiseOrAbort, type TailSubscriber } from "./conversation-tail-stream.ts";
import { hasAgentReply, pageShowsMiss } from "./conversation-unknown-reason.ts";
import type { DeliveryMatcher } from "./delivery-matcher.ts";

const REMOTE_WORKING_POLL_MS = 1000;
const RECENT_EVENT_RING_SIZE = 200;
/** Shortest pause between two lookups made only to correct a page while a session is already being followed. */
const PAGE_CORRECTION_LOOKUP_GAP_MS = 3000;

export type TailLocateReason = "initial" | "recheck";

export interface ConversationTailDeps {
  readonly agentId: AgentId; readonly logger: ServerLogger; readonly outputStore: ConversationOutputStore;
  readonly deliveryMatcher: DeliveryMatcher; readonly homeDir?: string; readonly now: () => Date; readonly warnedUnrecognizedKeys?: Set<string>;
  readonly getRuntime: () => AgentRuntimeTarget | null; readonly locateSession: (runtime: AgentRuntimeTarget, reason: TailLocateReason) => Promise<SessionLocateResult>;
  readonly getFileReader: (runtime: AgentRuntimeTarget) => FileSliceReaderPort | null;
  readonly getProviderReader: (provider: AgentRuntimeTarget["summary"]["provider"]) => ProviderConversationReader | null;
  readonly persistSession: (session: LocatedSession, title: string | null, hasNewActivity?: boolean) => void;
  readonly snapshotKnownSessionIds: () => readonly ConversationSessionId[];
  readonly onConversationSeqAdvanced: (agentId: AgentId, seq: number) => void; readonly onEmpty: (agentId: AgentId) => void;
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
  private fileWasGrowing = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private inFlightPoll: Promise<void> | null = null;
  private pendingNudge = false;
  private pendingForceRelocate = false;
  private disposed = false;
  /** A page may be showing "not found" or an outdated conversation: keep looking until the session is found. */
  private lookingForSession = false;
  private lastLookupEndedMs = 0;
  private reloadPageWhenReady = false;

  constructor(deps: ConversationTailDeps) {
    this.deps = deps; this.knownSessionIds = new Set(deps.snapshotKnownSessionIds());
    this.warnedUnrecognizedKeys = deps.warnedUnrecognizedKeys ?? new Set<string>();
  }
  getSeq(): number { return this.seq; }
  getCurrentSession(): LocatedSession | null { return this.currentSession; }
  getCurrentSessionId(): ConversationSessionId | null { return this.currentSession?.sessionId ?? null; }
  getCurrentByteOffset(): number | null { return this.cursor !== null ? this.cursor.byteOffset : null; }
  isIdle(): boolean { return this.subscribers.size === 0 && !this.deps.deliveryMatcher.hasPending(this.deps.agentId, this.deps.now().getTime()); }
  keepLookingForSession(): void { this.lookingForSession = true; }
  /** Absolute difference, so a clock set back does not stop the lookups. */
  private isPageCorrectionDue(nowMs: number): boolean { return this.lookingForSession && Math.abs(nowMs - this.lastLookupEndedMs) >= PAGE_CORRECTION_LOOKUP_GAP_MS; }
  private currentTelemetry(runtime: AgentRuntimeTarget): ExplainedConversationTelemetry {
    return buildConversationTelemetry(runtime.terminal, runtime.summary.provider, this.state.telemetry, { kind: "found", hasReply: hasAgentReply(this.state.blocks) });
  }
  private snapshotTelemetryKey(runtime: AgentRuntimeTarget): string { return serializeTelemetryKey(this.currentTelemetry(runtime)); }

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
    const telemetry = this.currentTelemetry(runtime);
    const key = serializeTelemetryKey(telemetry);
    if (this.lastEmittedTelemetryKey === key) return;
    this.lastEmittedTelemetryKey = key;
    this.seq += 1;
    this.pushEvent({ kind: "conversation_telemetry_updated", seq: this.seq, serverTime: this.deps.now().toISOString(), agentId: this.deps.agentId, sessionId, telemetry });
  }

  private async ensureLocatedSession(
    runtime: AgentRuntimeTarget, fileReader: FileSliceReaderPort, providerReader: ProviderConversationReader,
    forceRelocate: boolean, reason: TailLocateReason = "recheck",
  ): Promise<LocatedSession | "degraded" | null> {
    if (this.currentSession !== null && !forceRelocate) return this.currentSession;
    const located = await this.deps.locateSession(runtime, reason).finally(() => { this.lastLookupEndedMs = this.deps.now().getTime(); });
    if (this.currentSession === null && pageShowsMiss(runtime, located, this.knownSessionIds.size > 0)) this.lookingForSession = true;
    if (located.kind === "unsupported") { if (!this.inFallback) { this.inFallback = true; this.emitReset("fallback_to_terminal", null); } return null; }
    if (located.kind === "temporarily_unavailable") {
      this.deps.logger.warn("conversation_tail_locate_degraded", { agentId: this.deps.agentId, scope: located.scope, reason: located.reason, hasKnownSession: this.currentSession !== null });
      return this.currentSession ?? "degraded";
    }
    if (located.kind !== "located") return this.currentSession;
    const prev = this.currentSession;
    const wasKnown = this.knownSessionIds.has(located.session.sessionId);
    this.knownSessionIds.add(located.session.sessionId);
    this.deps.persistSession(located.session, null, false);
    this.currentSession = located.session;
    if (prev === null && this.initialPollCompleted && !wasKnown) this.pendingNewSessionReadFromZero = true;
    // Only the switch event clears what the page says; without a previous session there is no switch, so the page has to reload.
    const switchCorrectsPage = prev !== null && !wasKnown && located.session.fileExists;
    this.reloadPageWhenReady ||= this.lookingForSession && !switchCorrectsPage;
    this.lookingForSession = false;
    if (prev !== null && prev.sessionId !== located.session.sessionId) await this.switchSession(runtime, fileReader, providerReader, prev.sessionId, located.session, wasKnown);
    return this.currentSession;
  }

  private async switchSession(
    runtime: AgentRuntimeTarget, fileReader: FileSliceReaderPort, providerReader: ProviderConversationReader,
    previous: ConversationSessionId, next: LocatedSession, wasKnown: boolean,
  ): Promise<void> {
    this.cursor = null; this.cursorInitialized = false; this.state = createBlockStreamState(); this.lastEmittedTelemetryKey = null; this.inFallback = false;
    if (wasKnown) { this.pendingSessionSwitchInit = true; await this.initializeCursorForSession(runtime, fileReader, providerReader, next); }
    else { this.deps.deliveryMatcher.anchorSessionWatermark(this.deps.agentId, next.sessionId, 0); this.cursorInitialized = true; }
    this.seq += 1;
    this.pushEvent(buildSessionSwitchedEvent({ seq: this.seq, nowIso: this.deps.now().toISOString(), agentId: this.deps.agentId, previous, next: next.sessionId }));
    // After a switch the page assumes there was no reply yet; going back to a session with replies has to correct that.
    if (wasKnown && hasAgentReply(this.state.blocks)) { this.lastEmittedTelemetryKey = null; this.emitTelemetryIfChanged(runtime, next.sessionId); }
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

  /** Runs after the poll has pushed its content, so a first message still arrives before the reload. */
  private emitReloadIfFoundAgain(): void {
    if (this.reloadPageWhenReady) { this.reloadPageWhenReady = false; this.emitReset("resync", this.getCurrentSessionId()); }
  }

  private syncFileExists(session: LocatedSession, exists: boolean): void {
    if (exists !== session.fileExists) this.currentSession = { ...session, fileExists: exists };
  }

  private async handleIdlePoll(runtime: AgentRuntimeTarget, fileReader: FileSliceReaderPort, providerReader: ProviderConversationReader): Promise<void> {
    if (!this.fileWasGrowing) return;
    this.fileWasGrowing = false;
    await this.ensureLocatedSession(runtime, fileReader, providerReader, true, "recheck");
  }

  private async runPollBody(runtime: AgentRuntimeTarget, forceRelocate: boolean): Promise<void> {
    const nowMs = this.deps.now().getTime();
    this.deps.deliveryMatcher.hasPending(this.deps.agentId, nowMs);
    const providerReader = this.deps.getProviderReader(runtime.summary.provider);
    const fileReader = this.deps.getFileReader(runtime);
    if (providerReader === null || fileReader === null) return;
    const needInitialLocate = !this.initialPollCompleted && this.currentSession === null;
    const session = await this.ensureLocatedSession(runtime, fileReader, providerReader, forceRelocate || needInitialLocate || this.isPageCorrectionDue(nowMs), needInitialLocate ? "initial" : "recheck");
    if (session === "degraded") return;
    if (session === null) { this.initialPollCompleted = true; return; }
    if (!this.cursorInitialized && !(await this.initializeCursorForSession(runtime, fileReader, providerReader, session))) {
      this.initialPollCompleted = true; return;
    }
    this.initialPollCompleted = true;
    const inc = await readIncrementalJsonl(fileReader, session.filePath, this.cursor);
    this.cursor = inc.nextCursor;
    if (inc.rotated) { this.fileWasGrowing = false; this.state = createBlockStreamState(); this.lastEmittedTelemetryKey = null; this.inFallback = false; this.emitReset("file_rotated", session.sessionId); return; }
    this.syncFileExists(session, inc.exists);
    if (!inc.exists || inc.lines.length === 0) { await this.handleIdlePoll(runtime, fileReader, providerReader); return; }
    this.fileWasGrowing = true;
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

  private async runPollLifecycle(forceRelocate: boolean): Promise<void> {
    try {
      const runtime = this.deps.getRuntime();
      if (runtime === null) { this.dispose(); return; }
      await this.runPollBody(runtime, forceRelocate);
      this.emitReloadIfFoundAgain();
    } catch (err: unknown) {
      this.deps.logger.debug("conversation_tail_poll_failed", { agentId: this.deps.agentId, error: err });
    } finally {
      const shouldImmediate = this.pendingNudge && !this.disposed;
      const relocateNext = this.pendingForceRelocate;
      this.pendingNudge = false; this.pendingForceRelocate = false;
      this.scheduleNextPoll(shouldImmediate, relocateNext);
    }
  }

  pollOnce(forceRelocate = false): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.inFlightPoll !== null) {
      this.pendingNudge = true;
      if (forceRelocate) this.pendingForceRelocate = true;
      return this.inFlightPoll;
    }
    // `.finally` always runs after this assignment (promise callbacks are async), so a poll that settled synchronously cannot be written back.
    const run: Promise<void> = this.runPollLifecycle(forceRelocate).finally(() => {
      if (this.inFlightPoll === run) this.inFlightPoll = null;
    });
    this.inFlightPoll = run;
    return run;
  }

  waitForInitialAnchor(signal?: AbortSignal): Promise<void> {
    if (this.initialPollCompleted || this.cursorInitialized || this.disposed || signal?.aborted === true) {
      return Promise.resolve();
    }
    return waitForPromiseOrAbort(this.inFlightPoll ?? this.pollOnce(true), signal);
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

  private detachSubscriber(sub: TailSubscriber): void {
    if (sub.closed) return;
    sub.closed = true;
    this.subscribers.delete(sub);
    if (sub.notify !== null) sub.notify();
    if (this.isIdle()) { this.stopTimer(); this.deps.onEmpty(this.deps.agentId); }
  }

  subscribe(afterSeq: number | undefined, signal?: AbortSignal): AsyncGenerator<ConversationEvent, void, void> {
    const sub: TailSubscriber = { buffer: [], notify: null, closed: false };
    const onAbort = (): void => { this.detachSubscriber(sub); };
    if (signal?.aborted === true) sub.closed = true;
    else { this.subscribers.add(sub); signal?.addEventListener("abort", onAbort, { once: true }); }
    const replay = buildInitialReplayFrames({
      afterSeq, currentSeq: this.seq, recentEvents: this.recentEvents,
      agentId: this.deps.agentId, currentSessionId: this.currentSession?.sessionId ?? null, nowIso: this.deps.now().toISOString(),
    });
    if (!sub.closed) this.nudge(this.currentSession === null);
    return drainTailSubscriber({ sub, replay, signal, onAbort, onFinish: () => { this.detachSubscriber(sub); } });
  }

  private stopTimer(): void { if (this.pollTimer !== null) { clearTimeout(this.pollTimer); this.pollTimer = null; } }
  dispose(): void { this.disposed = true; this.stopTimer(); for (const sub of this.subscribers) { sub.closed = true; if (sub.notify !== null) sub.notify(); } this.subscribers.clear(); }
}
