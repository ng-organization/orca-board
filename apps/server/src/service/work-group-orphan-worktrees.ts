import { ORIGIN_REMOTE_NAME, type WorkGroupRosterDoc } from "@orca-board/contract";
import { isSafeCleanupDirPath, resolveOnlineMachine } from "./work-group-cleanup-exec.ts";
import {
  checkFreshLiveTerminalsInside, checkWorktreeClean, execSafe, listWorktrees, normalizePath, runCheckedGit, type GcRulesDeps, type ListedWorktree,
} from "./work-group-gc-rules.ts";
import { readAllWorkGroupRosters } from "./work-group-orphan-cleanup.ts";
import { loadProtectedPaths, locateWorktree, type ProtectedPaths } from "./work-group-protected-paths.ts";
import { readLiveView, type WorkGroupReapDeps, type WorktreeReapGate } from "./work-group-reap.ts";
import { runInRepoQueue } from "./work-group-repo-queue.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";

interface RegisteredRepo { readonly machineCode: string; readonly repoPath: string; }
interface OnlineRepo extends RegisteredRepo { readonly machine: string; }

export interface OrphanSweepInput {
  readonly rosters: readonly WorkGroupRosterDoc[];
  readonly machineCtx: MachineLookupContext;
  readonly gate: WorktreeReapGate;
}

interface SweepState extends OrphanSweepInput {
  readonly deps: WorkGroupReapDeps;
  readonly git: GcRulesDeps;
  readonly stillOrphan: Set<string>;
  readonly pathsByMachine: Map<string, Awaited<ReturnType<typeof loadProtectedPaths>>>;
}

const REMOTE_REF_PREFIX = `refs/remotes/${ORIGIN_REMOTE_NAME}/`;
const OBJECT_ID_PATTERN = /^[0-9a-f]{40,64}$/u;

function registeredRepos(rosters: readonly WorkGroupRosterDoc[]): readonly RegisteredRepo[] {
  const repos = new Map<string, RegisteredRepo>();
  for (const { machineCode, repoPath } of rosters.flatMap((roster) => roster.worktrees)) {
    if (repoPath === undefined || !isSafeCleanupDirPath(repoPath)) continue;
    repos.set(`${machineCode}\0${normalizePath(repoPath)}`, { machineCode, repoPath });
  }
  return [...repos.values()];
}

/** 默认分支从仓库的 `origin/HEAD` 读；读不出来返回 null。 */
async function readDefaultBranchRef(git: GcRulesDeps, repo: OnlineRepo): Promise<string | null> {
  const exec = await execSafe(git, repo.machine, ["git", "-C", repo.repoPath, "symbolic-ref", "--quiet", `${REMOTE_REF_PREFIX}HEAD`]);
  if (!exec.ok || exec.res.timed_out || exec.res.code !== 0) return null;
  const ref = exec.res.stdout.toString("utf8").trim();
  return ref.startsWith(REMOTE_REF_PREFIX) && ref.length > REMOTE_REF_PREFIX.length ? ref : null;
}

/** git 这边能不能删：还登记着、没锁、提交都在默认分支里、没有未提交改动。返回不能删的原因。 */
async function refuseByGit(git: GcRulesDeps, repo: OnlineRepo, target: ListedWorktree): Promise<string | null> {
  if (target.prunable) return "directory_missing";
  if (target.locked) return "locked";
  if (target.head === null || !OBJECT_ID_PATTERN.test(target.head)) return "head_unreadable";
  const base = await readDefaultBranchRef(git, repo);
  if (base === null) return "default_branch_unknown";
  const ancestor = await execSafe(git, repo.machine, ["git", "-C", repo.repoPath, "merge-base", "--is-ancestor", target.head, base]);
  if (!ancestor.ok || ancestor.res.timed_out || (ancestor.res.code !== 0 && ancestor.res.code !== 1)) return "ancestor_check_failed";
  if (ancestor.res.code === 1) return "unmerged_commits";
  const clean = await checkWorktreeClean(git, repo.machine, target.path);
  if (!clean.ok) return clean.reason;
  return clean.exists ? null : "directory_missing";
}

type OrphanReapResult =
  | { readonly status: "removed" }
  | { readonly status: "skipped"; readonly reason: string; readonly detail?: string };

const skipped = (reason: string, detail?: string): OrphanReapResult => ({ status: "skipped", reason, ...(detail !== undefined ? { detail } : {}) });

/** 只在排队轮到后调用：每一样都现查。变得最快的两样（活终端、组文档登记）放最后，查完紧接着删。 */
async function reapOrphanNow(state: SweepState, repo: OnlineRepo, path: string): Promise<OrphanReapResult> {
  const { deps, git } = state;
  const listed = await listWorktrees(git, repo.machine, repo.repoPath);
  if (!listed.ok) return skipped("worktree_list_failed", listed.detail);
  const target = listed.worktrees.find((item) => item.path === path);
  if (target === undefined) return skipped("no_longer_listed");
  const refusal = await refuseByGit(git, repo, target);
  if (refusal !== null) return skipped(refusal);
  const live = await checkFreshLiveTerminalsInside(git, {
    machine: repo.machine, machineCode: repo.machineCode, targetPath: path, readLiveView: () => readLiveView(deps),
  });
  if (live.state === "busy") return skipped("live_terminal_inside", live.terminalId);
  if (live.state === "unknown") return skipped("terminal_check_failed", live.detail);
  const loaded = await loadProtectedPaths(git, { machine: repo.machine, machineCode: repo.machineCode, rosters: await readAllWorkGroupRosters(deps.herdrClient) });
  if (!loaded.ok) return skipped("registration_check_failed", loaded.detail);
  const place = await locateWorktree(git, { machine: repo.machine, repoPath: repo.repoPath, target, listed: listed.worktrees, paths: loaded.paths });
  if (place !== "managed") return skipped(place);
  // 不带 --force：最后一刻冒出来的改动或锁，由 git 自己拒绝。
  const err = await runCheckedGit(git, repo.machine, "git worktree remove", ["git", "-C", repo.repoPath, "worktree", "remove", "--", path]);
  return err === null ? { status: "removed" } : skipped("worktree_remove_failed", err);
}

async function reapOrphan(state: SweepState, repo: OnlineRepo, path: string): Promise<OrphanReapResult> {
  try {
    return await runInRepoQueue(repo, () => reapOrphanNow(state, repo, path));
  } catch (err: unknown) {
    return skipped("check_failed", err instanceof Error ? err.message : String(err));
  }
}

/** 同一件事在冷却间隔内只记一次。 */
function logOnce(state: SweepState, level: "info" | "warn", event: string, fields: Readonly<Record<string, string>>): void {
  const key = [event, ...Object.values(fields)].join("\0");
  if (state.gate.isCoolingDown(key)) return;
  state.gate.recordSkip(key);
  state.deps.logger[level](event, fields);
}

async function handleManagedOrphan(state: SweepState, repo: OnlineRepo, path: string): Promise<void> {
  const key = `orphan\0${repo.machineCode}\0${normalizePath(repo.repoPath)}\0${path}`;
  state.stillOrphan.add(key);
  if (!state.gate.markOrphan(key) || state.gate.isCoolingDown(key)) return;
  const result = await reapOrphan(state, repo, path);
  const fields = { machine: repo.machineCode, repoPath: repo.repoPath, worktreePath: path };
  if (result.status === "removed") {
    state.stillOrphan.delete(key);
    state.deps.logger.info("work_group_orphan_worktree_removed", fields);
    return;
  }
  if (result.reason === "registered") state.stillOrphan.delete(key);
  else state.gate.recordSkip(key);
  state.deps.logger.info("work_group_orphan_worktree_skipped", { ...fields, reason: result.reason, ...(result.detail !== undefined ? { detail: result.detail } : {}) });
}

async function readSnapshotPaths(state: SweepState, repo: OnlineRepo): Promise<ProtectedPaths | null> {
  const loaded = state.pathsByMachine.get(repo.machineCode)
    ?? await loadProtectedPaths(state.git, { machine: repo.machine, machineCode: repo.machineCode, rosters: state.rosters });
  state.pathsByMachine.set(repo.machineCode, loaded);
  if (loaded.ok) return loaded.paths;
  logOnce(state, "warn", "work_group_orphan_worktree_paths_unknown", { machine: repo.machineCode, error: loaded.detail });
  return null;
}

async function sweepRepo(state: SweepState, repo: OnlineRepo): Promise<void> {
  const listed = await listWorktrees(state.git, repo.machine, repo.repoPath);
  if (!listed.ok) {
    logOnce(state, "warn", "work_group_orphan_worktree_list_failed", { machine: repo.machineCode, repoPath: repo.repoPath, error: listed.detail });
    return;
  }
  const known = new Set(state.rosters.flatMap((roster) => roster.worktrees)
    .flatMap((record) => (record.machineCode === repo.machineCode && record.worktreePath !== undefined ? [normalizePath(record.worktreePath)] : [])));
  // 写法跟登记的一模一样的先挑出去：大多数时候一个不剩，不用再逐条解真实路径。
  const candidates = listed.worktrees.slice(1).filter((item) => !item.prunable && isSafeCleanupDirPath(item.path) && !known.has(normalizePath(item.path)));
  if (candidates.length === 0) return;
  const paths = await readSnapshotPaths(state, repo);
  if (paths === null) return;
  for (const target of candidates) {
    const place = await locateWorktree(state.git, { machine: repo.machine, repoPath: repo.repoPath, target, listed: listed.worktrees, paths });
    if (place === "outside") {
      logOnce(state, "info", "work_group_orphan_worktree_outside_root", { machine: repo.machineCode, repoPath: repo.repoPath, worktreePath: target.path });
    } else if (place === "managed" && !target.locked) {
      await handleManagedOrphan(state, repo, target.path);
    }
  }
}

/**
 * 收没登记进任何组文档的工作目录：连续一个间隔以上都是孤儿、干净、没锁、没有活终端、提交都在默认分支里才删，分支留着。
 * 受管根目录以外的只记日志。一个仓库或一台机器出错不影响其余的。
 */
export async function sweepOrphanWorktrees(deps: WorkGroupReapDeps, input: OrphanSweepInput): Promise<void> {
  if (input.gate.gapSeconds <= 0) {
    // 没有间隔就分不清「刚建好、还没登记」和「没人要」，宁可不收。
    deps.logger.info("work_group_orphan_worktree_sweep_disabled", { reason: "gc_sweep_gap_seconds_not_positive", gapSeconds: input.gate.gapSeconds });
    return;
  }
  const state: SweepState = { ...input, deps, git: { client: deps.herdrClient }, stillOrphan: new Set(), pathsByMachine: new Map() };
  for (const repo of registeredRepos(input.rosters)) {
    const online = resolveOnlineMachine(repo.machineCode, input.machineCtx);
    if (online === null) continue;
    try {
      await sweepRepo(state, { ...repo, machine: online.hcMachineName });
    } catch (err: unknown) {
      deps.logger.warn("work_group_orphan_worktree_sweep_failed", { machine: repo.machineCode, repoPath: repo.repoPath, error: err instanceof Error ? err.message : String(err) });
    }
  }
  input.gate.keepOrphans(state.stillOrphan);
}
