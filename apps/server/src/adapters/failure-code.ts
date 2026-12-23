import { HerdrRpcError } from "./herdr-rpc-protocol.ts";
import type { HerdrExecResult } from "./herdr-types.ts";

/** Every code a failed call may be reported as: the error kinds of herdr-core, then those of Node. */
const KNOWN_FAILURE_CODES: ReadonlySet<string> = new Set([
  "blocked", "config", "conflict", "finished", "holder_lost", "internal", "invalid_params", "invalid_request", "invalid_template", "io", "live",
  "machine_offline", "machine_timeout", "machine_unknown", "name_taken", "needs_login", "needs_target", "needs_update", "not_found", "not_started",
  "not_text", "refused", "spawn_failed", "status_mismatch", "timeout", "unavailable", "unknown_method", "unreachable",
  "EACCES", "ECONNREFUSED", "ECONNRESET", "EEXIST", "EHOSTUNREACH", "EIO", "EMFILE", "ENETUNREACH", "ENOENT", "ENOSPC", "ENOTDIR", "EPERM", "EPIPE", "EROFS", "ERR_SQLITE_ERROR", "ETIMEDOUT",
]);

/** Why a call failed, as a known code: the error's own text may carry accounts, e-mails and paths. */
export function failureCode(err: unknown): string {
  const kind = err instanceof HerdrRpcError && typeof err.data === "object" && err.data !== null && "kind" in err.data ? err.data.kind : undefined;
  const systemCode = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
  const code = [kind, systemCode].find((candidate) => typeof candidate === "string" && KNOWN_FAILURE_CODES.has(candidate));
  return typeof code === "string" ? code : "call_failed";
}

/** How a command ended, without anything it printed. */
export function exitDetail(result: Pick<HerdrExecResult, "code">): string {
  return `exit code ${String(result.code ?? "null")}`;
}
