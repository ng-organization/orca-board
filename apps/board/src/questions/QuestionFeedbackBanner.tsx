import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import {
  formatBoardApiError,
  formatObservedScreenMismatchError,
} from "../agents/state/labels.ts";
import { DetailedErrorAlert } from "../shared/errors/DetailedErrorAlert.tsx";
import { useOfflineNoticeShowsTailscaleHint } from "../shared/shell/tailscale-hint-context.ts";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import type { QuestionFeedbackNotice } from "./question-store.ts";

export const CORAL_ERROR_STRIP_CLASS =
  "flex w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-solid border-danger-border bg-danger-bg px-3 py-2 text-caption leading-body text-danger-fg";

export const CORAL_ERROR_BUTTON_CLASS =
  "inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer appearance-none items-center justify-center rounded-md border border-solid border-danger-border bg-bg-surface px-2 py-1 font-sans text-caption leading-tight font-medium whitespace-nowrap text-danger-fg hover:bg-danger-bg lg:min-h-0 lg:min-w-0";

const NEUTRAL_FEEDBACK_STRIP_CLASS =
  "flex w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-solid border-border-subtle bg-bg-subtle px-3 py-2 text-caption leading-body text-text-secondary";

const NEUTRAL_FEEDBACK_BUTTON_CLASS =
  "inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer appearance-none items-center justify-center rounded-md border border-solid border-border-subtle bg-bg-raised px-2 py-1 font-sans text-caption leading-tight font-medium whitespace-nowrap text-text-primary hover:border-border-strong hover:bg-bg-raised-hover lg:min-h-0 lg:min-w-0";

export function CoralErrorGlyph(): ReactElement {
  return (
    <svg
      className="size-4 shrink-0 text-danger-fg"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="8" x2="12" y2="12" />
      <line x1="12" y1="16" x2="12.01" y2="16" />
    </svg>
  );
}

function formatFeedbackText(
  locale: Locale,
  feedback: QuestionFeedbackNotice,
  suppressTailscaleHint: boolean,
): LocalizedText {
  switch (feedback.kind) {
    case "already_answered":
      return t(locale, "questions.feedback_already_answered");
    case "withdrawn":
      return t(locale, "questions.feedback_withdrawn");
    case "error":
      if (feedback.errorCode === "OBSERVED_SCREEN_MISMATCH") {
        return formatObservedScreenMismatchError(locale, feedback.mismatchReason ?? null);
      }
      if (feedback.errorCode === "INTERNAL_ERROR") {
        if (
          feedback.errorId !== undefined &&
          feedback.errorId !== null &&
          feedback.errorId.length > 0
        ) {
          return t(locale, "questions.error_submit_internal_with_id", {
            errorId: feedback.errorId,
          });
        }
        return t(locale, "errors.step.questions_answer");
      }
      return formatBoardApiError(locale, feedback.errorCode, { suppressTailscaleHint });
  }
}

export interface QuestionFeedbackBannerProps {
  readonly locale: Locale;
  readonly feedback: QuestionFeedbackNotice;
  readonly onDismiss: () => void;
}

export function QuestionFeedbackBanner(
  props: QuestionFeedbackBannerProps,
): ReactElement {
  const { locale, feedback } = props;
  const suppressTailscaleHint = useOfflineNoticeShowsTailscaleHint();
  const isError = feedback.kind === "error";
  if (
    feedback.kind === "error" &&
    feedback.errorCode === "INTERNAL_ERROR" &&
    feedback.errorDetail !== undefined &&
    feedback.errorDetail !== null
  ) {
    return (
      <DetailedErrorAlert
        locale={locale}
        detail={feedback.errorDetail}
        variant="inline"
        testId="questions-feedback-banner"
        trailingAction={
          <button
            type="button"
            className={CORAL_ERROR_BUTTON_CLASS}
            data-testid="questions-feedback-dismiss"
            onClick={() => { props.onDismiss(); }}
          >
            {t(locale, "questions.error_stale_dismiss")}
          </button>
        }
      />
    );
  }

  return (
    <div
      className={isError ? CORAL_ERROR_STRIP_CLASS : NEUTRAL_FEEDBACK_STRIP_CLASS}
      data-testid="questions-feedback-banner"
      role={isError ? "alert" : "status"}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {isError ? <CoralErrorGlyph /> : null}
        <span
          className={mergeClassNames(
            "min-w-0 wrap-anywhere",
            isError ? "text-danger-fg" : "text-text-secondary",
          )}
        >
          {formatFeedbackText(locale, feedback, suppressTailscaleHint)}
        </span>
      </div>
      <button
        type="button"
        className={isError ? CORAL_ERROR_BUTTON_CLASS : NEUTRAL_FEEDBACK_BUTTON_CLASS}
        data-testid="questions-feedback-dismiss"
        onClick={() => { props.onDismiss(); }}
      >
        {t(locale, "questions.error_stale_dismiss")}
      </button>
    </div>
  );
}
