export type BackgroundFailureOp =
  | "alert_opened_report"
  | "sw_version_observe"
  | "alert_click_pickup"
  | "alert_click_clear"
  | "credential_hydrate"
  | "draft_flag_sync"
  | "version_check"
  | "shell_cache_clear"
  | "sw_target_warm"
  | "sw_message_post";

export type BackgroundFailureKind =
  | "error"
  | "cache_error"
  | "network_error"
  | "post_message_error"
  | "storage_error"
  | "unknown_error";

function classifyBackgroundError(err: unknown): BackgroundFailureKind {
  if (err instanceof Error) {
    if (err.name === "TypeError") return "network_error";
    if (err.name === "SecurityError" || err.name === "QuotaExceededError") return "storage_error";
    return "error";
  }
  return "unknown_error";
}

export function reportBackgroundFailure(
  op: BackgroundFailureOp,
  err: unknown,
  kind?: BackgroundFailureKind,
): void {
  const category = kind ?? classifyBackgroundError(err);
  console.warn("orca:background_failure", { op, kind: category });
}
