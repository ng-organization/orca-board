import {
  WORK_GROUP_CLEANUP_DETAIL_MAX,
  type WorkGroupDisbandScratchDirItem, type WorkGroupDisbandWorktreeItem, type WorkGroupRosterDoc, type WorkGroupScratchDirRecord,
  type WorkGroupWorktreeCleanupStatus,
} from "@orca-board/contract";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ServerLogger } from "../adapters/logger.ts";
import { execRmRf, execStopIsolatedSession, isSafeCleanupDirPath, resolveOnlineMachine } from "./work-group-cleanup-exec.ts";
import { isBranchInTrunk } from "./work-group-disband-branches.ts";
import { runCheckedGit, type GcRulesDeps } from "./work-group-gc-exec.ts";
import {
  REGISTERED_PATH_INSIDE, checkScratchBlocked, dropScratchWorktrees, refuseByRegisteredInside, type DropScratchWorktreesResult,
} from "./work-group-gc-rules.ts";
import { runInRepoQueue } from "./work-group-repo-queue.ts";
import { checkScratchCommits, describeScratchRefusal } from "./work-group-scratch-commits.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";
import {
  checkPathExists, checkTreeCommits, describeTreeRefusal, refuseByMoved, refuseByStatus, type TreeRefusalKind, type TreeVerdict,
} from "./work-group-tree-checks.ts";
import { hasUnsafeText } from "./work-group-worktree-helpers.ts";

export interface DisbandCleanupDeps {
  readonly herdrClient: Pick<HerdrClientPort, "execOnMachine">;
  readonly logger: ServerLogger;
}

export interface DisbandWorktreeInput {
  readonly groupId: string; readonly machine: string; readonly repoPath: string; readonly worktreePath: string;
  /** 登记的分支。 */
  readonly branch: string;
  /** 三样没过、有没提交的改动也照删。 */
  readonly force: boolean;
  /** 目录里有没有活着的终端，没查成也回 true；收没干过活的空分支目录、或按内容（`git_cherry`）判成已合入的目录时问。 */
  readonly occupied?: () => Promise<boolean>;
}
type WorktreeOutcome = Pick<WorkGroupDisbandWorktreeItem, "status" | "detail">;
type ScratchOutcome = Pick<WorkGroupDisbandScratchDirItem, "status" | "detail">;

const TREE_STATUS: Readonly<Record<TreeRefusalKind, WorkGroupWorktreeCleanupStatus>> = {
  branch_changed: "branch_changed_preserved", detached: "detached_preserved", unmerged: "unmerged_preserved",
  unpushed: "unpushed_preserved", unknown: "check_failed_preserved",
};
const SCRATCH_STATUS = { unpushed: "unpushed_preserved", unknown: "check_failed_preserved" } as const;

/** 没查成的也不删，两种情况都说到。 */
const OCCUPIED = "a terminal is still running inside, or it could not be checked";

const clip = (detail: string): string => detail.slice(0, WORK_GROUP_CLEANUP_DETAIL_MAX);

/** 强删之前把目录、分支、提交号记下来，以后找得回来。 */
function recordForcedLoss(deps: DisbandCleanupDeps, input: DisbandWorktreeInput, verdict: TreeVerdict): void {
  if (verdict.ok && verdict.state?.branch !== null) return;
  deps.logger.warn("work_group_disband_worktree_forced", {
    groupId: input.groupId, machine: input.machine, worktreePath: input.worktreePath, registeredBranch: input.branch,
    branch: verdict.state?.branch ?? null, head: verdict.state?.head ?? null, reason: verdict.ok ? "detached" : verdict.reason,
    ...(!verdict.ok && verdict.detail !== undefined ? { detail: verdict.detail } : {}),
  });
}

/** 没干过活的空分支：没有合入的 PR，但目录就在这条分支上、主干已经包含它的头，没有东西可丢。 */
async function isUntouchedBranch(git: GcRulesDeps, input: DisbandWorktreeInput, verdict: Extract<TreeVerdict, { readonly ok: false }>): Promise<boolean> {
  return verdict.kind === "unmerged" && verdict.state?.branch === input.branch && await isBranchInTrunk(git, input);
}

/** 返回不能删的说法；都过了返回 null。 */
async function refuseWorktree(git: GcRulesDeps, input: DisbandWorktreeInput): Promise<WorktreeOutcome | null> {
  const { machine, worktreePath, branch } = input;
  const dirty = await refuseByStatus(git, machine, worktreePath);
  if (dirty?.reason === "dirty_worktree") return { status: "dirty_preserved" };
  if (dirty !== null) throw new Error(dirty.detail ?? dirty.reason);
  const verdict = await checkTreeCommits(git, { ...input, allowCherryWithoutPr: true }, true);
  const kept = verdict.ok ? null : { status: TREE_STATUS[verdict.kind], detail: clip(describeTreeRefusal(verdict, branch)) };
  if (!verdict.ok && !(await isUntouchedBranch(git, input, verdict))) return kept;
  const moved = await refuseByMoved(git, machine, worktreePath, verdict.state);
  if (moved !== null) return { status: TREE_STATUS[moved.kind], detail: clip(describeTreeRefusal({ ...moved, state: verdict.state }, branch)) };
  const checkLive = !verdict.ok || verdict.evidence === "git_cherry";
  if (checkLive && await input.occupied?.() === true) {
    return kept !== null
      ? { ...kept, detail: clip(`${OCCUPIED}; ${kept.detail}`) }
      : { status: "check_failed_preserved", detail: clip(`${OCCUPIED} (registered branch ${branch})`) };
  }
  return null;
}

async function removeWorktreeNow(deps: DisbandCleanupDeps, input: DisbandWorktreeInput): Promise<WorktreeOutcome> {
  const git: GcRulesDeps = { client: deps.herdrClient };
  const { machine, repoPath, worktreePath, force } = input;
  const found = await checkPathExists(git, machine, worktreePath);
  if (!found.ok) throw new Error(found.detail);
  if (!found.exists) return { status: "already_absent" };
  if (force) recordForcedLoss(deps, input, await checkTreeCommits(git, input, true));
  else {
    const refusal = await refuseWorktree(git, input);
    if (refusal !== null) return refusal;
  }
  const err = await runCheckedGit(git, machine, "git worktree remove", ["git", "-C", repoPath, "worktree", "remove", ...(force ? ["--force"] : []), "--", worktreePath]);
  if (err !== null) throw new Error(err);
  return { status: "removed" };
}

/** 解散时收一个登记的工作目录：排队轮到后现查现删。连目录在不在、有没有改动都问不出来，或删不掉，就抛错，解散停在这里可以重来。 */
export async function removeDisbandedWorktree(deps: DisbandCleanupDeps, input: DisbandWorktreeInput): Promise<WorktreeOutcome> {
  const { machine, repoPath, worktreePath, branch } = input;
  if ([machine, repoPath, worktreePath, branch].some(hasUnsafeText) || branch.startsWith("-")) throw new Error("machine, repoPath, worktreePath and branch must be non-empty without NUL bytes, and branch must not start with a dash");
  return runInRepoQueue(input, () => removeWorktreeNow(deps, input), deps.herdrClient);
}

function keepScratch(block: NonNullable<DropScratchWorktreesResult["blockedBy"]>): ScratchOutcome {
  if (block.state === "commits") return { status: SCRATCH_STATUS[block.refusal.kind], detail: clip(describeScratchRefusal(block.refusal)) };
  const detail = block.state === "busy" ? block.terminalId : block.detail;
  return { status: detail === REGISTERED_PATH_INSIDE ? "registered_inside_preserved" : "check_failed_preserved", detail: clip(detail) };
}

async function removeScratchDir(deps: DisbandCleanupDeps, scratch: WorkGroupScratchDirRecord, machine: string, roster: WorkGroupRosterDoc, force: boolean): Promise<ScratchOutcome> {
  const { path, repoPath } = scratch;
  const { groupId } = roster;
  if (!isSafeCleanupDirPath(path)) {
    deps.logger.warn("work_group_disband_scratch_unsafe_path", { groupId, path });
    return { status: "remove_failed", detail: "unsafe cleanup directory path" };
  }
  const git: GcRulesDeps = { client: deps.herdrClient };
  if (force) {
    const lost = await checkScratchCommits(git, machine, path);
    if (!lost.ok) deps.logger.warn("work_group_disband_scratch_forced", { groupId, machine, path, reason: lost.kind, findings: lost.findings });
  }
  const guard = {
    machine, scratchDir: path, discardUnpushed: force,
    ...(force ? {} : { recheck: () => refuseByRegisteredInside(git, { ...scratch, machine, readRoster: () => Promise.resolve(roster) }) }),
  };
  if (repoPath !== undefined) {
    // 先让主仓库摘掉里面的 worktree 登记；摘不掉就不删目录，免得留下指向空目录的死登记。
    const dropped = await dropScratchWorktrees(git, { ...guard, repoPath });
    if (dropped.blockedBy !== undefined) return keepScratch(dropped.blockedBy);
    if (!dropped.ok) {
      deps.logger.warn("work_group_disband_scratch_worktree_drop_failed", { groupId, path, error: dropped.error });
      return { status: "remove_failed", detail: clip(dropped.error ?? "git worktree remove failed") };
    }
  }
  const last = await checkScratchBlocked(git, guard);
  if (last !== null) return keepScratch(last);
  const removed = await execRmRf(deps, machine, path);
  return removed.ok ? { status: "removed" } : { status: "remove_failed", detail: clip(removed.detail) };
}

/**
 * 组解散时收掉组文档里还登记着的验收临时目录、待清理目录和隔离会话。
 * 成员终端此时已全部停掉；单项失败不拦解散。返回每个验收临时目录收没收、没收的是哪一样没过。
 */
export async function cleanupDisbandedRosterAssets(
  deps: DisbandCleanupDeps, roster: WorkGroupRosterDoc, machineCtx: MachineLookupContext, options: { readonly force?: boolean } = {},
): Promise<WorkGroupDisbandScratchDirItem[]> {
  const scratchDirs: WorkGroupDisbandScratchDirItem[] = [];
  for (const scratch of roster.scratchDirs) {
    const online = resolveOnlineMachine(scratch.machineCode, machineCtx);
    const outcome: ScratchOutcome = online === null
      ? { status: "remove_failed", detail: "machine is not online" }
      : await removeScratchDir(deps, scratch, online.hcMachineName, roster, options.force === true);
    scratchDirs.push({ machineCode: scratch.machineCode, path: scratch.path, ...outcome });
  }
  for (const item of roster.pendingCleanupDirs) {
    const online = resolveOnlineMachine(item.machineCode, machineCtx);
    if (online !== null) await execRmRf(deps, online.hcMachineName, item.dirPath);
  }
  for (const session of roster.isolatedSessions) {
    const online = resolveOnlineMachine(session.machineCode, machineCtx);
    if (online !== null) await execStopIsolatedSession(deps, online.hcMachineName, session.sessionName, { groupId: roster.groupId });
  }
  return scratchDirs;
}
