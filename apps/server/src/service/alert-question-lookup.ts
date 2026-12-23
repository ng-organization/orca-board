import type { AgentId, AgentSummary, QuestionId } from "@orca-board/contract";
import type { ServerLogger } from "../adapters/logger.ts";
import type { QuestionService } from "./question-service.ts";

export interface AlertQuestionLookup {
  /** Reports the latest state of an AI. The first report of a stop starts one read of the questions. */
  observe(agent: AgentSummary): void;
  forget(agentId: AgentId): void;
  /** What is known right now, never a wait: null while the read is running, and when it found nothing or failed. */
  findQuestionId(agentId: AgentId): QuestionId | null;
  close(): void;
}

interface Stop {
  readonly key: string;
  questionId: QuestionId | null;
}

/** The backend holds these only as of the last time somebody listed the questions. */
function isObservedQuestionId(questionId: QuestionId): boolean {
  return questionId.startsWith("q:obs_");
}

/**
 * Finds the question an AI stopped on while the alert is still in its hold and merge windows (#1403), so that a push
 * never waits for a conversation or a terminal to be read. An answer belongs to one stop and is dropped with it.
 */
export function createAlertQuestionLookup(params: {
  readonly questionService: Pick<QuestionService, "listQuestions" | "findPendingQuestionIdForAgent"> | undefined;
  readonly logger: ServerLogger;
  /** Reading is only worth it when a phone would get the push. */
  readonly isPushWanted: () => boolean;
}): AlertQuestionLookup {
  const { questionService, logger, isPushWanted } = params;
  const stops = new Map<AgentId, Stop>();
  let closed = false;

  async function read(service: Pick<QuestionService, "listQuestions">, agentId: AgentId, stop: Stop): Promise<void> {
    try {
      const { questions } = await service.listQuestions();
      stop.questionId = questions.find((question) => question.agentId === agentId && question.answerableOnBoard)?.id ?? null;
    } catch (err: unknown) {
      const detail = { agentId, reason: err instanceof Error ? err.message : String(err) };
      if (closed) logger.debug("alerts_question_lookup_aborted", detail);
      else logger.warn("alerts_question_lookup_failed", detail);
    }
  }

  return {
    observe(agent): void {
      if (closed || questionService === undefined) return;
      if (agent.status !== "waiting") {
        stops.delete(agent.id);
        return;
      }
      const key = `${agent.statusSince} ${agent.waitingKind}`;
      if (stops.get(agent.id)?.key === key) return;
      stops.delete(agent.id);
      if (!isPushWanted()) return;
      const stop: Stop = { key, questionId: null };
      stops.set(agent.id, stop);
      void read(questionService, agent.id, stop);
    },
    forget(agentId): void {
      stops.delete(agentId);
    },
    findQuestionId(agentId): QuestionId | null {
      const known = questionService?.findPendingQuestionIdForAgent?.(agentId) ?? null;
      if (known !== null && !isObservedQuestionId(known)) return known;
      return stops.get(agentId)?.questionId ?? null;
    },
    close(): void {
      closed = true;
      stops.clear();
    },
  };
}
