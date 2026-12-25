import { posix } from "node:path";
import {
  LOCAL_MACHINE_CODE,
  normalizeGitRemoteUrl,
} from "@orca-board/contract";
import { exitDetail, failureCode } from "../adapters/failure-code.ts";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type {
  HerdrClientPort,
  HerdrExecResult,
  HerdrRunParams,
  RemoteExecParams,
} from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { knownWaitReason } from "./work-group-device-check-shims.ts";

export const SHORT_GIT_TIMEOUT_SECONDS = 60;
export const FETCH_TIMEOUT_SECONDS = 300;
export const CLONE_EXEC_TIMEOUT_SECONDS = 600;
const TERMINAL_CLONE_WAIT_SLICE_SECONDS = 300;
const MAX_TERMINAL_CLONE_WAIT_ROUNDS = 6;

export interface WorktreeDeps {
  readonly client: Pick<HerdrClientPort, "execOnMachine" | "waitTerminal">;
  readonly dispatch: Pick<
    HerdrDispatchPort,
    "runTerminal" | "removeTerminal" | "killTerminal"
  >;
  readonly logger?: ServerLogger;
}

type WorktreeBaseSpec =
  | { readonly kind: "new_branch"; readonly baseRef: string }
  | { readonly kind: "remote_branch" };

export interface ProvisionWorkGroupWorktreeInput {
  readonly machine: string;
  readonly repoPath: string;
  readonly originUrl: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly base: WorktreeBaseSpec;
}

export type ProvisionWorkGroupWorktreeResult =
  | { readonly ok: true; readonly worktreePath: string; readonly branch: string }
  | { readonly ok: false; readonly reason: string; readonly message: string };

export interface CleanupWorkGroupWorktreeInput {
  readonly machine: string;
  readonly repoPath: string;
  readonly worktreePath: string;
  readonly force?: boolean;
}

export interface CleanupWorkGroupWorktreeResult {
  readonly status: "removed" | "dirty_preserved" | "already_absent";
  readonly worktreePath: string;
}

export type FailureResult = {
  readonly ok: false;
  readonly reason: string;
  readonly message: string;
};

export function fail(reason: string, message: string): FailureResult {
  return { ok: false, reason, message };
}

/** A path as it may be shown: the home directory, which names the login user, becomes `~`. */
export function shownPath(path: string): string {
  return path.replace(/^\/(?:(?:var\/)?home\/[^/]+|Users\/[^/]+|root)(?=\/|$)/u, "~");
}

export function hasUnsafeText(value: string): boolean {
  return value.length === 0 || value.includes("\0");
}

export function buildExecParams(
  machine: string,
  argv: readonly string[],
  timeoutSeconds: number,
): RemoteExecParams {
  const isLocal = machine === LOCAL_MACHINE_CODE;
  return {
    machineName: machine,
    ...(isLocal ? { onLocalCore: true } : {}),
    argv,
    timeoutSeconds,
  };
}

/** Says which step failed and how it ended; what the command printed is never repeated. */
export function formatExecFailure(
  action: string,
  machine: string,
  res: HerdrExecResult,
): string {
  return res.timed_out
    ? `${action} timed out on machine "${machine}"`
    : `${action} failed on machine "${machine}": ${exitDetail(res)}`;
}

export async function runExec(
  deps: Pick<WorktreeDeps, "client">,
  machine: string,
  argv: readonly string[],
  timeoutSeconds: number,
): Promise<{ readonly ok: true; readonly res: HerdrExecResult } | FailureResult> {
  try {
    const res = await deps.client.execOnMachine(
      buildExecParams(machine, argv, timeoutSeconds),
    );
    return { ok: true, res };
  } catch (err: unknown) {
    return fail(
      "exec_failed",
      `Failed to execute "${argv[0] ?? ""}" on machine "${machine}": ${failureCode(err)}`,
    );
  }
}

export function validateProvisionInput(
  input: ProvisionWorkGroupWorktreeInput,
): { readonly ok: true; readonly normalizedOrigin: string } | FailureResult {
  if (hasUnsafeText(input.machine) || input.machine.trim() !== input.machine) {
    return fail(
      "invalid_machine",
      "Target machine identifier must be non-empty without surrounding whitespace",
    );
  }
  if (hasUnsafeText(input.repoPath) || hasUnsafeText(input.worktreePath)) {
    return fail(
      "invalid_path",
      "Repository path and worktree path must be non-empty without NUL bytes",
    );
  }
  if (hasUnsafeText(input.branch) || input.branch.startsWith("-")) {
    return fail("invalid_branch", `Invalid branch name "${input.branch}"`);
  }
  if (
    input.base.kind === "new_branch" &&
    (hasUnsafeText(input.base.baseRef) || input.base.baseRef.startsWith("-"))
  ) {
    return fail("invalid_base_ref", `Invalid base ref "${input.base.baseRef}"`);
  }
  const normalizedOrigin = normalizeGitRemoteUrl(input.originUrl);
  if (
    normalizedOrigin === null ||
    hasUnsafeText(input.originUrl) ||
    input.originUrl.startsWith("-")
  ) {
    return fail("invalid_origin_url", "The repository address registered for the project is not a valid git remote address");
  }
  return { ok: true, normalizedOrigin };
}

type WaitOutcome =
  | { readonly ok: true; readonly ended: true }
  | { readonly ok: false; readonly ended: boolean; readonly failure: FailureResult };

async function waitForCloneTerminal(
  deps: WorktreeDeps,
  machine: string,
  address: string,
): Promise<WaitOutcome> {
  if (deps.client.waitTerminal === undefined) {
    return {
      ok: false,
      ended: false,
      failure: fail(
        "clone_timeout_no_fallback",
        `waitTerminal capability is missing on machine "${machine}"`,
      ),
    };
  }
  try {
    for (let round = 1; round <= MAX_TERMINAL_CLONE_WAIT_ROUNDS; round += 1) {
      const waited = await deps.client.waitTerminal({
        terminal: address,
        timeout: TERMINAL_CLONE_WAIT_SLICE_SECONDS,
      });
      if (!waited.ended) continue;
      return waited.exit_code === 0
        ? { ok: true, ended: true }
        : {
            ok: false,
            ended: true,
            failure: fail(
              "clone_failed",
              `Temporary git clone terminal "${address}" on machine "${machine}" failed (ended=true, exit_code=${String(waited.exit_code ?? "null")}, reason=${knownWaitReason(waited.reason, "unknown")})`,
            ),
          };
    }
    return {
      ok: false,
      ended: false,
      failure: fail(
        "clone_terminal_wait_timeout",
        `Temporary git clone terminal "${address}" on machine "${machine}" did not finish after ${String(MAX_TERMINAL_CLONE_WAIT_ROUNDS)} wait rounds`,
      ),
    };
  } catch (err: unknown) {
    return {
      ok: false,
      ended: false,
      failure: fail(
        "clone_terminal_wait_failed",
        `Waiting for temporary clone terminal "${address}" on machine "${machine}" failed: ${failureCode(err)}`,
      ),
    };
  }
}

async function cleanupTempTerminal(
  dispatch: WorktreeDeps["dispatch"],
  address: string,
  ended: boolean,
): Promise<readonly string[]> {
  const errors: string[] = [];
  if (!ended && dispatch.killTerminal !== undefined) {
    try {
      await dispatch.killTerminal({ terminal: address });
    } catch (err: unknown) {
      errors.push(`killTerminal: ${failureCode(err)}`);
    }
  }
  if (dispatch.removeTerminal === undefined) {
    errors.push("removeTerminal capability is not available");
    return errors;
  }
  try {
    await dispatch.removeTerminal({ terminal: address });
  } catch (err: unknown) {
    errors.push(`removeTerminal: ${failureCode(err)}`);
  }
  return errors;
}

/** 远端判断是不是 macOS 的唯一标准：uname -s 输出为 Darwin。 */
export const MAC_OS_NAME = "Darwin";
export const isLocalMac = (): boolean => process.platform === "darwin";

async function isMacMachine(
  deps: Pick<WorktreeDeps, "client" | "logger">,
  machine: string,
): Promise<boolean> {
  if (machine === LOCAL_MACHINE_CODE) return isLocalMac();
  const uname = await runExec(deps, machine, ["uname", "-s"], SHORT_GIT_TIMEOUT_SECONDS);
  if (!uname.ok || uname.res.timed_out || uname.res.code !== 0) {
    const reason = uname.ok ? formatExecFailure("uname -s", machine, uname.res) : uname.message;
    deps.logger?.warn("work_group_os_detect_failed", { machine, reason });
    return false;
  }
  return uname.res.stdout.toString("utf8").trim() === MAC_OS_NAME;
}

export async function excludeWorktreeParentOnMac(
  deps: WorktreeDeps,
  machine: string,
  worktreePath: string,
): Promise<boolean> {
  const parentDir = posix.dirname(worktreePath);
  if (parentDir.length === 0 || parentDir === "." || parentDir === "/") return false;
  if (!(await isMacMachine(deps, machine))) return false;
  const tmRes = await runExec(deps, machine, ["tmutil", "addexclusion", parentDir], SHORT_GIT_TIMEOUT_SECONDS);
  if (tmRes.ok && !tmRes.res.timed_out && tmRes.res.code === 0) return true;
  const detail = tmRes.ok ? formatExecFailure("tmutil addexclusion", machine, tmRes.res) : tmRes.message;
  deps.logger?.warn("work_group_time_machine_exclusion_failed", { machine, parentDir: shownPath(parentDir), error: detail });
  return true;
}

export async function cloneViaTempTerminal(
  deps: WorktreeDeps,
  machine: string,
  argv: readonly string[],
): Promise<{ readonly ok: true } | FailureResult> {
  if (
    deps.client.waitTerminal === undefined ||
    deps.dispatch.removeTerminal === undefined
  ) {
    return fail(
      "clone_timeout_no_fallback",
      `git clone timed out on machine "${machine}" and waitTerminal/removeTerminal capability is missing`,
    );
  }
  let address: string;
  try {
    const runParams: HerdrRunParams = {
      argv,
      ...(machine === LOCAL_MACHINE_CODE ? {} : { on: machine }),
      noNotify: true,
      keep: true,
    };
    address = (await deps.dispatch.runTerminal(runParams)).address;
  } catch (err: unknown) {
    return fail(
      "clone_terminal_start_failed",
      `Failed to start temporary clone terminal on machine "${machine}": ${failureCode(err)}`,
    );
  }
  const waitOutcome = await waitForCloneTerminal(deps, machine, address);
  const cleanupErrors = await cleanupTempTerminal(
    deps.dispatch,
    address,
    waitOutcome.ended,
  );
  if (!waitOutcome.ok) {
    if (cleanupErrors.length === 0) return waitOutcome.failure;
    return fail(
      waitOutcome.failure.reason,
      `${waitOutcome.failure.message}; cleanup also failed: ${cleanupErrors.join("; ")}`,
    );
  }
  if (cleanupErrors.length > 0) {
    return fail(
      "clone_terminal_cleanup_failed",
      `git clone succeeded on machine "${machine}", but cleaning up temporary terminal "${address}" failed: ${cleanupErrors.join("; ")}`,
    );
  }
  return { ok: true };
}
