import { ORIGIN_REMOTE_NAME } from "@orca-board/contract";
import { execSafe, runCheckedGit, type GcRulesDeps } from "./work-group-gc-exec.ts";
import { runInRepoQueue } from "./work-group-repo-queue.ts";
import { checkTreeCommits, describeTreeRefusal, type TreeCheckInput, type TreeRefusalKind } from "./work-group-tree-checks.ts";
import { formatExecFailure, hasUnsafeText } from "./work-group-worktree-helpers.ts";

const TRUNK_BRANCH = "main";
const TRUNK_REF = `refs/remotes/${ORIGIN_REMOTE_NAME}/${TRUNK_BRANCH}`;

export type BranchOutcome =
  | { readonly status: "removed" | "already_absent" }
  | { readonly status: "kept"; readonly kind: TreeRefusalKind; readonly detail: string };

type BranchInput = Pick<TreeCheckInput, "machine" | "repoPath" | "worktreePath" | "branch">;

const keep = (kind: TreeRefusalKind, detail: string): BranchOutcome => ({ status: "kept", kind, detail });

/** 主干已经包含这条分支的头：没干过活的空分支就是这样。查不出来也算没包含。 */
export async function isBranchInTrunk(deps: GcRulesDeps, { machine, repoPath, branch }: Pick<BranchInput, "machine" | "repoPath" | "branch">): Promise<boolean> {
  const exec = await execSafe(deps, machine, ["git", "-C", repoPath, "merge-base", "--is-ancestor", `refs/heads/${branch}`, TRUNK_REF]);
  return exec.ok && !exec.res.timed_out && exec.res.code === 0;
}

async function dropBranchNow(deps: GcRulesDeps, input: BranchInput): Promise<BranchOutcome> {
  const { machine, repoPath, branch } = input;
  const found = await execSafe(deps, machine, ["git", "-C", repoPath, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (!found.ok) return keep("unknown", found.detail);
  if (found.res.code === 1 && !found.res.timed_out) return { status: "already_absent" };
  if (found.res.timed_out || found.res.code !== 0) return keep("unknown", formatExecFailure("git show-ref", machine, found.res));
  const verdict = await checkTreeCommits(deps, { ...input, allowCherryWithoutPr: true }, false);
  if (!verdict.ok && !(verdict.kind === "unmerged" && await isBranchInTrunk(deps, input))) return keep(verdict.kind, describeTreeRefusal(verdict, branch));
  const err = await runCheckedGit(deps, machine, "git branch -D", ["git", "-C", repoPath, "branch", "-D", "--", branch]);
  return err === null ? { status: "removed" } : keep("unknown", err);
}

/**
 * 解散时收这个组登记的一条本地分支：内容已合入、没有没推的提交才删，不认 `force`。
 * 目录要先收掉：还检出着的分支 git 自己会拒绝删。没删的一律说明原因，不抛错。
 */
export function dropGroupBranch(deps: GcRulesDeps, input: BranchInput): Promise<BranchOutcome> {
  if ([input.machine, input.repoPath, input.branch].some(hasUnsafeText) || input.branch.startsWith("-")) return Promise.resolve(keep("unknown", "invalid_input"));
  if (input.branch === TRUNK_BRANCH) return Promise.resolve(keep("unknown", "the trunk branch is never deleted"));
  return runInRepoQueue(input, () => dropBranchNow(deps, input), deps.client);
}
