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

/** An error whose message this server wrote from step names, codes and how to fix it: safe to answer and to log. */
export class DescribedError extends Error {}

/** What may be logged about a failure: our own wording, else only its code. */
export function failureReason(err: unknown): string {
  return err instanceof DescribedError ? err.message : failureCode(err);
}

/** Runs one step; anything it throws that is not our own wording is replaced by the step and its code. */
export async function atStep<T>(step: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (err: unknown) {
    throw describeFailure(step, err);
  }
}

export function describeFailure(step: string, err: unknown): DescribedError {
  return err instanceof DescribedError ? err : new DescribedError(`${step} failed: ${failureCode(err)}`, { cause: err });
}
