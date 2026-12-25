import type { AgentId, QuestionId, QuestionSource } from "@orca-board/contract";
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
  readonly onCardChanged: (questionId: QuestionId) => void;
}

interface RereadSession {
  readonly agentId: AgentId;
  readonly stopToken: string;
  attempts: number;
  timer: NodeJS.Timeout | null;
}

export class ScreenApprovalRereadScheduler {
  private readonly deps: ScreenApprovalRereadDeps;
  private readonly active = new Map<AgentId, RereadSession>();
  private readonly exhaustedStops = new Map<AgentId, string>();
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
      for (const agentId of [...this.active.keys()]) {
        if (!ev.liveAgentIds.has(agentId)) this.forgetAgent(agentId);
      }
      return;
    }
    if (ev.kind === "updated") {
      if (ev.status !== "waiting") this.forgetAgent(ev.agentId);
      else this.cancelIfStopChanged(ev.agentId, ev.statusSince);
    }
  }

  onQuestionRegistered(agentId: AgentId | null, source: QuestionSource): void {
    if (agentId !== null && source === "hook") {
      this.forgetAgent(agentId);
    }
  }

  syncFromCollected(observed: CollectedObservedQuestions): void {
    if (this.closed) return;
    const pendingStops = observed.unreadableScreenApprovals;
    this.pruneStaleSessions(pendingStops);
    if (pendingStops === undefined) return;
    for (const [agentId, stopToken] of pendingStops) {
      if (this.exhaustedStops.get(agentId) === stopToken) continue;
      if (this.active.get(agentId)?.stopToken === stopToken) continue;
      this.cancelSession(agentId);
      const session: RereadSession = { agentId, stopToken, attempts: 0, timer: null };
      this.active.set(agentId, session);
      this.scheduleNextTick(session);
    }
  }

  forgetAgent(agentId: AgentId): void {
    this.cancelSession(agentId);
    this.exhaustedStops.delete(agentId);
  }

  close(): void {
    this.closed = true;
    for (const agentId of [...this.active.keys()]) {
      this.cancelSession(agentId);
    }
    this.exhaustedStops.clear();
  }

  private cancelIfStopChanged(agentId: AgentId, statusSince: string | undefined): void {
    if (statusSince === undefined) return;
    const prefix = `${statusSince}\0`;
    const activeSession = this.active.get(agentId);
    if (activeSession !== undefined && !activeSession.stopToken.startsWith(prefix)) {
      this.cancelSession(agentId);
    }
    const exhausted = this.exhaustedStops.get(agentId);
    if (exhausted !== undefined && !exhausted.startsWith(prefix)) {
      this.exhaustedStops.delete(agentId);
    }
  }

  private pruneStaleSessions(pendingStops: ReadonlyMap<AgentId, string> | undefined): void {
    for (const [agentId, session] of [...this.active.entries()]) {
      if (pendingStops?.get(agentId) !== session.stopToken) {
        this.cancelSession(agentId);
      }
    }
    for (const [agentId, stopToken] of [...this.exhaustedStops.entries()]) {
      if (pendingStops?.get(agentId) !== stopToken) {
        this.exhaustedStops.delete(agentId);
      }
    }
  }

  private cancelSession(agentId: AgentId): void {
    const session = this.active.get(agentId);
    if (session === undefined) return;
    if (session.timer !== null) {
      clearTimeout(session.timer);
      session.timer = null;
    }
    this.active.delete(agentId);
  }

  private forgetIfCurrent(session: RereadSession): void {
    if (this.active.get(session.agentId) === session) {
      this.cancelSession(session.agentId);
    }
  }

  private finishStop(session: RereadSession): void {
    this.forgetIfCurrent(session);
    if (!this.closed) {
      this.exhaustedStops.set(session.agentId, session.stopToken);
    }
  }

  private isSessionLive(session: RereadSession): boolean {
    if (this.closed || this.active.get(session.agentId) !== session) return false;
    if (this.deps.isAgentHookActive(session.agentId)) return false;
    const rt = this.deps.boardService.getAgentRuntime(session.agentId);
    if (rt === null || rt.summary.status !== "waiting" || rt.summary.waitingKind !== "approval") {
      return false;
    }
    return makeScreenApprovalStopToken(rt.summary, rt.terminal) === session.stopToken;
  }

  private scheduleNextTick(session: RereadSession): void {
    const timer = setTimeout(() => {
      this.runTick(session).catch((err: unknown) => {
        this.forgetIfCurrent(session);
        this.deps.logger.debug("screen_approval_reread_failed", {
          agentId: session.agentId,
          reason: failureCode(err),
        });
      });
    }, SCREEN_APPROVAL_REREAD_INTERVAL_MS);
    timer.unref();
    session.timer = timer;
  }

  private async runTick(session: RereadSession): Promise<void> {
    session.timer = null;
    if (!this.isSessionLive(session)) {
      this.forgetIfCurrent(session);
      return;
    }
    session.attempts += 1;
    const observed = await this.deps.rereadAgent(session.agentId);
    if (!this.isSessionLive(session)) {
      this.forgetIfCurrent(session);
      return;
    }
    const answerableId = this.deps.peekAnswerableId(observed);
    if (answerableId !== null) {
      this.finishStop(session);
      this.deps.onCardChanged(answerableId);
      return;
    }
    if (observed.unreadableScreenApprovals?.get(session.agentId) !== session.stopToken) {
      this.finishStop(session);
      const nextCard = observed.items.find((q) => q.agentId === session.agentId);
      if (nextCard !== undefined) this.deps.onCardChanged(nextCard.id);
      return;
    }
    if (session.attempts >= SCREEN_APPROVAL_REREAD_MAX_ATTEMPTS) {
      this.finishStop(session);
      return;
    }
    this.scheduleNextTick(session);
  }
}
