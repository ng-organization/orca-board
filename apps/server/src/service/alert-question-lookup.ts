import type { AgentId, AgentSummary, QuestionId } from "@orca-board/contract";
import type { ServerLogger } from "../adapters/logger.ts";

export interface AlertQuestionReader {
  /** What the backend holds right now, without reading anything. */
  findPendingQuestionIdForAgent?(agentId: AgentId): QuestionId | null;
  /** Reads the conversation or the screen of this one AI; null when the board could not answer what is there. */
  readPendingQuestionIdForAgent(agentId: AgentId): Promise<QuestionId | null>;
}

export interface AlertQuestionLookup {
  /** The alert of this AI entered the merge window: read its question now, so that it is known when the push goes out. */
  begin(agent: AgentSummary): void;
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

function stopKeyOf(agent: AgentSummary): string | null {
  return agent.status === "waiting" ? `${agent.statusSince} ${agent.waitingKind}` : null;
}

/**
 * Finds the question an AI stopped on while its alert waits in the merge window (#1403), so that a push never waits
 * for a conversation or a terminal to be read. Not earlier: Claude writes the call to its record about 0.1 s after it
 * reports the stop. An answer belongs to one stop and does not count once the AI moved on.
 */
export function createAlertQuestionLookup(params: {
  readonly questionService: AlertQuestionReader | undefined;
  readonly logger: ServerLogger;
  readonly getAgent: (agentId: AgentId) => AgentSummary | null;
  /** Reading is only worth it when a phone would get the push. */
  readonly isPushWanted: () => boolean;
}): AlertQuestionLookup {
  const { questionService, logger, getAgent, isPushWanted } = params;
  const stops = new Map<AgentId, Stop>();
  let closed = false;

  function isCurrent(agentId: AgentId, stop: Stop): boolean {
    const agent = getAgent(agentId);
    return agent !== null && stopKeyOf(agent) === stop.key;
  }

  async function read(service: AlertQuestionReader, agentId: AgentId, key: string): Promise<void> {
    for (const [id, old] of stops) if (id === agentId || !isCurrent(id, old)) stops.delete(id);
    if (!isPushWanted()) return;
    const stop: Stop = { key, questionId: null };
    stops.set(agentId, stop);
    stop.questionId = await service.readPendingQuestionIdForAgent(agentId);
  }

  return {
    begin(agent): void {
      const key = stopKeyOf(agent);
      if (closed || questionService === undefined || key === null) return;
      read(questionService, agent.id, key).catch((err: unknown) => {
        const detail = { agentId: agent.id, reason: err instanceof Error ? err.message : String(err) };
        if (closed) logger.debug("alerts_question_lookup_aborted", detail);
        else logger.warn("alerts_question_lookup_failed", detail);
      });
    },
    findQuestionId(agentId): QuestionId | null {
      const known = questionService?.findPendingQuestionIdForAgent?.(agentId) ?? null;
      if (known !== null && !isObservedQuestionId(known)) return known;
      const stop = stops.get(agentId);
      return stop !== undefined && isCurrent(agentId, stop) ? stop.questionId : null;
    },
    close(): void {
      closed = true;
      stops.clear();
    },
  };
}
