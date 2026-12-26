import {
  isObservedApprovalReadOnlyReason,
  type ApprovalQuestionDetail,
  type ObservedApprovalReadOnlyReason,
  type PendingQuestion,
  type PermissionSuggestionOption,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText, type MessageKey } from "@orca-board/i18n";

export const SCREEN_BOX_CHEVRON = "\u203a";
const SCREEN_BOX_HOME_MARKER = "\u3008HOME\u3009";
const SCREEN_APPROVAL_TOOL_RE = /^(?:bash|edit|update|write)$/iu;
const FULL_DASHED_RULE_RE = /^\u254c{20,}$/u;

export interface ScreenApprovalBoxSegment {
  readonly key: string;
  readonly isHomeMarker: boolean;
  readonly text: string;
}

export type ScreenApprovalBoxRow =
  | { readonly kind: "separator"; readonly key: string }
  | {
      readonly kind: "line";
      readonly key: string;
      readonly segments: readonly ScreenApprovalBoxSegment[];
    };

export interface ParsedScreenApprovalBox {
  readonly rows: readonly ScreenApprovalBoxRow[];
  readonly hasHomeMarker: boolean;
}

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

export function formatSuggestionScope(
  locale: Locale,
  option: PermissionSuggestionOption,
  isWorkerRole: boolean,
): LocalizedText {
  if (isWorkerRole || option.destination === "session") {
    return t(locale, "questions.approval_scope_session");
  }
  return t(locale, "questions.approval_scope_local");
}

export function resolveObservedReadOnlyReason(
  question: PendingQuestion,
  detail: ApprovalQuestionDetail,
): ObservedApprovalReadOnlyReason | null {
  if (question.source !== "observed" || question.answerableOnBoard) return null;
  const trimmed = detail.summary?.trim();
  return isObservedApprovalReadOnlyReason(trimmed) ? trimmed : null;
}

/** What the AI said, on a card whose screen was not read; blank says nothing. */
function unreadScreenWords(detail: ApprovalQuestionDetail, readOnlyReason: ObservedApprovalReadOnlyReason): string | null {
  const said = detail.inputPreview;
  return readOnlyReason === "screen-unavailable" && said !== null && said.trim().length > 0 ? said : null;
}

export function resolveApprovalExplanation(
  locale: Locale,
  detail: ApprovalQuestionDetail,
  readOnlyReason: ObservedApprovalReadOnlyReason | null,
): LocalizedText {
  if (readOnlyReason !== null) {
    // A card whose screen was not read carries what the AI said here; it stays where it would be read.
    const said = unreadScreenWords(detail, readOnlyReason);
    if (said !== null) return t(locale, "questions.raw_text", { text: said });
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
  const normalizedToolName = detail.toolName.trim().toLowerCase();
  const isQuestionCard = normalizedToolName === "question";
  if (readOnlyReason === null) {
    return isQuestionCard ? t(locale, "questions.ask_manual_notice") : undefined;
  }
  if (normalizedToolName === "permission" && unreadScreenWords(detail, readOnlyReason) === null) {
    return null;
  }
  const messageKey = READONLY_REASON_MESSAGE_KEYS[readOnlyReason];
  return t(
    locale,
    isQuestionCard && messageKey === "questions.approval_manual_notice"
      ? "questions.ask_manual_notice"
      : messageKey,
  );
}

export function isScreenRecognizedApprovalCard(
  question: PendingQuestion,
  detail: ApprovalQuestionDetail,
): boolean {
  return (
    question.source === "observed" &&
    question.provider === "claude_code" &&
    question.answerableOnBoard &&
    detail.command !== null &&
    SCREEN_APPROVAL_TOOL_RE.test(detail.toolName.trim())
  );
}

function splitHomeMarkerSegments(
  line: string,
  rowKey: string,
): readonly ScreenApprovalBoxSegment[] {
  if (!line.includes(SCREEN_BOX_HOME_MARKER)) {
    return line.length === 0
      ? []
      : [{ key: `${rowKey}-0`, isHomeMarker: false, text: line }];
  }
  const parts = line.split(SCREEN_BOX_HOME_MARKER);
  const out: ScreenApprovalBoxSegment[] = [];
  let offset = 0;
  for (const [idx, part] of parts.entries()) {
    if (idx > 0) {
      out.push({
        key: `${rowKey}-h-${String(offset)}`,
        isHomeMarker: true,
        text: SCREEN_BOX_HOME_MARKER,
      });
      offset += SCREEN_BOX_HOME_MARKER.length;
    }
    if (part.length > 0) {
      out.push({
        key: `${rowKey}-t-${String(offset)}`,
        isHomeMarker: false,
        text: part,
      });
      offset += part.length;
    }
  }
  return out;
}

export function parseScreenApprovalBoxText(commandText: string): ParsedScreenApprovalBox {
  const lines = commandText.split("\n");
  const rows: ScreenApprovalBoxRow[] = [];
  let charOffset = 0;
  for (const line of lines) {
    const rowKey = `r-${String(charOffset)}`;
    if (FULL_DASHED_RULE_RE.test(line)) {
      rows.push({ kind: "separator", key: `sep-${String(charOffset)}` });
    } else {
      rows.push({
        kind: "line",
        key: rowKey,
        segments: splitHomeMarkerSegments(line, rowKey),
      });
    }
    charOffset += line.length + 1;
  }
  return {
    rows,
    hasHomeMarker: commandText.includes(SCREEN_BOX_HOME_MARKER),
  };
}
