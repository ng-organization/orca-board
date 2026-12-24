import {
  isObservedApprovalReadOnlyReason,
  type ApprovalQuestionDetail,
  type ObservedApprovalReadOnlyReason,
  type PendingQuestion,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText, type MessageKey } from "@orca-board/i18n";

const READONLY_REASON_MESSAGE_KEYS = {
  status: "approval_readonly.unrecognized",
  mismatch: "approval_readonly.unrecognized",
  subagent: "approval_readonly.unrecognized",
  unreadable: "approval_readonly.too_long",
  "too-long": "approval_readonly.too_long",
  pending: "approval_readonly.pending",
  "home-path": "approval_readonly.home_path",
  "screen-unavailable": "questions.approval_manual_notice",
  unreachable: "questions.approval_manual_notice",
  "record-unavailable": "questions.approval_manual_notice",
} as const satisfies Readonly<Record<ObservedApprovalReadOnlyReason, MessageKey>>;

export function resolveObservedReadOnlyReason(
  question: PendingQuestion,
  detail: ApprovalQuestionDetail,
): ObservedApprovalReadOnlyReason | null {
  if (question.source !== "observed" || question.answerableOnBoard) return null;
  const trimmed = detail.summary?.trim();
  return isObservedApprovalReadOnlyReason(trimmed) ? trimmed : null;
}

export function resolveApprovalExplanation(
  locale: Locale,
  detail: ApprovalQuestionDetail,
  readOnlyReason: ObservedApprovalReadOnlyReason | null,
): LocalizedText {
  if (readOnlyReason !== null) {
    return detail.toolName.trim().toLowerCase() === "permission"
      ? t(locale, READONLY_REASON_MESSAGE_KEYS[readOnlyReason])
      : t(locale, "questions.approval_default_prompt", { toolName: detail.toolName });
  }
  const trimmedSummary = detail.summary?.trim() ?? "";
  return trimmedSummary.length > 0
    ? t(locale, "questions.raw_text", { text: trimmedSummary })
    : t(locale, "questions.approval_default_prompt", { toolName: detail.toolName });
}

export function resolveApprovalManualNoticeText(
  locale: Locale,
  detail: ApprovalQuestionDetail,
  readOnlyReason: ObservedApprovalReadOnlyReason | null,
): LocalizedText | null | undefined {
  if (readOnlyReason === null) return undefined;
  return detail.toolName.trim().toLowerCase() === "permission"
    ? null
    : t(locale, READONLY_REASON_MESSAGE_KEYS[readOnlyReason]);
}
