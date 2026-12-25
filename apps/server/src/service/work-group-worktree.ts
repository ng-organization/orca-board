import { posix } from "node:path";
import {
  ORIGIN_REMOTE_NAME,
  normalizeGitRemoteUrl,
} from "@orca-board/contract";
import {
  CLONE_EXEC_TIMEOUT_SECONDS,
  FETCH_TIMEOUT_SECONDS,
  SHORT_GIT_TIMEOUT_SECONDS,
  buildExecParams,
  cloneViaTempTerminal,
  excludeWorktreeParentOnMac,
  fail,
  formatExecFailure,
  hasUnsafeText,
  runExec,
  shownPath,
  validateProvisionInput,
  type CleanupWorkGroupWorktreeInput,
  type CleanupWorkGroupWorktreeResult,
  type FailureResult,
  type ProvisionWorkGroupWorktreeInput,
  type ProvisionWorkGroupWorktreeResult,
  type WorktreeDeps,
} from "./work-group-worktree-helpers.ts";

import { DescribedError } from "../adapters/failure-code.ts";
import type { HerdrExecResult } from "../adapters/herdr-types.ts";
import { runInRepoQueue } from "./work-group-repo-queue.ts";
import { writeSpotlightMarkerKnownMac } from "./work-group-spotlight.ts";

export type {
  CleanupWorkGroupWorktreeInput,
  CleanupWorkGroupWorktreeResult,
  ProvisionWorkGroupWorktreeInput,
  ProvisionWorkGroupWorktreeResult,
  WorktreeDeps,
};

async function verifyAndFetchExistingRepo(
  deps: WorktreeDeps,
  input: ProvisionWorkGroupWorktreeInput,
  originRes: HerdrExecResult,
  normalizedOrigin: string,
): Promise<{ readonly ok: true } | FailureResult> {
  const existingRaw = originRes.stdout.toString("utf8").trim();
  if (normalizeGitRemoteUrl(existingRaw) !== normalizedOrigin) {
    return fail(
      "origin_mismatch",
      `The "${ORIGIN_REMOTE_NAME}" address of the repository at "${shownPath(input.repoPath)}" on machine "${input.machine}" differs from the one registered for the project`,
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
    return fail(
      "fetch_failed",
      formatExecFailure("git fetch origin", input.machine, fetchExec.res),
    );
  }
  return { ok: true };
}

async function ensureMissingRepoCloned(
  deps: WorktreeDeps,
  input: ProvisionWorkGroupWorktreeInput,
  originRes: HerdrExecResult,
): Promise<{ readonly ok: true } | FailureResult> {
  const existsExec = await runExec(
    deps,
    input.machine,
    ["test", "-e", input.repoPath],
    SHORT_GIT_TIMEOUT_SECONDS,
  );
  if (!existsExec.ok) return existsExec;
  if (existsExec.res.timed_out) {
    return fail(
      "repo_check_failed",
      formatExecFailure("test -e", input.machine, existsExec.res),
    );
  }
  if (existsExec.res.code === 0) {
    const detail = formatExecFailure("git remote get-url", input.machine, originRes);
    return fail(
      "existing_repo_invalid",
      `Path "${shownPath(input.repoPath)}" already exists on machine "${input.machine}" but remote "${ORIGIN_REMOTE_NAME}" could not be read (${detail})`,
    );
  }
  if (existsExec.res.code !== 1) {
    return fail(
      "repo_check_failed",
      formatExecFailure("test -e", input.machine, existsExec.res),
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
    return fail(
      "origin_check_failed",
      formatExecFailure("git remote get-url", input.machine, originExec.res),
    );
  }
  return originExec.res.code === 0
    ? verifyAndFetchExistingRepo(deps, input, originExec.res, normalizedOrigin)
    : ensureMissingRepoCloned(deps, input, originExec.res);
}

async function fastForwardLocalBranch(
  deps: WorktreeDeps,
  input: ProvisionWorkGroupWorktreeInput,
  localRef: string,
  remoteRef: string,
): Promise<{ readonly ok: true } | FailureResult> {
  const ancestor = await runExec(
    deps,
    input.machine,
    ["git", "-C", input.repoPath, "merge-base", "--is-ancestor", localRef, remoteRef],
    SHORT_GIT_TIMEOUT_SECONDS,
  );
  if (!ancestor.ok) return ancestor;
  if (ancestor.res.timed_out) {
    return fail("branch_check_failed", formatExecFailure("git merge-base", input.machine, ancestor.res));
  }
  if (ancestor.res.code === 1) {
    return fail(
      "local_branch_has_unpushed_commits",
      `Local branch "${input.branch}" on machine "${input.machine}" has commits not present in "${ORIGIN_REMOTE_NAME}/${input.branch}"; refusing to overwrite`,
    );
  }
  if (ancestor.res.code !== 0) {
    return fail("branch_check_failed", formatExecFailure("git merge-base", input.machine, ancestor.res));
  }
  const ffExec = await runExec(
    deps,
    input.machine,
    ["git", "-C", input.repoPath, "fetch", ORIGIN_REMOTE_NAME, `${localRef}:${localRef}`],
    FETCH_TIMEOUT_SECONDS,
  );
  if (!ffExec.ok) return ffExec;
  if (ffExec.res.timed_out || ffExec.res.code !== 0) {
    return fail("fetch_failed", formatExecFailure("git fetch fast-forward", input.machine, ffExec.res));
  }
  return { ok: true };
}

async function resolveResumeBranchArgv(
  deps: WorktreeDeps,
  input: ProvisionWorkGroupWorktreeInput,
): Promise<{ readonly ok: true; readonly argv: readonly string[] } | FailureResult> {
  const localRef = `refs/heads/${input.branch}`;
  const remoteRef = `refs/remotes/${ORIGIN_REMOTE_NAME}/${input.branch}`;
  const showRef = await runExec(
    deps,
    input.machine,
    ["git", "-C", input.repoPath, "show-ref", "--verify", "--quiet", localRef],
    SHORT_GIT_TIMEOUT_SECONDS,
  );
  if (!showRef.ok) return showRef;
  if (showRef.res.timed_out || (showRef.res.code !== 0 && showRef.res.code !== 1)) {
    return fail("branch_check_failed", formatExecFailure("git show-ref", input.machine, showRef.res));
  }
  if (showRef.res.code === 1) {
    return {
      ok: true,
      argv: [
        "git", "-C", input.repoPath, "worktree", "add",
        "-b", input.branch, "--track", "--", input.worktreePath,
        `${ORIGIN_REMOTE_NAME}/${input.branch}`,
      ],
    };
  }
  const ff = await fastForwardLocalBranch(deps, input, localRef, remoteRef);
  if (!ff.ok) return ff;
  return {
    ok: true,
    argv: [
      "git", "-C", input.repoPath, "worktree", "add",
      "--", input.worktreePath, input.branch,
    ],
  };
}

export async function provisionWorkGroupWorktree(
  deps: WorktreeDeps,
  input: ProvisionWorkGroupWorktreeInput,
): Promise<ProvisionWorkGroupWorktreeResult> {
  const valid = validateProvisionInput(input);
  if (!valid.ok) return valid;

  const ready = await ensureRepoClone(deps, input, valid.normalizedOrigin);
  if (!ready.ok) return ready;

  const isMacParent = await excludeWorktreeParentOnMac(deps, input.machine, input.worktreePath);

  let addArgv: readonly string[];
  if (input.base.kind === "new_branch") {
    addArgv = [
      "git", "-C", input.repoPath, "worktree", "add",
      "-b", input.branch, "--no-track", "--", input.worktreePath, input.base.baseRef,
    ];
  } else {
    const resolved = await resolveResumeBranchArgv(deps, input);
    if (!resolved.ok) return resolved;
    addArgv = resolved.argv;
  }

  const addExec = await runExec(deps, input.machine, addArgv, SHORT_GIT_TIMEOUT_SECONDS);
  if (!addExec.ok) return addExec;
  if (addExec.res.timed_out || addExec.res.code !== 0) {
    return fail(
      "worktree_add_failed",
      formatExecFailure("git worktree add", input.machine, addExec.res),
    );
  }
  const parentDir = posix.dirname(input.worktreePath);
  if (isMacParent && parentDir.length > 0 && parentDir !== "." && parentDir !== "/") {
    await writeSpotlightMarkerKnownMac(deps, input.machine, parentDir);
  }
  return { ok: true, worktreePath: input.worktreePath, branch: input.branch };
}

export async function cleanupWorkGroupWorktree(
  deps: WorktreeDeps,
  input: CleanupWorkGroupWorktreeInput,
): Promise<CleanupWorkGroupWorktreeResult> {
  if (
    hasUnsafeText(input.machine) ||
    hasUnsafeText(input.repoPath) ||
    hasUnsafeText(input.worktreePath)
  ) {
    throw new Error(
      "machine, repoPath, and worktreePath must be non-empty without NUL bytes",
    );
  }
  return runInRepoQueue(input, () => cleanupWorktreeNow(deps, input), deps.client);
}

async function cleanupWorktreeNow(
  deps: WorktreeDeps,
  input: CleanupWorkGroupWorktreeInput,
): Promise<CleanupWorkGroupWorktreeResult> {
  const existsRes = await deps.client.execOnMachine(
    buildExecParams(
      input.machine,
      ["test", "-e", input.worktreePath],
      SHORT_GIT_TIMEOUT_SECONDS,
    ),
  );
  if (existsRes.timed_out) {
    throw new DescribedError(formatExecFailure("test -e", input.machine, existsRes));
  }
  if (existsRes.code === 1) {
    return { status: "already_absent", worktreePath: input.worktreePath };
  }
  if (existsRes.code !== 0) {
    throw new DescribedError(formatExecFailure("test -e", input.machine, existsRes));
  }
  if (input.force !== true) {
    const statusRes = await deps.client.execOnMachine(
      buildExecParams(
        input.machine,
        ["git", "-C", input.worktreePath, "status", "--porcelain"],
        SHORT_GIT_TIMEOUT_SECONDS,
      ),
    );
    if (statusRes.timed_out || statusRes.code !== 0) {
      throw new DescribedError(
        formatExecFailure("git status --porcelain", input.machine, statusRes),
      );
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
    throw new DescribedError(
      formatExecFailure("git worktree remove", input.machine, removeRes),
    );
  }
  return { status: "removed", worktreePath: input.worktreePath };
}
