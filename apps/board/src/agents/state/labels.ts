import type {
  AgentProvider,
  AgentSummary,
  ConversationFallbackReason,
  InterruptOutcome,
  MessageDeliveryState,
  ToolCallStatus,
  WaitingKind,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { getErrorMessageKey, type BoardApiErrorCode } from "../../shared/api/api-client.ts";
import {
  formatSidebarRowAriaLabel,
  formatSidebarRowTitle,
  formatTerminalFamilyLabel,
  formatTerminalLabelSummary,
  resolveTreeRowLabels,
} from "../../terminals/tree/TerminalTreeParts.tsx";
import type { BoardConnectionState } from "./board-store.ts";

/** The parts any place that shows a conversation's name needs; the dictionary joins them. */
export interface AgentNameParts {
  readonly name: string;
  readonly customName?: string | null | undefined;
  readonly defaultFolderName?: string | null | undefined;
  readonly provider: AgentProvider | null;
}

/** The one way a conversation's name is shown: left column, page head, question card, read-aloud text. */
export function formatAgentNameParts(locale: Locale, parts: AgentNameParts): string {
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

export function formatConnectionLabel(
  locale: Locale,
  state: BoardConnectionState,
): LocalizedText {
  switch (state) {
    case "connected":
      return t(locale, "board.connection_connected");
    case "reconnecting":
      return t(locale, "board.connection_reconnecting");
    case "offline":
      return t(locale, "board.connection_offline");
    case "idle":
    case "connecting":
      return t(locale, "board.connection_connecting");
  }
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

function formatConversationOrQuestionError(
  locale: Locale,
  code: BoardApiErrorCode,
): LocalizedText | null {
  if (code === "TERMINAL_NOT_READY") return t(locale, "conversation.error_terminal_not_ready");
  if (code === "AGENT_STATUS_NOT_SENDABLE") return t(locale, "conversation.error_status_not_sendable");
  if (code === "AGENT_NOT_RUNNING") return t(locale, "conversation.error_agent_not_running");
  if (code === "IMAGE_TOO_LARGE") return t(locale, "conversation.error_image_too_large");
  if (code === "UNSUPPORTED_IMAGE_TYPE") return t(locale, "conversation.error_image_type");
  if (code === "IMAGE_ATTACHMENT_NOT_FOUND") return t(locale, "conversation.error_image_expired");
  if (code === "MACHINE_UNREACHABLE") return t(locale, "conversation.error_machine_unreachable");
  if (
    code === "TERMINAL_NOT_FOUND" ||
    code === "CONVERSATION_SESSION_NOT_FOUND" ||
    code === "CONVERSATION_OUTPUT_NOT_FOUND" ||
    code === "MACHINE_NOT_FOUND"
  ) {
    return t(locale, "conversation.error_not_found");
  }
  if (code === "QUESTION_NOT_FOUND") return t(locale, "questions.feedback_withdrawn");
  if (code === "QUESTION_ALREADY_RESOLVED") return t(locale, "questions.feedback_already_answered");
  if (code === "QUESTION_NOT_ANSWERABLE_ON_BOARD") return t(locale, "questions.error_not_answerable");
  if (code === "BOARD_DEVICE_CREDENTIAL_REQUIRED") return t(locale, "questions.error_board_device_required");
  if (code === "INVALID_QUESTION_ANSWER" || code === "LAUNCH_PROVIDER_UNSUPPORTED") {
    return t(locale, "questions.error_invalid_answer");
  }
  if (code === "AGENT_LAUNCH_FAILED") return t(locale, "errors.message.backend_unavailable");
  if (code === "INVALID_CURSOR") return t(locale, "errors.message.invalid_cursor");
  return null;
}

export function formatBoardApiError(
  locale: Locale,
  code: BoardApiErrorCode,
  options?: { readonly retryAfterSeconds?: number | null | undefined },
): LocalizedText {
  if (code === "NETWORK_ERROR") {
    return t(locale, "board.error_backend_unreachable");
  }
  if (
    code === "RATE_LIMITED" &&
    options?.retryAfterSeconds !== undefined &&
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
  readonly rowTitle: LocalizedText | undefined;
  readonly rowAriaLabel: LocalizedText | undefined;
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
  const rowLabels = resolveTreeRowLabels(locale, agent.roleLabel, agent.groupLabel, hidesGroup);
  const { roleLabel, groupLabel } = rowLabels;
  const summary = formatTerminalLabelSummary(locale, roleLabel, groupLabel);
  return {
    displayName,
    rowLabels,
    rowTitle: isSidebar
      ? formatSidebarRowTitle(locale, familyText, statusText, roleLabel, groupLabel)
      : (summary ?? undefined),
    rowAriaLabel: isSidebar
      ? formatSidebarRowAriaLabel(locale, displayName, familyText, statusText, roleLabel, groupLabel)
      : undefined,
    openAriaLabel: summary === null
      ? t(locale, "board.open_conversation_aria", { name: displayName })
      : t(locale, "board.open_conversation_with_labels_aria", { name: displayName, labels: summary }),
  };
}
