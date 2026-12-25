import type { AgentId, PendingQuestion, QuestionId, QuestionSource } from "@orca-board/contract";
import { failureCode } from "../../adapters/failure-code.ts";
import type { ServerLogger } from "../../adapters/logger.ts";
import type { AgentLifecycleEvent, BoardService } from "../board-service.ts";
import type { CollectedObservedQuestions } from "../question-observed-builder.ts";
import { makeScreenApprovalStopToken } from "./screen-approval-card.ts";

const SCREEN_APPROVAL_REREAD_INTERVAL_MS = 200;
const SCREEN_APPROVAL_REREAD_WINDOW_MS = 4_000;
const SCREEN_APPROVAL_REREAD_MAX_ATTEMPTS = Math.floor(
  SCREEN_APPROVAL_REREAD_WINDOW_MS / SCREEN_APPROVAL_REREAD_INTERVAL_MS,
);

export interface ScreenApprovalRereadDeps {
  readonly boardService: BoardService;
  readonly logger: ServerLogger;
  readonly isAgentHookActive: (agentId: AgentId) => boolean;
  readonly rereadAgent: (agentId: AgentId) => Promise<CollectedObservedQuestions>;
  readonly peekAnswerableId: (observed: CollectedObservedQuestions) => QuestionId | null;
  readonly onCardChanged: (questionId: QuestionId, agentId: AgentId) => void;
}

interface StopRereadState {
  readonly agentId: AgentId;
  readonly stopToken: string;
  attempts: number;
  unreadableSeen: boolean;
  inFlight: boolean;
  timer: NodeJS.Timeout | null;
}

export class ScreenApprovalRereadScheduler {
  private readonly deps: ScreenApprovalRereadDeps;
  private readonly states = new Map<AgentId, StopRereadState>();
  private closed = false;

  constructor(deps: ScreenApprovalRereadDeps) {
    this.deps = deps;
  }

  handleLifecycleEvent(ev: AgentLifecycleEvent): void {
    if (ev.kind === "removed" || ev.kind === "terminal_finished") {
      this.forgetAgent(ev.agentId);
      return;
    }
    if (ev.kind === "snapshot_reconciled") {
      for (const agentId of [...this.states.keys()]) {
        if (!ev.liveAgentIds.has(agentId)) this.forgetAgent(agentId);
      }
      return;
    }
    if (ev.kind === "updated") {
      if (ev.status !== "waiting") this.forgetAgent(ev.agentId);
      else this.forgetIfStopChanged(ev.agentId, ev.statusSince);
    }
  }

  onQuestionRegistered(agentId: AgentId | null, source: QuestionSource): void {
    if (agentId !== null && source === "hook") {
      this.forgetAgent(agentId);
    }
  }

  syncFromCollected(
    observed: CollectedObservedQuestions,
    resolvedItems: readonly PendingQuestion[] = observed.items,
  ): void {
    if (this.closed) return;
    const pendingStops = observed.unreadableScreenApprovals;
    this.reconcileExistingStates(pendingStops, resolvedItems);
    if (pendingStops === undefined) return;
    for (const [agentId, stopToken] of pendingStops) {
      this.trackUnreadableStop(agentId, stopToken);
    }
  }

  forgetAgent(agentId: AgentId): void {
    const state = this.states.get(agentId);
    if (state === undefined) return;
    this.clearTimer(state);
    this.states.delete(agentId);
  }

  close(): void {
    this.closed = true;
    for (const state of this.states.values()) {
      this.clearTimer(state);
    }
    this.states.clear();
  }

  private reconcileExistingStates(
    pendingStops: ReadonlyMap<AgentId, string> | undefined,
    resolvedItems: readonly PendingQuestion[],
  ): void {
    for (const [agentId, state] of [...this.states.entries()]) {
      const pendingStop = pendingStops?.get(agentId);
      if (pendingStop === state.stopToken) continue;
      if (pendingStop !== undefined) {
        this.forgetAgent(agentId);
        continue;
      }
      this.clearTimer(state);
      const wasUnreadable = state.unreadableSeen;
      state.unreadableSeen = false;
      if (!this.isAgentAtStop(agentId, state.stopToken)) {
        this.states.delete(agentId);
      }
      if (wasUnreadable) {
        const nextCard = resolvedItems.find((q) => q.agentId === agentId);
        if (nextCard !== undefined) this.deps.onCardChanged(nextCard.id, agentId);
      }
    }
  }

  private trackUnreadableStop(agentId: AgentId, stopToken: string): void {
    let state = this.states.get(agentId);
    if (state === undefined || state.stopToken !== stopToken) {
      if (state !== undefined) this.clearTimer(state);
      state = {
        agentId,
        stopToken,
        attempts: 0,
        unreadableSeen: true,
        inFlight: false,
        timer: null,
      };
      this.states.set(agentId, state);
    } else {
      state.unreadableSeen = true;
    }
    if (state.timer === null && !state.inFlight && state.attempts < SCREEN_APPROVAL_REREAD_MAX_ATTEMPTS) {
      this.scheduleNextTick(state);
    }
  }

  private forgetIfStopChanged(agentId: AgentId, statusSince: string | undefined): void {
    if (statusSince === undefined) return;
    const state = this.states.get(agentId);
    if (state !== undefined && !state.stopToken.startsWith(`${statusSince}\0`)) {
      this.forgetAgent(agentId);
    }
  }

  private clearTimer(state: StopRereadState): void {
    if (state.timer !== null) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }

  private forgetIfCurrent(state: StopRereadState): void {
    if (this.states.get(state.agentId) === state) {
      this.forgetAgent(state.agentId);
    }
  }

  private isAgentAtStop(agentId: AgentId, stopToken: string): boolean {
    if (this.closed || this.deps.isAgentHookActive(agentId)) return false;
    const rt = this.deps.boardService.getAgentRuntime(agentId);
    if (rt === null || rt.summary.status !== "waiting" || rt.summary.waitingKind !== "approval") {
      return false;
    }
    return makeScreenApprovalStopToken(rt.summary, rt.terminal) === stopToken;
  }

  private isStateLive(state: StopRereadState): boolean {
    return this.states.get(state.agentId) === state && this.isAgentAtStop(state.agentId, state.stopToken);
  }

  private scheduleNextTick(state: StopRereadState): void {
    const timer = setTimeout(() => {
      this.runTick(state).catch((err: unknown) => {
        if (this.states.get(state.agentId) === state) this.clearTimer(state);
        this.deps.logger.debug("screen_approval_reread_failed", {
          agentId: state.agentId,
          reason: failureCode(err),
        });
      });
    }, SCREEN_APPROVAL_REREAD_INTERVAL_MS);
    timer.unref();
    state.timer = timer;
  }

  private scheduleIfIdle(state: StopRereadState): void {
    if (state.timer === null && !state.inFlight && state.attempts < SCREEN_APPROVAL_REREAD_MAX_ATTEMPTS) {
      this.scheduleNextTick(state);
    }
  }

  private async runTick(state: StopRereadState): Promise<void> {
    state.timer = null;
    if (!this.isStateLive(state)) {
      this.forgetIfCurrent(state);
      return;
    }
    state.attempts += 1;
    state.inFlight = true;
    let observed: CollectedObservedQuestions;
    try {
      observed = await this.deps.rereadAgent(state.agentId);
    } finally {
      state.inFlight = false;
    }
    if (!this.isStateLive(state)) {
      this.forgetIfCurrent(state);
      return;
    }
    const answerableId = this.deps.peekAnswerableId(observed);
    if (answerableId !== null) {
      state.unreadableSeen = false;
      this.deps.onCardChanged(answerableId, state.agentId);
      return;
    }
    if (observed.unreadableScreenApprovals?.get(state.agentId) !== state.stopToken) {
      state.unreadableSeen = false;
      const nextCard = observed.items.find((q) => q.agentId === state.agentId);
      if (nextCard !== undefined) this.deps.onCardChanged(nextCard.id, state.agentId);
      return;
    }
    if (state.unreadableSeen) {
      this.scheduleIfIdle(state);
    }
  }
}
