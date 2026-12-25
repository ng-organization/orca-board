import { ORIGIN_REMOTE_NAME, type WorkGroupRosterDoc } from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { isSafeCleanupDirPath, resolveOnlineMachine } from "./work-group-cleanup-exec.ts";
import { pruneDesktopRegistry, resolveDesktopRegistryWorktrees } from "./work-group-desktop-registry.ts";
import {
  execSafe, listWorktrees, normalizePath, refuseByHiddenFiles, runCheckedGit, withRealPathCache, type GcRulesDeps, type ListedWorktree,
} from "./work-group-gc-exec.ts";
import { checkFreshLiveTerminalsInside, checkLiveTerminalsInside, checkWorktreeClean, type LiveTerminalCheckResult } from "./work-group-gc-rules.ts";
import { readAllWorkGroupRosters } from "./work-group-orphan-cleanup.ts";
import { loadProtectedPaths, locateWorktree, type ProtectedPaths } from "./work-group-protected-paths.ts";
import { readLiveView, type WorkGroupReapDeps, type WorktreeReapGate } from "./work-group-reap.ts";
import { runInRepoQueue } from "./work-group-repo-queue.ts";
import type { MachineLookupContext } from "./work-group-terminal-address.ts";
import { formatExecFailure } from "./work-group-worktree-helpers.ts";

interface RegisteredRepo { readonly machineCode: string; readonly repoPath: string; }
interface OnlineRepo extends RegisteredRepo { readonly machine: string; }

export interface OrphanSweepInput {
  readonly rosters: readonly WorkGroupRosterDoc[];
  readonly terminals: readonly HerdrTerminal[];
  readonly machineCtx: MachineLookupContext;
  readonly gate: WorktreeReapGate;
}

interface SweepState extends OrphanSweepInput {
  readonly deps: WorkGroupReapDeps;
  /** 只给扫描用：这一轮里解过的真实路径不再重解。动手删之前另起一份，不沿用。 */
  readonly git: GcRulesDeps;
  readonly stillOrphan: Set<string>;
  readonly pathsByMachine: Map<string, Awaited<ReturnType<typeof loadProtectedPaths>>>;
}

/** 仓库自己记着的默认分支；没记就解不出来，下面按查不出来处理。 */
const DEFAULT_BRANCH_REF = `refs/remotes/${ORIGIN_REMOTE_NAME}/HEAD`;
const OBJECT_ID_PATTERN = /^[0-9a-f]{40,64}$/u;

function registeredRepos(rosters: readonly WorkGroupRosterDoc[]): readonly RegisteredRepo[] {
  const repos = new Map<string, RegisteredRepo>();
  for (const { machineCode, repoPath } of rosters.flatMap((roster) => roster.worktrees)) {
    if (repoPath === undefined || !isSafeCleanupDirPath(repoPath)) continue;
    repos.set(`${machineCode}\0${normalizePath(repoPath)}`, { machineCode, repoPath });
  }
  return [...repos.values()];
}

type OrphanReapResult =
  | { readonly status: "removed" }
  | { readonly status: "skipped"; readonly reason: string; readonly detail?: string };
type Refusal = Extract<OrphanReapResult, { readonly status: "skipped" }>;

const skipped = (reason: string, detail?: string): Refusal => ({ status: "skipped", reason, ...(detail !== undefined ? { detail } : {}) });

/** 还是计时的那个目录：在 git 里登记着、没锁，`HEAD` 和分支都没变。 */
async function relistTarget(git: GcRulesDeps, repo: OnlineRepo, target: ListedWorktree): Promise<{ readonly ok: true; readonly listed: readonly ListedWorktree[] } | { readonly ok: false; readonly refusal: Refusal }> {
  const listed = await listWorktrees(git, repo.machine, repo.repoPath);
  if (!listed.ok) return { ok: false, refusal: skipped("worktree_list_failed", listed.detail) };
  const now = listed.worktrees.find((item) => item.path === target.path);
  if (now === undefined) return { ok: false, refusal: skipped("no_longer_listed") };
  if (now.prunable) return { ok: false, refusal: skipped("directory_missing") };
  if (now.locked) return { ok: false, refusal: skipped("locked") };
  if (now.head !== target.head || now.branch !== target.branch) return { ok: false, refusal: skipped("head_changed") };
  return { ok: true, listed: listed.worktrees };
}

/** 提交都在默认分支里才行。只跟提交号有关，查过一次就不会变。 */
async function refuseByCommits(git: GcRulesDeps, repo: OnlineRepo, head: string | null): Promise<Refusal | null> {
  if (head === null || !OBJECT_ID_PATTERN.test(head)) return skipped("head_unreadable");
  const ancestor = await execSafe(git, repo.machine, ["git", "-C", repo.repoPath, "merge-base", "--is-ancestor", head, DEFAULT_BRANCH_REF]);
  if (!ancestor.ok) return skipped("ancestor_check_failed", ancestor.detail);
  if (ancestor.res.timed_out || (ancestor.res.code !== 0 && ancestor.res.code !== 1)) {
    return skipped("ancestor_check_failed", formatExecFailure("git merge-base", repo.machine, ancestor.res));
  }
  return ancestor.res.code === 1 ? skipped("unmerged_commits") : null;
}

async function refuseByContent(git: GcRulesDeps, repo: OnlineRepo, path: string): Promise<Refusal | null> {
  const clean = await checkWorktreeClean(git, repo.machine, path);
  if (!clean.ok) return skipped(clean.reason, clean.detail);
  if (!clean.exists) return skipped("directory_missing");
  const hidden = await refuseByHiddenFiles(git, repo.machine, path);
  return hidden === null ? null : skipped(hidden);
}

function refuseByLiveCheck(live: LiveTerminalCheckResult): Refusal | null {
  if (live.state === "clear") return null;
  return live.state === "busy" ? skipped("live_terminal_inside", live.terminalId) : skipped("terminal_check_failed", live.detail);
}

/** 现读组文档看登记没有，再现取终端名单看有没有人在里面。 */
async function refuseByUse(state: SweepState, git: GcRulesDeps, repo: OnlineRepo, target: ListedWorktree, listed: readonly ListedWorktree[]): Promise<Refusal | null> {
  const { machine, machineCode, repoPath } = repo;
  const loaded = await loadProtectedPaths(git, { machine, machineCode, rosters: await readAllWorkGroupRosters(state.deps.herdrClient) });
  if (!loaded.ok) return skipped("registration_check_failed", loaded.detail);
  const place = await locateWorktree(git, { machine, repoPath, target, listed, paths: loaded.paths });
  if (place !== "managed") return skipped(place);
  return refuseByLiveCheck(await checkFreshLiveTerminalsInside(git, { machine, machineCode, targetPath: target.path, readLiveView: () => readLiveView(state.deps) }));
}

/**
 * 只在排队轮到后调用。先把慢的查完（真实路径都解好），再现查改动、`HEAD`、锁、登记、活终端，紧接着删。
 * `target` 和 `listed` 是扫描时列的，只用来先筛一遍；作数的是后面重列的那份。
 */
async function reapOrphanNow(state: SweepState, repo: OnlineRepo, target: ListedWorktree, listed: readonly ListedWorktree[]): Promise<OrphanReapResult> {
  const git = withRealPathCache({ client: state.deps.herdrClient });
  const slow = await refuseByCommits(git, repo, target.head) ?? await refuseByUse(state, git, repo, target, listed);
  if (slow !== null) return slow;
  const dirty = await refuseByContent(git, repo, target.path);
  if (dirty !== null) return dirty;
  const last = await relistTarget(git, repo, target);
  if (!last.ok) return last.refusal;
  const inUse = await refuseByUse(state, git, repo, target, last.listed);
  if (inUse !== null) return inUse;
  // 不带 --force：最后一刻冒出来的改动或锁，由 git 自己拒绝。
  const registryDeps = { client: state.deps.herdrClient, logger: state.deps.logger, registryPath: state.deps.desktopRegistryPath };
  const [resolved] = await resolveDesktopRegistryWorktrees(registryDeps, [{ machine: repo.machine, worktreePath: target.path }]);
  const err = await runCheckedGit(git, repo.machine, "git worktree remove", ["git", "-C", repo.repoPath, "worktree", "remove", "--", target.path]);
  if (err !== null) return skipped("worktree_remove_failed", err);
  await pruneDesktopRegistry(registryDeps, [resolved ?? { machine: repo.machine, worktreePath: target.path }]);
  return { status: "removed" };
}

async function reapOrphan(state: SweepState, repo: OnlineRepo, target: ListedWorktree, listed: readonly ListedWorktree[]): Promise<OrphanReapResult> {
  try {
    return await runInRepoQueue(repo, () => reapOrphanNow(state, repo, target, listed), state.deps.herdrClient);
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

/** 这几种说明它这会儿不是孤儿：计时作废，以后从头计。 */
const VOIDS_CLOCK: ReadonlySet<string> = new Set(["registered", "live_terminal_inside"]);

async function handleManagedOrphan(state: SweepState, repo: OnlineRepo, target: ListedWorktree, listed: readonly ListedWorktree[]): Promise<void> {
  const fields = { machine: repo.machineCode, repoPath: repo.repoPath, worktreePath: target.path };
  // 每一轮都看里面有没有人：只在判定时看，会漏掉两次判定之间进来又走的，人一退就被删。
  const occupied = refuseByLiveCheck(await checkLiveTerminalsInside(state.git, {
    machine: repo.machine, machineCode: repo.machineCode, targetPath: target.path, terminals: state.terminals, machineCtx: state.machineCtx,
  }));
  if (occupied !== null) {
    logOnce(state, "info", "work_group_orphan_worktree_skipped", { ...fields, reason: occupied.reason });
    return;
  }
  // 带上 HEAD 和分支：同一路径删了重建、或里面有了新提交，都从头计时。
  const key = ["orphan", repo.machineCode, normalizePath(repo.repoPath), target.path, target.head ?? "", target.branch ?? ""].join("\0");
  state.stillOrphan.add(key);
  if (!state.gate.markOrphan(key) || state.gate.isCoolingDown(key)) return;
  const result = await reapOrphan(state, repo, target, listed);
  if (result.status === "removed") {
    state.stillOrphan.delete(key);
    state.deps.logger.info("work_group_orphan_worktree_removed", fields);
    return;
  }
  if (VOIDS_CLOCK.has(result.reason)) state.stillOrphan.delete(key);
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
  // 上次判成在受管根目录以外的也歇着，免得为它每轮把全部登记都解一遍。
  const outsideKey = (path: string): string => ["outside", repo.machineCode, normalizePath(repo.repoPath), path].join("\0");
  const candidates = listed.worktrees.slice(1).filter((item) =>
    !item.prunable && isSafeCleanupDirPath(item.path) && !known.has(normalizePath(item.path)) && !state.gate.isCoolingDown(outsideKey(item.path)));
  if (candidates.length === 0) return;
  const paths = await readSnapshotPaths(state, repo);
  if (paths === null) return;
  for (const target of candidates) {
    const place = await locateWorktree(state.git, { machine: repo.machine, repoPath: repo.repoPath, target, listed: listed.worktrees, paths });
    if (place === "outside") {
      state.gate.recordSkip(outsideKey(target.path));
      state.deps.logger.info("work_group_orphan_worktree_outside_root", { machine: repo.machineCode, repoPath: repo.repoPath, worktreePath: target.path });
    } else if (place === "managed" && !target.locked) {
      await handleManagedOrphan(state, repo, target, listed.worktrees);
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
  const state: SweepState = { ...input, deps, git: withRealPathCache({ client: deps.herdrClient }), stillOrphan: new Set(), pathsByMachine: new Map() };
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
