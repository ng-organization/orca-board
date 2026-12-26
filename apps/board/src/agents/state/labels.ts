import type {
  AgentProvider,
  AgentSummary,
  ConversationFallbackReason,
  InterruptOutcome,
  MessageDeliveryState,
  ObservedScreenMismatchReason,
  ToolCallStatus,
  WaitingKind,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { getErrorMessageKey, type BoardApiErrorCode } from "../../shared/api/api-client.ts";
import { isNavigatorOffline } from "../../shared/shell/host-reachability.ts";
import { resolveTreeRowLabels } from "../../terminals/tree/role-labels.ts";
import {
  formatSidebarRowAriaLabel,
  formatSidebarRowTitle,
  formatTerminalFamilyLabel,
  formatTerminalLabelSummary,
} from "../../terminals/tree/TerminalTreeParts.tsx";

/** The parts any place that shows a conversation's name needs; the dictionary joins them. */
interface AgentNameParts {
  readonly name: string;
  readonly customName?: string | null | undefined;
  readonly defaultFolderName?: string | null | undefined;
  readonly provider: AgentProvider | null;
}

/** The one way a conversation's name is shown: left column, page head, read-aloud text. */
function formatAgentNameParts(locale: Locale, parts: AgentNameParts): string {
  if (parts.customName !== undefined && parts.customName !== null) {
    return parts.customName;
  }
  if (parts.defaultFolderName !== undefined && parts.defaultFolderName !== null) {
    return t(locale, "board.agent_default_name", {
      provider: formatProviderLabel(locale, parts.provider ?? "other"),
      folder: parts.defaultFolderName,
    });
  }
  return parts.name;
}

export function formatAgentDisplayName(
  locale: Locale,
  agent: AgentSummary,
): string {
  return formatAgentNameParts(locale, agent);
}

export function formatProviderLabel(
  locale: Locale,
  provider: AgentProvider,
): LocalizedText {
  switch (provider) {
    case "claude_code":
      return t(locale, "board.provider_claude_code");
    case "agy":
      return t(locale, "board.provider_agy");
    case "codex":
      return t(locale, "board.provider_codex");
    case "other":
      return t(locale, "board.provider_other");
  }
}

function formatWaitingStatusLabel(
  locale: Locale,
  kind: WaitingKind,
): LocalizedText {
  switch (kind) {
    case "approval":
      return t(locale, "board.status_waiting_approval");
    case "answer":
      return t(locale, "board.status_waiting_answer");
    case "login":
      return t(locale, "board.status_waiting_login");
  }
}

export function formatNonWaitingAgentStatusLabel(
  locale: Locale,
  status: Exclude<AgentSummary["status"], "waiting">,
): LocalizedText {
  switch (status) {
    case "working":
      return t(locale, "board.status_working");
    case "new_reply":
      return t(locale, "board.status_new_reply");
    case "error":
      return t(locale, "board.status_error");
    case "idle":
      return t(locale, "board.status_idle");
    case "unreported":
      return t(locale, "board.status_unreported");
  }
}

export function formatAgentStatusLabel(
  locale: Locale,
  agent: AgentSummary,
): LocalizedText {
  if (agent.status === "waiting") {
    return formatWaitingStatusLabel(locale, agent.waitingKind);
  }
  return formatNonWaitingAgentStatusLabel(locale, agent.status);
}

export function formatDeliveryStateLabel(
  locale: Locale,
  state: MessageDeliveryState,
): LocalizedText {
  switch (state) {
    case "delivered":
      return t(locale, "conversation.delivery_delivered");
    case "read":
      return t(locale, "conversation.delivery_read");
    case "queued":
      return t(locale, "conversation.delivery_queued");
  }
}

export function formatToolStatusLabel(
  locale: Locale,
  status: ToolCallStatus,
): LocalizedText {
  switch (status) {
    case "running":
      return t(locale, "conversation.tool_status_running");
    case "succeeded":
      return t(locale, "conversation.tool_status_succeeded");
    case "failed":
      return t(locale, "conversation.tool_status_failed");
  }
}

export function formatFallbackReasonLabel(
  locale: Locale,
  reason: ConversationFallbackReason,
): LocalizedText {
  switch (reason) {
    case "unreadable_format":
      return t(locale, "conversation.fallback_unreadable");
    case "unsupported_provider":
      return t(locale, "conversation.fallback_unsupported");
    case "file_unavailable":
      return t(locale, "conversation.fallback_unavailable");
  }
}

export function formatInterruptOutcomeLabel(
  locale: Locale,
  outcome: InterruptOutcome,
): LocalizedText {
  switch (outcome) {
    case "interrupted":
      return t(locale, "conversation.stop_outcome_interrupted");
    case "already_idle":
      return t(locale, "conversation.stop_outcome_already_idle");
    case "timed_out":
      return t(locale, "conversation.stop_outcome_timed_out");
  }
}

export function formatObservedScreenMismatchError(
  locale: Locale,
  reason: ObservedScreenMismatchReason | null,
): LocalizedText {
  switch (reason) {
    case "prompt_not_on_screen":
    case null:
      return t(locale, "questions.mismatch_prompt_not_on_screen");
    case "question_mismatch":
      return t(locale, "questions.mismatch_question");
    case "command_mismatch":
      return t(locale, "questions.mismatch_command");
    case "option_missing":
      return t(locale, "questions.mismatch_option_missing");
    case "option_order_mismatch":
      return t(locale, "questions.mismatch_option_order");
    case "approval_options_mismatch":
      return t(locale, "questions.mismatch_approval_options");
    case "cursor_not_found":
      return t(locale, "questions.mismatch_cursor");
    case "screen_read_failed":
      return t(locale, "questions.mismatch_screen_read_failed");
    case "post_key_send_failed":
      return t(locale, "questions.mismatch_post_key_send_failed");
    case "post_key_screen_read_failed":
      return t(locale, "questions.mismatch_post_key_screen_read_failed");
    case "screen_unchanged_after_keys":
      return t(locale, "questions.mismatch_unchanged_after_keys");
  }
}

const DIRECT_DOMAIN_ERROR_ENTRIES = [
  ["TERMINAL_NOT_READY", "conversation.error_terminal_not_ready"],
  ["AGENT_STATUS_NOT_SENDABLE", "conversation.error_status_not_sendable"],
  ["AGENT_NOT_RUNNING", "conversation.error_agent_not_running"],
  ["IMAGE_TOO_LARGE", "conversation.error_image_too_large"],
  ["UNSUPPORTED_IMAGE_TYPE", "conversation.error_image_type"],
  ["IMAGE_ATTACHMENT_NOT_FOUND", "conversation.error_image_expired"],
  ["MACHINE_UNREACHABLE", "conversation.error_machine_unreachable"],
  ["MACHINE_BUSY_TIMEOUT", "conversation.retrying_machine_busy"],
  ["CONVERSATION_LOCATE_TEMPORARILY_UNAVAILABLE", "conversation.retrying_locate"],
  ["TERMINAL_NOT_FOUND", "conversation.error_not_found"],
  ["CONVERSATION_SESSION_NOT_FOUND", "conversation.error_not_found"],
  ["CONVERSATION_OUTPUT_NOT_FOUND", "conversation.error_not_found"],
  ["MACHINE_NOT_FOUND", "conversation.error_not_found"],
  ["QUESTION_NOT_FOUND", "questions.feedback_withdrawn"],
  ["QUESTION_ALREADY_RESOLVED", "questions.feedback_already_answered"],
  ["QUESTION_CHANGED", "errors.message.question_changed"],
  ["QUESTION_NOT_ANSWERABLE_ON_BOARD", "questions.error_not_answerable"],
  ["OBSERVED_FREE_TEXT_NOT_ALLOWED", "questions.error_observed_free_text"],
  ["BOARD_DEVICE_CREDENTIAL_REQUIRED", "questions.error_board_device_required"],
  ["INVALID_QUESTION_ANSWER", "questions.error_invalid_answer"],
  ["LAUNCH_PROVIDER_UNSUPPORTED", "questions.error_invalid_answer"],
  ["AGENT_LAUNCH_FAILED", "errors.message.backend_unavailable"],
  ["INVALID_CURSOR", "errors.message.invalid_cursor"],
  ["UNAUTHORIZED", "board.pairing_expired"],
] as const;

const DIRECT_DOMAIN_ERROR_KEYS = new Map<
  BoardApiErrorCode,
  (typeof DIRECT_DOMAIN_ERROR_ENTRIES)[number][1]
>(DIRECT_DOMAIN_ERROR_ENTRIES);

function formatConversationOrQuestionError(
  locale: Locale,
  code: BoardApiErrorCode,
): LocalizedText | null {
  if (code === "OBSERVED_SCREEN_MISMATCH") {
    return formatObservedScreenMismatchError(locale, null);
  }
  const key = DIRECT_DOMAIN_ERROR_KEYS.get(code);
  return key !== undefined ? t(locale, key) : null;
}

/** Formats an API error code into localized copy; suppresses the Tailscale hint when the offline notice already shows it. */
export function formatBoardApiError(
  locale: Locale,
  code: BoardApiErrorCode,
  options: {
    readonly retryAfterSeconds?: number | null | undefined;
    readonly isHostUnreachable?: boolean | undefined;
    readonly suppressTailscaleHint: boolean;
  },
): LocalizedText {
  if (code === "NETWORK_ERROR") {
    const message = t(locale, "board.error_backend_unreachable");
    if (
      !options.suppressTailscaleHint &&
      (options.isHostUnreachable === true || isNavigatorOffline())
    ) {
      return t(locale, "board.error_backend_unreachable_host", {
        message,
        hint: t(locale, "shell_recovery.unreachable_tailscale_hint"),
      });
    }
    return message;
  }
  if (
    code === "RATE_LIMITED" &&
    options.retryAfterSeconds !== undefined &&
    options.retryAfterSeconds !== null
  ) {
    return t(locale, "board.pairing_rate_limited_seconds", {
      count: options.retryAfterSeconds,
    });
  }
  const domainMsg = formatConversationOrQuestionError(locale, code);
  if (domainMsg !== null) return domainMsg;
  return t(locale, getErrorMessageKey(code));
}

export function formatByteSizeText(locale: Locale, bytes: number): LocalizedText {
  const size =
    bytes < 1024
      ? `${String(bytes)} B`
      : bytes < 1024 * 1024
        ? `${(bytes / 1024).toFixed(1)} KB`
        : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return t(locale, "conversation.tool_output_bytes", { size });
}

export interface AgentRowText {
  readonly displayName: string;
  readonly rowLabels: ReturnType<typeof resolveTreeRowLabels>;
  readonly rowTitle: LocalizedText;
  readonly rowAriaLabel: LocalizedText;
  readonly openAriaLabel: LocalizedText;
}

/** Everything a conversation row says about itself, all under the one displayed name. */
export function resolveAgentRowText(
  locale: Locale,
  agent: AgentSummary,
  isSidebar: boolean,
  suppressGroupLabel: boolean,
): AgentRowText {
  const displayName = formatAgentDisplayName(locale, agent);
  const statusText = formatAgentStatusLabel(locale, agent);
  const familyText = formatTerminalFamilyLabel(locale, agent.provider);
  // The left column never tags rows with their group: the tree already shows it.
  const hidesGroup = suppressGroupLabel || isSidebar;
  const rowLabels = resolveTreeRowLabels(locale, agent.roleLabel, agent.groupLabel, hidesGroup, displayName);
  const { roleLabel, groupLabel } = rowLabels;
  const sameVendor = agent.sameVendorReview === true;
  const summary = formatTerminalLabelSummary(locale, roleLabel, groupLabel, sameVendor);
  return {
    displayName,
    rowLabels,
    rowTitle: formatSidebarRowTitle(locale, familyText, statusText, roleLabel, groupLabel, sameVendor),
    rowAriaLabel: formatSidebarRowAriaLabel(locale, displayName, familyText, statusText, roleLabel, groupLabel, sameVendor),
    openAriaLabel: summary === null
      ? t(locale, "board.open_conversation_aria", { name: displayName })
      : t(locale, "board.open_conversation_with_labels_aria", { name: displayName, labels: summary }),
  };
}
