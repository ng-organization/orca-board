import type { AgentId, PendingQuestion } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatBoardApiError } from "../agents/state/labels.ts";
import type { BoardApiErrorCode } from "../shared/api/api-client.ts";
import { useForegroundNetworkErrorQuiet } from "../shared/api/foreground-wake.ts";
import { QuestionCard } from "./QuestionCard.tsx";
import {
  CORAL_ERROR_BUTTON_CLASS,
  CORAL_ERROR_STRIP_CLASS,
  CoralErrorGlyph,
  QuestionFeedbackBanner,
} from "./QuestionFeedbackBanner.tsx";
import type { QuestionFeedbackNotice } from "./question-store.ts";
import type { QuestionsController } from "./use-questions.ts";

export interface ConversationQuestionsProps {
  readonly locale: Locale;
  readonly agentId: AgentId;
  readonly machineCode: string;
  readonly controller: QuestionsController;
  readonly referenceNowMs: number;
  readonly isForegroundQuiet?: boolean | undefined;
}

function belongsToInlineConversationCards(
  question: PendingQuestion,
  agentId: AgentId,
  machineCode: string,
): boolean {
  if (question.kind === "approval" || question.kind === "ask_user") return false;
  if (question.agentId === agentId) return true;
  return (
    question.agentId === null &&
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
  readonly onDismissError: () => void;
  readonly onDismissFeedback: () => void;
}): ReactElement | null {
  const { locale, errorCode, agentFeedback, onRefresh, onDismissError, onDismissFeedback } = props;
  if (errorCode === null && agentFeedback === null) return null;
  return (
    <div className="shrink-0 px-3 pt-1 pb-0">
      <div className="mx-auto flex w-full max-w-(--size-desktop-content-max) min-w-0 flex-col gap-1.5">
        {errorCode !== null ? (
          <div className={CORAL_ERROR_STRIP_CLASS} data-testid="questions-error-banner" role="alert">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <CoralErrorGlyph />
              <span className="min-w-0 wrap-anywhere text-danger-fg">
                {formatBoardApiError(locale, errorCode)}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <button type="button" className={CORAL_ERROR_BUTTON_CLASS} onClick={onRefresh}>
                {t(locale, "questions.refresh_button")}
              </button>
              <button
                type="button"
                className={CORAL_ERROR_BUTTON_CLASS}
                data-testid="questions-error-dismiss"
                onClick={onDismissError}
              >
                {t(locale, "questions.error_stale_dismiss")}
              </button>
            </div>
          </div>
        ) : null}
        {agentFeedback !== null ? (
          <QuestionFeedbackBanner locale={locale} feedback={agentFeedback} onDismiss={onDismissFeedback} />
        ) : null}
      </div>
    </div>
  );
}

export function ConversationQuestions(
  props: ConversationQuestionsProps,
): ReactElement | null {
  const { locale, agentId, machineCode, controller, referenceNowMs } = props;
  const { snapshot } = controller;
  const isNetworkQuiet = useForegroundNetworkErrorQuiet(
    snapshot.errorCode === "NETWORK_ERROR",
    props.isForegroundQuiet === true,
  );
  const visibleErrorCode =
    isNetworkQuiet && snapshot.errorCode === "NETWORK_ERROR" ? null : snapshot.errorCode;
  const agentQuestions = snapshot.questions.filter((q) =>
    belongsToInlineConversationCards(q, agentId, machineCode),
  );
  const rawFeedback = snapshot.feedbackByAgent[agentId] ?? null;
  const agentFeedback =
    rawFeedback !== null && rawFeedback.agentId === agentId ? rawFeedback : null;

  if (agentQuestions.length === 0 && agentFeedback === null && visibleErrorCode === null) {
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
              />
            ))}
          </div>
        </div>
      ) : null}
      <ConversationQuestionFeedback
        locale={locale}
        errorCode={visibleErrorCode}
        agentFeedback={agentFeedback}
        onRefresh={controller.refresh}
        onDismissError={controller.dismissListError}
        onDismissFeedback={() => { controller.dismissAgentFeedback(agentId); }}
      />
    </>
  );
}
