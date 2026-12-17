import type { AgentId, PendingQuestion } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatBoardApiError } from "../agents/state/labels.ts";
import type { BoardApiErrorCode } from "../shared/api/api-client.ts";
import { QuestionCard } from "./QuestionCard.tsx";
import { QuestionFeedbackBanner } from "./QuestionFeedbackBanner.tsx";
import type { QuestionFeedbackNotice } from "./question-store.ts";
import type { QuestionsController } from "./use-questions.ts";

export interface ConversationQuestionsProps {
  readonly locale: Locale;
  readonly agentId: AgentId;
  readonly machineCode: string;
  readonly controller: QuestionsController;
  readonly referenceNowMs: number;
}

function belongsToAgentConversation(
  question: PendingQuestion,
  agentId: AgentId,
  machineCode: string,
): boolean {
  if (question.agentId === agentId) return true;
  return (
    question.agentId === null &&
    question.kind === "login" &&
    question.login?.scope === "machine" &&
    machineCode !== "" &&
    question.machineCode === machineCode
  );
}

function ConversationQuestionFeedback(props: {
  readonly locale: Locale;
  readonly errorCode: BoardApiErrorCode | null;
  readonly agentFeedback: QuestionFeedbackNotice | null;
  readonly onRefresh: () => void;
  readonly onDismiss: () => void;
}): ReactElement | null {
  const { locale, errorCode, agentFeedback, onRefresh, onDismiss } = props;
  if (errorCode === null && agentFeedback === null) return null;
  return (
    <div className="conversation-question-feedback">
      {errorCode !== null ? (
        <div className="question-inline-error" data-testid="questions-error-banner" role="alert">
          <span className="question-inline-error-text">
            {formatBoardApiError(locale, errorCode)}
          </span>
          <button type="button" className="secondary-button" onClick={onRefresh}>
            {t(locale, "questions.refresh_button")}
          </button>
        </div>
      ) : null}
      {agentFeedback !== null ? (
        <QuestionFeedbackBanner locale={locale} feedback={agentFeedback} onDismiss={onDismiss} />
      ) : null}
    </div>
  );
}

export function ConversationQuestions(
  props: ConversationQuestionsProps,
): ReactElement | null {
  const { locale, agentId, machineCode, controller, referenceNowMs } = props;
  const { snapshot } = controller;
  const agentQuestions = snapshot.questions.filter((q) =>
    belongsToAgentConversation(q, agentId, machineCode),
  );
  const rawFeedback = snapshot.feedbackByAgent[agentId] ?? null;
  const agentFeedback =
    rawFeedback !== null && rawFeedback.agentId === agentId && rawFeedback.kind !== "answered"
      ? rawFeedback
      : null;

  if (agentQuestions.length === 0 && agentFeedback === null && snapshot.errorCode === null) {
    return null;
  }

  return (
    <>
      {agentQuestions.length > 0 ? (
        <div className="conversation-questions" data-testid="conversation-questions">
          <div className="conversation-questions-inner">
            {agentQuestions.map((question) => (
              <QuestionCard
                key={question.id}
                locale={locale}
                question={question}
                referenceNowMs={referenceNowMs}
                isSubmitting={snapshot.submittingIds.has(question.id)}
                onSubmitAnswer={controller.submitAnswer}
              />
            ))}
          </div>
        </div>
      ) : null}
      <ConversationQuestionFeedback
        locale={locale}
        errorCode={snapshot.errorCode}
        agentFeedback={agentFeedback}
        onRefresh={controller.refresh}
        onDismiss={() => { controller.dismissAgentFeedback(agentId); }}
      />
    </>
  );
}
