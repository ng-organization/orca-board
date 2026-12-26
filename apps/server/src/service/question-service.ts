import { randomBytes } from "node:crypto";
import { QuestionIdSchema, type AgentId, type AnswerQuestionInput, type CancelQuestionInput, type ClaudePermissionHookOutput, type ListQuestionsOutput, type PendingQuestion, type QuestionCancelReason, type QuestionId, type RegisterQuestionInput, type ResolvedQuestionAnswer, type WaitQuestionInput, type WaitQuestionOutput } from "@orca-board/contract";
import type { AuthenticatedCredential } from "./auth-service.ts";
import { questionAgentNameProps } from "./question-agent-name.ts";
import { canAuthAccessOwnedQuestion, createRoleEscalationPredicate, normalizeQuestionCaller, resolveQuestionCallerMetadata, shouldCancelHookOnNonWaiting, type AnswerQuestionResult, type CancelQuestionResult, type QuestionCaller, type QuestionService, type QuestionServiceError, type QuestionServiceOptions, type RegisterQuestionResult, type RoleEscalationPredicate, type WaitQuestionResult } from "./question-caller-meta.ts";
import { compareQuestionsOldestFirst, groupQuestionsByProject, makeObservedQuestionId, normalizeApprovalDetailForRole, validateAndBuildQuestionAnswer } from "./question-helpers.ts";
import { collectObservedQuestions, type CollectObservedQuestionsParams, type CollectedObservedQuestions, type SlowScreenReadsPort } from "./question-observed-builder.ts";
import { ObservedQuestionTracker } from "./question-observed-keys.ts";
import { readObservedAgentRecord } from "./questions/observed-record-read.ts";
import { ObservedSlowScreenReads } from "./questions/observed-screen-read.ts";
import { makeScreenApprovalStopToken } from "./questions/screen-approval-card.ts";
import { ScreenApprovalRereadScheduler } from "./questions/screen-approval-reread.ts";

export type { QuestionService, QuestionServiceError, QuestionServiceOptions };

interface InternalQuestionRecord {
  readonly question: PendingQuestion;
  readonly ownerAuth: AuthenticatedCredential;
  readonly clientRequestId: string | null;
  readonly rawClaudeQuestions: readonly Readonly<Record<string, unknown>>[] | undefined;
  readonly registeredAtMs: number;
  readonly registeredTurnSeq: number | null;
  sawWaiting: boolean;
  sawWaitingFromLiveEvent: boolean;
  sawWaitingSinceMs: number | null;
  status: "pending" | "answered" | "cancelled";
  answer: ResolvedQuestionAnswer | null;
  claudeHookOutput: ClaudePermissionHookOutput | undefined;
  cancelReason: QuestionCancelReason | null;
  resolvedAtMs: number | null;
  activeWaiters: number;
  lastTouchMs: number;
  readonly listeners: Set<() => void>;
}

/**
 * Strictly shorter than the hook's 30s disconnect grace so the backend stops
 * accepting board answers BEFORE a disconnected hook exits to the terminal.
 */
const DEFAULT_HOOK_IDLE_GRACE_MS = 15_000;
const DEFAULT_RESOLVED_RETENTION_MS = 60_000;
const DEFAULT_SWEEP_INTERVAL_MS = 5_000;

class QuestionServiceImpl implements QuestionService {
  private readonly options: QuestionServiceOptions;
  private readonly now: () => Date;
  private readonly hookIdleGraceMs: number;
  private readonly resolvedRetentionMs: number;
  private readonly records = new Map<QuestionId, InternalQuestionRecord>();
  private readonly observedTracker = new ObservedQuestionTracker();
  private readonly slowScreenReads = new ObservedSlowScreenReads();
  private readonly screenRereads: ScreenApprovalRereadScheduler;
  private readonly lastResolvedWaitingSinceByAgent = new Map<AgentId, string>();
  private readonly unsubscribeLifecycle: () => void;
  private sweepTimer: NodeJS.Timeout | null = null;
  private nextQuestionNumber = 1;

  constructor(options: QuestionServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.hookIdleGraceMs = options.hookIdleGraceMs ?? DEFAULT_HOOK_IDLE_GRACE_MS;
    this.resolvedRetentionMs = options.resolvedRetentionMs ?? DEFAULT_RESOLVED_RETENTION_MS;
    this.screenRereads = new ScreenApprovalRereadScheduler({
      boardService: options.boardService,
      logger: options.logger,
      isAgentHookActive: (agentId) => this.activeHookAgents().has(agentId),
      rereadAgent: (agentId) => this.readObserved(this.now().toISOString(), agentId),
      peekAnswerableId: (observed) => this.observedTracker.peekAnswerableId(observed),
      onCardChanged: (questionId, agentId) => {
        this.slowScreenReads.dropReady(agentId);
        this.options.boardService.notifyQuestionsChanged?.(
          "registered",
          questionId,
          this.countPendingInMemory(),
        );
      },
    });
    this.unsubscribeLifecycle = options.boardService.onAgentLifecycleChange((ev) => {
      this.screenRereads.handleLifecycleEvent(ev);
      if (ev.kind === "removed" || ev.kind === "terminal_finished" || (ev.kind === "updated" && ev.status === "error")) {
        this.slowScreenReads.forgetAgent(ev.agentId);
        this.observedTracker.forgetAgent(ev.agentId);
        this.cancelHookQuestionsForAgent(ev.agentId, "agent_removed");
        return;
      }
      if (ev.kind === "updated") {
        if (ev.status !== "waiting") {
          this.slowScreenReads.forgetAgent(ev.agentId);
          this.observedTracker.clearAgentAnswered(ev.agentId);
        }
        this.handleAgentStatusUpdate(ev.agentId, ev.status, ev.statusSince, ev.turnSeq);
      }
    });
    this.sweepTimer = setInterval(() => { this.sweepStaleQuestionsOnce(); }, options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
    this.sweepTimer.unref();
  }

  /** 按现在的角色表判断；一次操作只取一次。 */
  private currentRoleEscalation(): RoleEscalationPredicate {
    const { getOrchestration, roles } = this.options;
    return createRoleEscalationPredicate(getOrchestration !== undefined ? getOrchestration().roles : roles);
  }

  private countPendingInMemory(): number {
    let count = 0;
    for (const rec of this.records.values()) if (rec.status === "pending") count += 1;
    return count;
  }

  private activeHookAgents(): Set<AgentId> {
    const agents = new Set<AgentId>();
    for (const rec of this.records.values()) {
      if (rec.status === "pending" && rec.question.source === "hook" && rec.question.agentId !== null) agents.add(rec.question.agentId);
    }
    return agents;
  }

  private wakeListeners(record: InternalQuestionRecord): void {
    for (const fn of [...record.listeners]) fn();
    record.listeners.clear();
  }

  private rememberResolvedHookWaitingState(record: InternalQuestionRecord): void {
    if (record.question.source !== "hook" || record.question.agentId === null) return;
    const rt = this.options.boardService.getAgentRuntime(record.question.agentId);
    if (rt !== null && rt.summary.status === "waiting") this.lastResolvedWaitingSinceByAgent.set(record.question.agentId, rt.summary.statusSince);
  }

  private isHookIdleExpired(record: InternalQuestionRecord, nowMs: number): boolean {
    return record.status === "pending" && record.question.source === "hook" && record.activeWaiters === 0 && nowMs - record.lastTouchMs >= this.hookIdleGraceMs;
  }

  private cancelRecord(record: InternalQuestionRecord, reason: QuestionCancelReason): void {
    if (record.status !== "pending") return;
    record.status = "cancelled";
    record.cancelReason = reason;
    record.resolvedAtMs = this.now().getTime();
    this.rememberResolvedHookWaitingState(record);
    this.wakeListeners(record);
    this.options.boardService.notifyQuestionsChanged?.("cancelled", record.question.id, this.countPendingInMemory());
    this.options.logger.operation("question_cancelled", { questionId: record.question.id, reason });
  }

  private cancelHookQuestionsForAgent(agentId: AgentId, reason: QuestionCancelReason): void {
    for (const rec of this.records.values()) {
      if (rec.status === "pending" && rec.question.source === "hook" && rec.question.agentId === agentId) this.cancelRecord(rec, reason);
    }
  }

  private handleAgentStatusUpdate(agentId: AgentId, status: string, statusSince: string | undefined, turnSeq: number): void {
    const statusSinceMs = statusSince !== undefined ? Date.parse(statusSince) : Number.NaN;
    const staleWaitingSince = this.lastResolvedWaitingSinceByAgent.get(agentId);
    for (const rec of this.records.values()) {
      if (rec.status !== "pending" || rec.question.source !== "hook" || rec.question.agentId !== agentId) continue;
      if (status === "waiting") {
        if (statusSince !== undefined && statusSince === staleWaitingSince) continue;
        rec.sawWaiting = true;
        rec.sawWaitingFromLiveEvent = true;
        rec.sawWaitingSinceMs = Number.isFinite(statusSinceMs) ? statusSinceMs : null;
        continue;
      }
      if (shouldCancelHookOnNonWaiting(rec, statusSinceMs, turnSeq)) this.cancelRecord(rec, "agent_left_waiting");
    }
  }

  registerQuestion(caller: QuestionCaller, input: RegisterQuestionInput): RegisterQuestionResult {
    const doesRoleEscalate = this.currentRoleEscalation();
    const auth = normalizeQuestionCaller(caller, doesRoleEscalate);
    const meta = resolveQuestionCallerMetadata(auth, input, this.options.boardService, this.options.store, doesRoleEscalate);
    if (!meta.ok) return meta;
    if (input.clientRequestId !== undefined) {
      for (const existing of this.records.values()) {
        if (existing.status === "pending" && existing.clientRequestId === input.clientRequestId && canAuthAccessOwnedQuestion(auth, existing.ownerAuth, existing.question.agentId)) {
          existing.lastTouchMs = this.now().getTime();
          return { ok: true, output: { question: existing.question, deduplicated: true } };
        }
      }
    }
    const nowDate = this.now();
    const id = QuestionIdSchema.parse(`q:${randomBytes(12).toString("hex")}`);
    const normalizedApproval = input.approval !== undefined ? normalizeApprovalDetailForRole(input.approval, meta.isWorkerRole) : undefined;
    const question: PendingQuestion = {
      id, questionNumber: this.nextQuestionNumber, source: input.source, answerableOnBoard: true,
      kind: input.kind, agentId: meta.agentId, ...questionAgentNameProps(meta), provider: meta.provider,
      machineCode: meta.machineCode, machineLabel: meta.machineLabel, projectId: meta.projectId,
      projectName: meta.projectName, isWorkerRole: meta.isWorkerRole, askedAt: nowDate.toISOString(),
      ...(normalizedApproval !== undefined ? { approval: normalizedApproval } : {}),
      ...(input.askUser !== undefined ? { askUser: input.askUser } : {}),
    };
    const staleWaiting = meta.agentId !== null ? this.lastResolvedWaitingSinceByAgent.get(meta.agentId) : undefined;
    const initialSawWaiting = meta.runtimeIsWaiting && (meta.runtimeStatusSince === null || meta.runtimeStatusSince !== staleWaiting);
    this.nextQuestionNumber += 1;
    this.records.set(id, {
      question, ownerAuth: auth, clientRequestId: input.clientRequestId ?? null, rawClaudeQuestions: input.rawClaudeQuestions,
      registeredAtMs: nowDate.getTime(), registeredTurnSeq: meta.runtimeTurnSeq, sawWaiting: initialSawWaiting,
      sawWaitingFromLiveEvent: false, sawWaitingSinceMs: initialSawWaiting && meta.runtimeStatusSince !== null ? Date.parse(meta.runtimeStatusSince) : null,
      status: "pending", answer: null, claudeHookOutput: undefined, cancelReason: null, resolvedAtMs: null, activeWaiters: 0, lastTouchMs: nowDate.getTime(), listeners: new Set(),
    });
    this.onQuestionRegistered(meta.agentId, input.source);
    this.options.boardService.notifyQuestionsChanged?.("registered", id, this.countPendingInMemory());
    this.options.logger.operation("question_registered", { questionId: id, source: input.source, kind: input.kind, agentId: meta.agentId });
    return { ok: true, output: { question, deduplicated: false } };
  }

  private buildWaitOutput(record: InternalQuestionRecord): WaitQuestionOutput {
    const serverTime = this.now().toISOString();
    if (record.status === "answered" && record.answer !== null) {
      return { status: "answered", questionId: record.question.id, serverTime, answer: record.answer, ...(record.claudeHookOutput !== undefined ? { claudeHookOutput: record.claudeHookOutput } : {}) };
    }
    if (record.status === "cancelled") return { status: "cancelled", questionId: record.question.id, serverTime, reason: record.cancelReason ?? "caller_cancelled" };
    return { status: "pending", questionId: record.question.id, serverTime };
  }

  async waitQuestion(caller: QuestionCaller, input: WaitQuestionInput, signal?: AbortSignal): Promise<WaitQuestionResult> {
    const auth = normalizeQuestionCaller(caller, this.currentRoleEscalation());
    const record = this.records.get(input.questionId);
    if (record === undefined) return { ok: false, code: "QUESTION_NOT_FOUND", questionId: input.questionId };
    if (!canAuthAccessOwnedQuestion(auth, record.ownerAuth, record.question.agentId)) return { ok: false, code: "FORBIDDEN", identity: auth.identity.kind, procedure: "questions.wait" };
    record.lastTouchMs = this.now().getTime();
    if (record.status !== "pending") return { ok: true, output: this.buildWaitOutput(record) };
    record.activeWaiters += 1;
    try {
      await new Promise<void>((resolveWait) => {
        if (record.status !== "pending" || signal?.aborted === true) { resolveWait(); return; }
        const onDone = (): void => { clearTimeout(timer); signal?.removeEventListener("abort", onDone); record.listeners.delete(onDone); resolveWait(); };
        const timer = setTimeout(onDone, input.timeoutSeconds * 1000);
        timer.unref();
        record.listeners.add(onDone);
        signal?.addEventListener("abort", onDone, { once: true });
      });
    } finally {
      record.activeWaiters = Math.max(0, record.activeWaiters - 1);
      record.lastTouchMs = this.now().getTime();
    }
    return { ok: true, output: this.buildWaitOutput(record) };
  }

  cancelQuestion(caller: QuestionCaller, input: CancelQuestionInput): CancelQuestionResult {
    const auth = normalizeQuestionCaller(caller, this.currentRoleEscalation());
    const record = this.records.get(input.questionId);
    if (record === undefined) return { ok: false, code: "QUESTION_NOT_FOUND", questionId: input.questionId };
    if (!canAuthAccessOwnedQuestion(auth, record.ownerAuth, record.question.agentId)) return { ok: false, code: "FORBIDDEN", identity: auth.identity.kind, procedure: "questions.cancel" };
    if (record.status === "answered") return { ok: true, output: { questionId: input.questionId, cancelled: false, status: "answered" } };
    const wasPending = record.status === "pending";
    if (wasPending) this.cancelRecord(record, input.reason);
    return { ok: true, output: { questionId: input.questionId, cancelled: wasPending, status: "cancelled" } };
  }

  private onQuestionRegistered(agentId: AgentId | null, source: RegisterQuestionInput["source"]): void {
    this.screenRereads.onQuestionRegistered(agentId, source);
    if (agentId !== null && source === "hook") {
      this.slowScreenReads.forgetAgent(agentId);
    }
  }

  private makeSlowScreenReadsPort(): SlowScreenReadsPort {
    return {
      store: this.slowScreenReads,
      isCurrentStop: (agentId, stopToken) => {
        const rt = this.options.boardService.getAgentRuntime(agentId);
        if (rt === null || rt.summary.status !== "waiting" || this.activeHookAgents().has(agentId)) return false;
        return makeScreenApprovalStopToken(rt.summary, rt.terminal) === stopToken;
      },
      onLateReady: (agentId) => {
        this.options.boardService.notifyQuestionsChanged?.(
          "registered",
          makeObservedQuestionId("obs", agentId),
          this.countPendingInMemory(),
        );
      },
      onLateError: (agentId, err) => {
        this.options.logger.debug("observed_slow_screen_read_failed", { agentId, error: err });
      },
    };
  }

  private readObserved(
    nowIso: string,
    onlyAgentId?: AgentId,
    screenReads: Pick<CollectObservedQuestionsParams, "slowScreenReads" | "screenLane"> = {},
  ): Promise<CollectedObservedQuestions> {
    const { boardService, conversationService, homeDir, logger } = this.options;
    return collectObservedQuestions({
      boardService, logger, agentsWithActiveHook: this.activeHookAgents(), startingQuestionNumber: this.nextQuestionNumber + 10_000, nowIso,
      ...(conversationService !== undefined ? { conversationService } : {}),
      ...(homeDir !== undefined ? { homeDir } : {}),
      ...(onlyAgentId !== undefined ? { onlyAgentId } : {}),
      ...screenReads,
    });
  }

  private readObservedRecord(agentId: AgentId) {
    return readObservedAgentRecord({ conversationService: this.options.conversationService, agentId, logger: this.options.logger, homeDir: this.options.homeDir });
  }

  private async collectCurrentObserved(nowIso: string): Promise<readonly PendingQuestion[]> {
    const turn = this.observedTracker.startReading();
    const observed = await this.readObserved(nowIso, undefined, { slowScreenReads: this.makeSlowScreenReadsPort() });
    const items = this.observedTracker.applyCollected(observed, turn);
    if (this.observedTracker.isAppliedTurn(turn)) {
      this.screenRereads.syncFromCollected(observed, items);
    }
    return items;
  }

  findPendingQuestionIdForAgent(agentId: AgentId): QuestionId | null {
    this.sweepStaleQuestionsOnce();
    const pending = [...this.records.values()].filter((rec) => rec.status === "pending" && rec.question.agentId === agentId).map((rec) => rec.question);
    return pending.length > 0 ? (pending.sort(compareQuestionsOldestFirst)[0]?.id ?? null) : this.observedTracker.findQuestionIdForAgent(agentId);
  }

  /** Reads this AI alone, so that an unreadable conversation of another one cannot hold it up. */
  async readPendingQuestionIdForAgent(agentId: AgentId): Promise<QuestionId | null> {
    const held = this.findPendingQuestionIdForAgent(agentId);
    if (held !== null && this.records.has(held)) return held;
    return this.observedTracker.peekAnswerableId(await this.readObserved(this.now().toISOString(), agentId));
  }

  async listQuestions(): Promise<ListQuestionsOutput> {
    this.sweepStaleQuestionsOnce();
    const pending: PendingQuestion[] = [];
    for (const rec of this.records.values()) if (rec.status === "pending") pending.push(rec.question);
    const nowIso = this.now().toISOString();
    pending.push(...(await this.collectCurrentObserved(nowIso)));
    const sorted = [...pending].sort(compareQuestionsOldestFirst);
    return { serverTime: nowIso, totalCount: sorted.length, questions: sorted, groups: [...groupQuestionsByProject(sorted)] };
  }

  async answerQuestion(auth: AuthenticatedCredential, input: AnswerQuestionInput): Promise<AnswerQuestionResult> {
    if (auth.identity.kind !== "owner") return { ok: false, code: "FORBIDDEN", identity: auth.identity.kind, procedure: "questions.answer" };
    if (auth.origin !== "board_device") return { ok: false, code: "BOARD_DEVICE_CREDENTIAL_REQUIRED", procedure: "questions.answer" };
    if (this.observedTracker.hasQuestion(input.questionId) || input.questionId.startsWith("q:obs_") || input.questionId.startsWith("q:login_")) {
      return this.observedTracker.answer({
        questionId: input.questionId, payload: input.answer, boardService: this.options.boardService,
        herdrDispatch: this.options.herdrDispatch, logger: this.options.logger, now: this.now,
        countPendingInMemory: () => this.countPendingInMemory(),
        ensureCollectedOnce: async () => { await this.collectCurrentObserved(this.now().toISOString()); },
        rereadAgent: (agentId) => this.readObserved(this.now().toISOString(), agentId, { screenLane: "recheck" }),
        rereadRecord: (agentId) => this.readObservedRecord(agentId),
        // The next card can arrive under the same stop, where a stored screen still shows this one.
        onAnswered: (agentId) => { this.slowScreenReads.forgetAgent(agentId); },
        ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}),
      });
    }
    const record = this.records.get(input.questionId);
    if (record === undefined) return { ok: false, code: "QUESTION_NOT_FOUND", questionId: input.questionId };
    const nowDate = this.now();
    if (this.isHookIdleExpired(record, nowDate.getTime())) this.cancelRecord(record, "hook_disconnected");
    if (record.status !== "pending") return { ok: false, code: "QUESTION_ALREADY_RESOLVED", questionId: input.questionId, status: record.status };
    const answeredAt = nowDate.toISOString();
    const built = validateAndBuildQuestionAnswer({
      question: record.question, payload: input.answer,
      ...(record.rawClaudeQuestions !== undefined ? { rawClaudeQuestions: record.rawClaudeQuestions } : {}), answeredAt,
    });
    if (!built.ok) return { ok: false, code: "INVALID_QUESTION_ANSWER", questionId: input.questionId, reason: built.reason };
    record.status = "answered";
    record.answer = built.resolved;
    record.claudeHookOutput = built.claudeHookOutput;
    record.resolvedAtMs = nowDate.getTime();
    this.rememberResolvedHookWaitingState(record);
    this.wakeListeners(record);
    this.options.boardService.notifyQuestionsChanged?.("answered", input.questionId, this.countPendingInMemory());
    this.options.logger.operation("question_answered", { questionId: input.questionId, kind: record.question.kind });
    return { ok: true, output: { questionId: input.questionId, serverTime: answeredAt, answer: built.resolved } };
  }

  sweepStaleQuestionsOnce(): void {
    const nowMs = this.now().getTime();
    for (const [id, rec] of [...this.records.entries()]) {
      if (rec.status === "pending") { if (this.isHookIdleExpired(rec, nowMs)) this.cancelRecord(rec, "hook_disconnected"); continue; }
      if (rec.resolvedAtMs !== null && nowMs - rec.resolvedAtMs >= this.resolvedRetentionMs) this.records.delete(id);
    }
  }

  close(): void {
    if (this.sweepTimer !== null) { clearInterval(this.sweepTimer); this.sweepTimer = null; }
    this.screenRereads.close();
    this.slowScreenReads.close();
    this.unsubscribeLifecycle();
    for (const rec of this.records.values()) this.wakeListeners(rec);
    this.records.clear();
    this.observedTracker.clearAll();
  }
}

export function createQuestionService(options: QuestionServiceOptions): QuestionService {
  return new QuestionServiceImpl(options);
}
