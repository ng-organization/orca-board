import {
  LOCAL_MACHINE_CODE,
  ORIGIN_REMOTE_NAME,
  normalizeGitRemoteUrl,
} from "@orca-board/contract";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type {
  HerdrClientPort,
  HerdrExecResult,
  HerdrRunParams,
  RemoteExecParams,
} from "../adapters/herdr-types.ts";

const SHORT_GIT_TIMEOUT_SECONDS = 60;
const FETCH_TIMEOUT_SECONDS = 300;
const CLONE_EXEC_TIMEOUT_SECONDS = 600;
const TERMINAL_CLONE_WAIT_TIMEOUT_SECONDS = 1800;

export interface WorktreeDeps {
  readonly client: Pick<HerdrClientPort, "execOnMachine" | "waitTerminal">;
  readonly dispatch: Pick<HerdrDispatchPort, "runTerminal" | "removeTerminal">;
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

type FailureResult = {
  readonly ok: false;
  readonly reason: string;
  readonly message: string;
};

function fail(reason: string, message: string): FailureResult {
  return { ok: false, reason, message };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hasUnsafeText(value: string): boolean {
  return value.length === 0 || value.includes("\0");
}

function buildExecParams(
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

function formatExecFailure(
  action: string,
  machine: string,
  res: HerdrExecResult,
): string {
  if (res.timed_out) {
    return `${action} timed out on machine "${machine}"`;
  }
  const stderr = res.stderr.toString("utf8").trim();
  const detail = stderr.length > 0 ? stderr : `exit code ${String(res.code ?? "null")}`;
  return `${action} failed on machine "${machine}": ${detail}`;
}

async function runExec(
  deps: WorktreeDeps,
  machine: string,
  argv: readonly string[],
  timeoutSeconds: number,
): Promise<{ readonly ok: true; readonly res: HerdrExecResult } | FailureResult> {
  try {
    const res = await deps.client.execOnMachine(buildExecParams(machine, argv, timeoutSeconds));
    return { ok: true, res };
  } catch (err: unknown) {
    return fail("exec_failed", `Failed to execute "${argv[0] ?? ""}" on machine "${machine}": ${errorMessage(err)}`);
  }
}

function validateProvisionInput(
  input: ProvisionWorkGroupWorktreeInput,
): { readonly ok: true; readonly normalizedOrigin: string } | FailureResult {
  if (hasUnsafeText(input.machine) || input.machine.trim() !== input.machine) {
    return fail("invalid_machine", "Target machine identifier must be non-empty without surrounding whitespace");
  }
  if (hasUnsafeText(input.repoPath) || hasUnsafeText(input.worktreePath)) {
    return fail("invalid_path", "Repository path and worktree path must be non-empty without NUL bytes");
  }
  if (hasUnsafeText(input.branch) || input.branch.startsWith("-")) {
    return fail("invalid_branch", `Invalid branch name "${input.branch}"`);
  }
  if (input.base.kind === "new_branch" && (hasUnsafeText(input.base.baseRef) || input.base.baseRef.startsWith("-"))) {
    return fail("invalid_base_ref", `Invalid base ref "${input.base.baseRef}"`);
  }
  const normalizedOrigin = normalizeGitRemoteUrl(input.originUrl);
  if (normalizedOrigin === null || hasUnsafeText(input.originUrl) || input.originUrl.startsWith("-")) {
    return fail("invalid_origin_url", `Invalid origin URL "${input.originUrl}"`);
  }
  return { ok: true, normalizedOrigin };
}

async function removeTempTerminal(dispatch: WorktreeDeps["dispatch"], address: string): Promise<string | null> {
  if (dispatch.removeTerminal === undefined) return "removeTerminal capability is not available";
  try {
    await dispatch.removeTerminal({ terminal: address });
    return null;
  } catch (err: unknown) {
    return errorMessage(err);
  }
}

async function cloneViaTempTerminal(
  deps: WorktreeDeps,
  machine: string,
  argv: readonly string[],
): Promise<{ readonly ok: true } | FailureResult> {
  const waitTerminal = deps.client.waitTerminal;
  if (waitTerminal === undefined || deps.dispatch.removeTerminal === undefined) {
    return fail("clone_timeout_no_fallback", `git clone timed out on machine "${machine}" and waitTerminal/removeTerminal capability is missing`);
  }
  let address: string;
  try {
    const runParams: HerdrRunParams = { argv, ...(machine === LOCAL_MACHINE_CODE ? {} : { on: machine }), noNotify: true, keep: true };
    address = (await deps.dispatch.runTerminal(runParams)).address;
  } catch (err: unknown) {
    return fail("clone_terminal_start_failed", `Failed to start temporary clone terminal on machine "${machine}": ${errorMessage(err)}`);
  }
  let cloneResult: { readonly ok: true } | FailureResult;
  try {
    const waited = await waitTerminal({ terminal: address, timeout: TERMINAL_CLONE_WAIT_TIMEOUT_SECONDS });
    cloneResult = waited.ended && waited.exit_code === 0
      ? { ok: true }
      : fail("clone_failed", `Temporary git clone terminal "${address}" on machine "${machine}" failed (ended=${String(waited.ended)}, exit_code=${String(waited.exit_code ?? "null")}, reason=${waited.reason})`);
  } catch (err: unknown) {
    cloneResult = fail("clone_terminal_wait_failed", `Waiting for temporary clone terminal "${address}" on machine "${machine}" failed: ${errorMessage(err)}`);
  }
  const cleanupError = await removeTempTerminal(deps.dispatch, address);
  if (!cloneResult.ok) return cloneResult;
  if (cleanupError !== null) {
    return fail("clone_terminal_cleanup_failed", `git clone succeeded on machine "${machine}", but removing temporary terminal "${address}" failed: ${cleanupError}`);
  }
  return { ok: true };
}

async function ensureRepoClone(
  deps: WorktreeDeps,
  input: ProvisionWorkGroupWorktreeInput,
  normalizedOrigin: string,
): Promise<{ readonly ok: true } | FailureResult> {
  const originExec = await runExec(
    deps,
    input.machine,
    ["git", "-C", input.repoPath, "remote", "get-url", ORIGIN_REMOTE_NAME],
    SHORT_GIT_TIMEOUT_SECONDS,
  );
  if (!originExec.ok) return originExec;
  if (originExec.res.timed_out) {
    return fail("origin_check_failed", formatExecFailure("git remote get-url", input.machine, originExec.res));
  }
  if (originExec.res.code === 0) {
    const existingRaw = originExec.res.stdout.toString("utf8").trim();
    const existingNormalized = normalizeGitRemoteUrl(existingRaw);
    if (existingNormalized !== normalizedOrigin) {
      return fail(
        "origin_mismatch",
        `Repository at "${input.repoPath}" on machine "${input.machine}" points to "${existingRaw}", expected "${input.originUrl}"`,
      );
    }
    const fetchExec = await runExec(
      deps,
      input.machine,
      ["git", "-C", input.repoPath, "fetch", ORIGIN_REMOTE_NAME],
      FETCH_TIMEOUT_SECONDS,
    );
    if (!fetchExec.ok) return fetchExec;
    if (fetchExec.res.timed_out || fetchExec.res.code !== 0) {
      return fail("fetch_failed", formatExecFailure("git fetch origin", input.machine, fetchExec.res));
    }
    return { ok: true };
  }
  const existsExec = await runExec(deps, input.machine, ["test", "-e", input.repoPath], SHORT_GIT_TIMEOUT_SECONDS);
  if (!existsExec.ok) return existsExec;
  if (existsExec.res.timed_out) {
    return fail("repo_check_failed", formatExecFailure("test -e", input.machine, existsExec.res));
  }
  if (existsExec.res.code === 0) {
    return fail(
      "existing_repo_invalid",
      `Path "${input.repoPath}" already exists on machine "${input.machine}" but remote "${ORIGIN_REMOTE_NAME}" could not be read`,
    );
  }
  const cloneArgv = ["git", "clone", "--", input.originUrl, input.repoPath];
  const cloneExec = await runExec(deps, input.machine, cloneArgv, CLONE_EXEC_TIMEOUT_SECONDS);
  if (!cloneExec.ok) return cloneExec;
  if (cloneExec.res.timed_out) {
    return cloneViaTempTerminal(deps, input.machine, cloneArgv);
  }
  if (cloneExec.res.code !== 0) {
    return fail("clone_failed", formatExecFailure("git clone", input.machine, cloneExec.res));
  }
  return { ok: true };
}

export async function provisionWorkGroupWorktree(
  deps: WorktreeDeps,
  input: ProvisionWorkGroupWorktreeInput,
): Promise<ProvisionWorkGroupWorktreeResult> {
  const valid = validateProvisionInput(input);
  if (!valid.ok) return valid;

  const ready = await ensureRepoClone(deps, input, valid.normalizedOrigin);
  if (!ready.ok) return ready;

  const addArgv =
    input.base.kind === "new_branch"
      ? ["git", "-C", input.repoPath, "worktree", "add", "-b", input.branch, "--", input.worktreePath, input.base.baseRef]
      : ["git", "-C", input.repoPath, "worktree", "add", "-B", input.branch, "--", input.worktreePath, `${ORIGIN_REMOTE_NAME}/${input.branch}`];

  const addExec = await runExec(deps, input.machine, addArgv, SHORT_GIT_TIMEOUT_SECONDS);
  if (!addExec.ok) return addExec;
  if (addExec.res.timed_out || addExec.res.code !== 0) {
    return fail("worktree_add_failed", formatExecFailure("git worktree add", input.machine, addExec.res));
  }
  return { ok: true, worktreePath: input.worktreePath, branch: input.branch };
}

export async function cleanupWorkGroupWorktree(
  deps: WorktreeDeps,
  input: CleanupWorkGroupWorktreeInput,
): Promise<CleanupWorkGroupWorktreeResult> {
  if (hasUnsafeText(input.machine) || hasUnsafeText(input.repoPath) || hasUnsafeText(input.worktreePath)) {
    throw new Error("machine, repoPath, and worktreePath must be non-empty without NUL bytes");
  }
  const existsRes = await deps.client.execOnMachine(
    buildExecParams(input.machine, ["test", "-e", input.worktreePath], SHORT_GIT_TIMEOUT_SECONDS),
  );
  if (existsRes.timed_out) {
    throw new Error(formatExecFailure("test -e", input.machine, existsRes));
  }
  if (existsRes.code === 1) {
    return { status: "already_absent", worktreePath: input.worktreePath };
  }
  if (existsRes.code !== 0) {
    throw new Error(formatExecFailure("test -e", input.machine, existsRes));
  }
  if (input.force !== true) {
    const statusRes = await deps.client.execOnMachine(
      buildExecParams(input.machine, ["git", "-C", input.worktreePath, "status", "--porcelain"], SHORT_GIT_TIMEOUT_SECONDS),
    );
    if (statusRes.timed_out || statusRes.code !== 0) {
      throw new Error(formatExecFailure("git status --porcelain", input.machine, statusRes));
    }
    if (statusRes.stdout.toString("utf8").trim().length > 0) {
      return { status: "dirty_preserved", worktreePath: input.worktreePath };
    }
  }
  const removeArgv =
    input.force === true
      ? ["git", "-C", input.repoPath, "worktree", "remove", "--force", "--", input.worktreePath]
      : ["git", "-C", input.repoPath, "worktree", "remove", "--", input.worktreePath];
  const removeRes = await deps.client.execOnMachine(
    buildExecParams(input.machine, removeArgv, SHORT_GIT_TIMEOUT_SECONDS),
  );
  if (removeRes.timed_out || removeRes.code !== 0) {
    throw new Error(formatExecFailure("git worktree remove", input.machine, removeRes));
  }
  return { status: "removed", worktreePath: input.worktreePath };
}
