import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { formatBoardApiError } from "../agents/state/labels.ts";
import type { QuestionFeedbackNotice } from "./question-store.ts";

function formatFeedbackText(
  locale: Locale,
  feedback: QuestionFeedbackNotice,
): LocalizedText {
  switch (feedback.kind) {
    case "answered":
      return t(locale, "questions.feedback_answered");
    case "already_answered":
      return t(locale, "questions.feedback_already_answered");
    case "withdrawn":
      return t(locale, "questions.feedback_withdrawn");
    case "error":
      return formatBoardApiError(locale, feedback.errorCode);
  }
}

function getFeedbackTone(
  feedback: QuestionFeedbackNotice,
): "info" | "warning" | "error" {
  if (feedback.kind === "answered") return "info";
  if (feedback.kind === "error") return "error";
  return "warning";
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
  const feedbackIsError = feedback.kind === "error";

  return (
    <div
      className={
        feedbackIsError
          ? "question-inline-error"
          : `detail-notice detail-notice--${getFeedbackTone(feedback)}`
      }
      data-testid="questions-feedback-banner"
      role={feedbackIsError ? "alert" : "status"}
    >
      <span className={feedbackIsError ? "question-inline-error-text" : ""}>
        {formatFeedbackText(locale, feedback)}
      </span>
      <button
        type="button"
        className="secondary-button"
        data-testid="questions-feedback-dismiss"
        onClick={() => { props.onDismiss(); }}
      >
        {t(locale, "questions.error_stale_dismiss")}
      </button>
    </div>
  );
}
