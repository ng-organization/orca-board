/**
 * Fixed reason words for data the board could not find out ("unknown", as
 * opposed to "really none"). Each kind of data only accepts its own small set;
 * the full table is assembled from those sets and is never used as a field
 * type, so a reason that belongs to other data fails to parse (ADR 0029).
 */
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

/** Reasons a session locator itself reports. */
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

/** Reasons a conversation (or the model name read from it) is unknown. */
export const CONVERSATION_UNKNOWN_REASONS = [
  ...SESSION_LOCATE_MISS_REASONS,
  "registration_not_found",
  "session_lock_not_found",
  "agent_exited",
  "local_probe_failed",
] as const;

/** Reasons the context usage of an agent that does report it is unknown. */
export const CONTEXT_USAGE_UNKNOWN_REASONS = [
  ...CONVERSATION_UNKNOWN_REASONS,
  "context_limit_unknown",
  "usage_record_not_found",
] as const;

/** Every reason word, assembled from the per-data sets above. */
export const UNKNOWN_REASONS = [
  ...QUOTA_UNAVAILABLE_REASONS,
  ...CONTEXT_USAGE_UNKNOWN_REASONS,
] as const;
export type UnknownReason = (typeof UNKNOWN_REASONS)[number];
