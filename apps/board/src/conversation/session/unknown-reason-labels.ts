import type { ContextUsageUnknownReason } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";

/** One sentence per reason; a reason without one does not type-check. Conversation reasons are part of this set. */
const UNKNOWN_REASON_KEYS = {
  registration_in_other_dir: "conversation.unknown_reason_registration_in_other_dir",
  registration_corrupt: "conversation.unknown_reason_registration_corrupt",
  proc_start_mismatch: "conversation.unknown_reason_proc_start_mismatch",
  missing_pid: "conversation.unknown_reason_missing_pid",
  remote_script_failed: "conversation.unknown_reason_remote_script_failed",
  remote_exec_timeout: "conversation.unknown_reason_remote_exec_timeout",
  remote_lsof_failed: "conversation.unknown_reason_remote_lsof_failed",
  transcript_missing: "conversation.unknown_reason_transcript_missing",
  registration_not_found: "conversation.unknown_reason_registration_not_found",
  session_lock_not_found: "conversation.unknown_reason_session_lock_not_found",
  agent_exited: "conversation.unknown_reason_agent_exited",
  local_probe_failed: "conversation.unknown_reason_local_probe_failed",
  context_limit_unknown: "conversation.unknown_reason_context_limit_unknown",
  usage_record_not_found: "conversation.unknown_reason_usage_record_not_found",
} as const satisfies Readonly<Record<ContextUsageUnknownReason, `conversation.unknown_reason_${string}`>>;

export function formatUnknownReason(locale: Locale, reason: ContextUsageUnknownReason): LocalizedText {
  return t(locale, UNKNOWN_REASON_KEYS[reason]);
}
