export const QUOTA_UNAVAILABLE_REASONS = [
  "not_configured",
  "command_not_found",
  "not_logged_in",
  "login_expired",
  "rate_limited",
  "free_plan",
  "timeout",
  "parse_error",
  "command_failed",
  "no_data",
] as const;

export const AGENT_QUOTA_UNAVAILABLE_REASONS = [
  ...QUOTA_UNAVAILABLE_REASONS,
  "remote_quota_not_queried",
  "account_not_identified",
  "account_label_unmapped",
  "account_not_listed",
  "session_quota_missing",
  "session_quota_unreadable",
  "session_quota_invalid",
  "session_quota_blocked",
] as const;

export const SESSION_LOCATE_MISS_REASONS = [
  "registration_in_other_dir",
  "registration_corrupt",
  "proc_start_mismatch",
  "missing_pid",
  "remote_script_failed",
  "remote_exec_timeout",
  "remote_lsof_failed",
  "transcript_missing",
] as const;

export const CONVERSATION_UNKNOWN_REASONS = [
  ...SESSION_LOCATE_MISS_REASONS,
  "registration_not_found",
  "session_lock_not_found",
  "agent_exited",
  "local_probe_failed",
] as const;

export const CONTEXT_USAGE_UNKNOWN_REASONS = [
  ...CONVERSATION_UNKNOWN_REASONS,
  "context_limit_unknown",
  "usage_record_not_found",
] as const;

export const UNKNOWN_REASONS = [
  ...AGENT_QUOTA_UNAVAILABLE_REASONS,
  ...CONTEXT_USAGE_UNKNOWN_REASONS,
] as const;
export type UnknownReason = (typeof UNKNOWN_REASONS)[number];
