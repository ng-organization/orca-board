import { execSafe, type GcRulesDeps } from "./work-group-gc-exec.ts";
import { runInRepoQueue } from "./work-group-repo-queue.ts";
import {
  checkPathExists, checkTreeCommits, describeTreeRefusal, findStrayCommits, refuseByMoved, refuseByStatus, type TreeCheckInput, type TreeRefusal, type TreeRefusalKind,
} from "./work-group-tree-checks.ts";
import { formatExecFailure, hasUnsafeText } from "./work-group-worktree-helpers.ts";

/** 目录哪一样没过。`dirty` 是有没提交的改动，其余跟收目录时的三样核对一样。 */
export interface TreeProblem {
  readonly kind: TreeRefusalKind | "dirty";
  readonly text: string;
  /** 登记的分支已证明合入。 */
  readonly mergeProven: boolean;
}

const DIRTY = "dirty_worktree";

/**
 * 关人之前先核他的目录：三样核对，加没提交的改动；都过了返回 null。
 * 收目录那一步看到里面有活终端就不往下核，原因说不出来，所以这里不看终端。只问不改。
 */
export async function checkTreeBeforeClosing(deps: GcRulesDeps, input: TreeCheckInput): Promise<TreeProblem | null> {
  const { machine, repoPath, worktreePath, branch } = input;
  const unknown = (reason: string, detail: string | undefined, mergeProven: boolean, state: TreeRefusal["state"]): TreeProblem => ({
    kind: "unknown", mergeProven, text: describeTreeRefusal({ kind: "unknown", reason, state, ...(detail !== undefined ? { detail } : {}) }, branch),
  });
  if ([machine, repoPath, worktreePath, branch].some(hasUnsafeText) || branch.startsWith("-")) return unknown("invalid_input", undefined, false, null);
  return runInRepoQueue(input, async () => {
    const found = await checkPathExists(deps, machine, worktreePath);
    if (!found.ok) return unknown("exists_check_failed", found.detail, false, null);
    const verdict = await checkTreeCommits(deps, input, found.exists);
    if (!verdict.ok) return { kind: verdict.kind, text: describeTreeRefusal(verdict, branch), mergeProven: verdict.mergeProven };
    if (!found.exists) return null;
    const late = await refuseByStatus(deps, machine, worktreePath) ?? await refuseByMoved(deps, machine, worktreePath, verdict.state);
    if (late === null) return null;
    if (late.reason === DIRTY) return { kind: "dirty", text: `it has uncommitted changes (registered branch ${branch})`, mergeProven: true };
    return unknown(late.reason, late.detail, true, verdict.state);
  }, deps.client);
}

const NOT_A_REPOSITORY = /not a git repository/u;

/**
 * 他待在这张单登记目录以外的地方时核那里：是 git 目录就要没有没提交的改动、没有没推的提交。
 * 不是 git 目录、或目录已经没了，返回 null；查不出来算没过。
 */
export async function checkDirBeforeClosing(deps: GcRulesDeps, machine: string, dir: string): Promise<string | null> {
  const unknown = (detail: string): string => `could not verify that ${dir} holds nothing unsaved: ${detail}`;
  const found = await checkPathExists(deps, machine, dir);
  if (!found.ok) return unknown(found.detail);
  if (!found.exists) return null;
  const probe = await execSafe(deps, machine, ["env", "LC_ALL=C", "git", "-C", dir, "rev-parse", "--show-toplevel"]);
  if (!probe.ok) return unknown(probe.detail);
  if (probe.res.timed_out || probe.res.code !== 0) {
    return NOT_A_REPOSITORY.test(probe.res.stderr.toString("utf8")) ? null : unknown(formatExecFailure("git rev-parse", machine, probe.res));
  }
  const status = await refuseByStatus(deps, machine, dir);
  if (status !== null) return status.reason === DIRTY ? `${dir} has uncommitted changes` : unknown(status.detail ?? status.reason);
  const stray = await findStrayCommits(deps, { machine, dir, from: ["HEAD"], savedIn: ["--remotes"] });
  if (!stray.ok) return unknown(stray.detail);
  return stray.tips.length > 0 ? `${dir} has commits that were never pushed` : null;
}
