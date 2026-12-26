import type { AgentId } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatBoardApiError } from "../agents/state/labels.ts";
import { useOfflineNoticeShowsTailscaleHint } from "../shared/shell/tailscale-hint-context.ts";
import type { BoardApiErrorCode, InternalErrorDetail } from "../shared/api/api-client.ts";
import { DetailedErrorAlert } from "../shared/errors/DetailedErrorAlert.tsx";
import { useForegroundNetworkErrorQuiet } from "../shared/api/foreground-wake.ts";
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
  readonly controller: QuestionsController;
  readonly isForegroundQuiet?: boolean | undefined;
}

function ConversationQuestionFeedback(props: {
  readonly locale: Locale;
  readonly errorCode: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
  readonly agentFeedback: QuestionFeedbackNotice | null;
  readonly onRefresh: () => void;
  readonly onDismissError: () => void;
  readonly onDismissFeedback: () => void;
}): ReactElement | null {
  const { locale, errorCode, errorDetail, agentFeedback, onRefresh, onDismissError, onDismissFeedback } = props;
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  if (errorCode === null && agentFeedback === null) return null;
  const errorActions = (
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
  );
  return (
    <div className="shrink-0 px-3 pt-1 pb-0">
      <div className="mx-auto flex w-full max-w-(--size-desktop-content-max) min-w-0 flex-col gap-1.5">
        {errorCode !== null ? (
          errorCode === "INTERNAL_ERROR" && errorDetail !== null ? (
            <DetailedErrorAlert
              locale={locale} detail={errorDetail} variant="inline"
              testId="questions-error-banner" trailingAction={errorActions}
            />
          ) : (
            <div className={CORAL_ERROR_STRIP_CLASS} data-testid="questions-error-banner" role="alert">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <CoralErrorGlyph />
                <span className="min-w-0 wrap-anywhere text-danger-fg">
                  {errorCode === "INTERNAL_ERROR"
                    ? t(locale, "errors.step.questions_list")
                    : formatBoardApiError(locale, errorCode, { suppressTailscaleHint })}
                </span>
              </div>
              {errorActions}
            </div>
          )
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
  const { locale, agentId, controller } = props;
  const { snapshot } = controller;
  const isNetworkQuiet = useForegroundNetworkErrorQuiet(
    snapshot.errorCode === "NETWORK_ERROR",
    props.isForegroundQuiet === true,
  );
  const visibleErrorCode =
    isNetworkQuiet && snapshot.errorCode === "NETWORK_ERROR" ? null : snapshot.errorCode;
  const rawFeedback = snapshot.feedbackByAgent[agentId] ?? null;
  const agentFeedback =
    rawFeedback !== null && rawFeedback.agentId === agentId ? rawFeedback : null;

  if (agentFeedback === null && visibleErrorCode === null) {
    return null;
  }

  return (
    <ConversationQuestionFeedback
      locale={locale}
      errorCode={visibleErrorCode}
      errorDetail={visibleErrorCode === null ? null : snapshot.errorDetail}
      agentFeedback={agentFeedback}
      onRefresh={controller.refresh}
      onDismissError={controller.dismissListError}
      onDismissFeedback={() => { controller.dismissAgentFeedback(agentId); }}
    />
  );
}
