import { LOCAL_MACHINE_CODE, type WorkGroupRosterDoc } from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { isSafeCleanupDirPath, resolveOnlineMachine } from "./work-group-cleanup-exec.ts";
import {
  isPathInside, listWorktrees, normalizePath, readRealPath, runCheckedGit, withRealPathCache, type CheckFailure, type GcRulesDeps,
} from "./work-group-gc-exec.ts";
import { formsInside, loadProtectedPaths, readPathForms } from "./work-group-protected-paths.ts";
import { runInRepoQueue } from "./work-group-repo-queue.ts";
import { checkScratchCommits, type ScratchCommitRefusal } from "./work-group-scratch-commits.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";
import {
  checkPathExists, checkTreeCommits, refuseByMoved, refuseByStatus, type TreeCheckInput, type TreeRefusal, type WorktreeReapEvidence,
} from "./work-group-tree-checks.ts";
import { hasUnsafeText } from "./work-group-worktree-helpers.ts";

/** 轮到时取不到终端名单，或目标机器已不在线：没做过任何判定。 */
export const LIVE_VIEW_UNAVAILABLE = "live_view_unavailable";

export interface LiveView { readonly terminals: readonly HerdrTerminal[]; readonly machineCtx: MachineLookupContext; }
/** 现取一份终端名单和机器状态；取不到就抛错。 */
type LiveViewReader = () => Promise<LiveView>;
interface LiveTerminalCheckInput extends LiveView {
  readonly machine: string; readonly machineCode: string; readonly targetPath: string;
}
export interface FreshLiveTerminalCheckInput {
  readonly machine: string; readonly machineCode: string; readonly targetPath: string; readonly readLiveView: LiveViewReader;
}
export type LiveTerminalCheckResult =
  | { readonly state: "clear" }
  | { readonly state: "busy"; readonly terminalId: string }
  | { readonly state: "unknown"; readonly detail: string };

export interface EvaluateWorktreeInput extends LiveView, TreeCheckInput { readonly machineCode: string; }
export interface ReapMergedWorktreeInput extends Omit<EvaluateWorktreeInput, keyof LiveView> { readonly readLiveView: LiveViewReader; }
/** `refusal` 只在三样核对没过时有。 */
interface WorktreeNotEligible { readonly mergeProven: boolean; readonly reason: string; readonly detail?: string; readonly refusal?: TreeRefusal; }
type WorktreeReapEligibility =
  | { readonly eligible: true; readonly evidence: WorktreeReapEvidence; readonly worktreeExists: boolean; readonly localHead: string }
  | (WorktreeNotEligible & { readonly eligible: false });

export interface DropScratchWorktreesInput {
  readonly machine: string; readonly repoPath: string; readonly scratchDir: string;
  /** 给了就在轮到之后现查活终端，不是 clear 就不删；解散时成员终端已全部停掉，不用给。 */
  readonly liveCheck?: Pick<FreshLiveTerminalCheckInput, "machineCode" | "readLiveView">;
  /** 登记还允不允许删；每次动手前都问，返回原因就不删。 */
  readonly recheck?: () => Promise<string | null>;
  /** 每次动手前都核里面有没有没推的提交，有就不删；只有解散带 force 时填 true，不核。 */
  readonly discardUnpushed?: boolean;
}
type ScratchBlock =
  | Exclude<LiveTerminalCheckResult, { readonly state: "clear" }>
  | { readonly state: "commits"; readonly refusal: ScratchCommitRefusal };
export interface DropScratchWorktreesResult {
  readonly ok: boolean; readonly removedPaths: readonly string[]; readonly error?: string;
  /** 因活终端、登记或没推的提交没动手。 */
  readonly blockedBy?: ScratchBlock;
}
/** `mergeProven`：这次已证明分支合入了，不管后来因为什么没收掉。 */
export type ReapMergedWorktreeResult =
  | { readonly status: "reaped"; readonly mergeProven: true; readonly evidence: WorktreeReapEvidence; readonly worktreePath: string; readonly branch: string }
  | (WorktreeNotEligible & { readonly status: "skipped"; readonly worktreePath: string; readonly branch: string });

async function resolveTargetPathSet(
  deps: GcRulesDeps, machine: string, targetPath: string,
): Promise<{ readonly ok: true; readonly roots: readonly string[] } | CheckFailure> {
  const norm = normalizePath(targetPath);
  const resolved = await readRealPath(deps, machine, norm);
  if (!resolved.ok) return resolved;
  return { ok: true, roots: resolved.real !== null && resolved.real !== norm ? [norm, resolved.real] : [norm] };
}

function terminalPaths(terminal: HerdrTerminal): readonly string[] {
  const fgCwd = terminal.foreground?.cwd;
  const out = terminal.cwd.length > 0 ? [terminal.cwd] : [];
  if (fgCwd !== undefined && fgCwd.length > 0 && fgCwd !== terminal.cwd) out.push(fgCwd);
  return out;
}

function isOnMachine(terminal: HerdrTerminal, machineCode: string, machineCtx: MachineLookupContext): boolean {
  const tid = resolveTerminalRef(terminal.address, machineCtx).terminalId;
  const prefix = tid.slice(0, tid.indexOf(":"));
  return prefix.length > 0 ? prefix === machineCode : machineCode === LOCAL_MACHINE_CODE;
}

async function pathMatchesRoots(
  deps: GcRulesDeps, machine: string, rawPath: string, roots: readonly string[],
): Promise<{ readonly match: boolean } | { readonly unknown: true; readonly detail: string }> {
  if (roots.some((root) => isPathInside(rawPath, root))) return { match: true };
  if (!rawPath.startsWith("/")) return { match: false };
  const resolved = await readRealPath(deps, machine, rawPath);
  if (!resolved.ok) return { unknown: true, detail: resolved.detail };
  const { real } = resolved;
  return { match: real !== null && roots.some((root) => isPathInside(real, root)) };
}

/** 用传进来的终端名单查；动手删之前要用 `checkFreshLiveTerminalsInside` 现取一份。 */
export async function checkLiveTerminalsInside(
  deps: GcRulesDeps, input: LiveTerminalCheckInput,
): Promise<LiveTerminalCheckResult> {
  if (hasUnsafeText(input.targetPath)) return { state: "unknown", detail: "invalid targetPath" };
  const liveOnMachine = input.terminals.filter((t) => t.state === "live" && isOnMachine(t, input.machineCode, input.machineCtx));
  if (liveOnMachine.length === 0) return { state: "clear" };
  const rootsRes = await resolveTargetPathSet(deps, input.machine, input.targetPath);
  if (!rootsRes.ok) return { state: "unknown", detail: rootsRes.detail };
  for (const terminal of liveOnMachine) {
    for (const candidate of terminalPaths(terminal)) {
      const check = await pathMatchesRoots(deps, input.machine, candidate, rootsRes.roots);
      if ("unknown" in check) return { state: "unknown", detail: check.detail };
      if (check.match) return { state: "busy", terminalId: terminal.address };
    }
  }
  return { state: "clear" };
}

async function readOnlineLiveView(
  input: Pick<FreshLiveTerminalCheckInput, "machine" | "machineCode" | "readLiveView">,
): Promise<{ readonly ok: true; readonly view: LiveView } | { readonly ok: false; readonly detail: string }> {
  try {
    const view = await input.readLiveView();
    return resolveOnlineMachine(input.machineCode, view.machineCtx)?.hcMachineName === input.machine
      ? { ok: true, view }
      : { ok: false, detail: `machine "${input.machine}" is no longer online` };
  } catch (err: unknown) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** 用现取的终端名单查目录里有没有活终端；名单取不到或机器已不在线算 unknown。 */
export async function checkFreshLiveTerminalsInside(deps: GcRulesDeps, input: FreshLiveTerminalCheckInput): Promise<LiveTerminalCheckResult> {
  const live = await readOnlineLiveView(input);
  if (!live.ok) return { state: "unknown", detail: live.detail };
  return checkLiveTerminalsInside(deps, { machine: input.machine, machineCode: input.machineCode, targetPath: input.targetPath, ...live.view });
}

/** 没过时的说法；里面没有活终端返回 null。 */
function refuseByLive(live: LiveTerminalCheckResult): { readonly reason: string; readonly detail: string } | null {
  if (live.state === "clear") return null;
  return live.state === "busy" ? { reason: "live_terminal_inside", detail: live.terminalId } : { reason: "terminal_check_failed", detail: live.detail };
}

export async function checkWorktreeClean(
  deps: GcRulesDeps, machine: string, worktreePath: string,
): Promise<{ readonly ok: true; readonly exists: boolean } | { readonly ok: false; readonly reason: string; readonly detail?: string }> {
  const found = await checkPathExists(deps, machine, worktreePath);
  if (!found.ok) return { ok: false, reason: "exists_check_failed", detail: found.detail };
  if (!found.exists) return found;
  const refusal = await refuseByStatus(deps, machine, worktreePath);
  return refusal === null ? found : { ok: false, ...refusal };
}

/** 最后复看才发现的这两种是没查成，跟前面没查成的一样要告诉负责人；有新改动、换了提交只说明有人在用。 */
const LATE_UNREADABLE: ReadonlySet<string> = new Set(["head_unreadable", "status_check_failed"]);

export async function evaluateWorktreeReapEligibility(
  deps: GcRulesDeps, input: EvaluateWorktreeInput,
): Promise<WorktreeReapEligibility> {
  if (hasUnsafeText(input.machine) || hasUnsafeText(input.repoPath) || hasUnsafeText(input.worktreePath) || hasUnsafeText(input.branch) || input.branch.startsWith("-")) {
    return { eligible: false, mergeProven: false, reason: "invalid_input" };
  }
  const occupied = refuseByLive(await checkLiveTerminalsInside(deps, { ...input, targetPath: input.worktreePath }));
  if (occupied !== null) return { eligible: false, mergeProven: false, ...occupied };
  const found = await checkPathExists(deps, input.machine, input.worktreePath);
  if (!found.ok) return { eligible: false, mergeProven: false, reason: "exists_check_failed", detail: found.detail };
  const verdict = await checkTreeCommits(deps, input, found.exists);
  if (!verdict.ok) return { eligible: false, mergeProven: verdict.mergeProven, reason: verdict.reason, ...(verdict.detail !== undefined ? { detail: verdict.detail } : {}), refusal: verdict };
  if (found.exists) {
    // 上面问 GitHub 要时间：没提交的改动、分支和提交，紧挨着动手再看一遍。
    const late = await refuseByStatus(deps, input.machine, input.worktreePath) ?? await refuseByMoved(deps, input.machine, input.worktreePath, verdict.state);
    if (late !== null) {
      const refusal: TreeRefusal = { ...late, ok: false, kind: "unknown", mergeProven: true, state: verdict.state };
      return { eligible: false, mergeProven: true, ...late, ...(LATE_UNREADABLE.has(late.reason) ? { refusal } : {}) };
    }
  }
  return { eligible: true, evidence: verdict.evidence, worktreeExists: found.exists, localHead: verdict.localHead };
}

export async function dropScratchWorktrees(
  deps: GcRulesDeps, input: DropScratchWorktreesInput,
): Promise<DropScratchWorktreesResult> {
  if (hasUnsafeText(input.machine) || hasUnsafeText(input.repoPath) || hasUnsafeText(input.scratchDir) || !isSafeCleanupDirPath(input.scratchDir)) {
    return { ok: false, removedPaths: [], error: "invalid scratch worktree input" };
  }
  return runInRepoQueue(input, () => dropScratchWorktreesNow(deps, input), deps.client);
}

/** 没推的提交最慢，先查；然后登记，活终端最后，查完紧接着动手。返回 null 表示可以删。 */
export async function checkScratchBlocked(
  deps: GcRulesDeps, input: Omit<DropScratchWorktreesInput, "repoPath">,
): Promise<ScratchBlock | null> {
  const commits = input.discardUnpushed === true ? null : await checkScratchCommits(deps, input.machine, input.scratchDir);
  if (commits?.ok === false) return { state: "commits", refusal: commits };
  const refusal = await input.recheck?.() ?? null;
  if (refusal !== null) return { state: "unknown", detail: refusal };
  if (input.liveCheck === undefined) return null;
  const live = await checkFreshLiveTerminalsInside(deps, { machine: input.machine, targetPath: input.scratchDir, ...input.liveCheck });
  return live.state === "clear" ? null : live;
}

export const REGISTERED_PATH_INSIDE = "registered_path_inside";
/** 按单和解散用：本组登记的仓库、还在的工作目录就在这个验收临时目录里，返回不能删的原因；巡检走 `refuseScratchRemoval`。 */
export async function refuseByRegisteredInside(
  deps: GcRulesDeps, input: { readonly machine: string; readonly machineCode: string; readonly path: string; readonly readRoster: () => Promise<WorkGroupRosterDoc> },
): Promise<string | null> {
  try {
    const loaded = await loadProtectedPaths(deps, { ...input, rosters: [await input.readRoster()] });
    const own = await readPathForms(deps, input.machine, normalizePath(input.path));
    if (!loaded.ok) return loaded.detail;
    if (!own.ok) return own.detail;
    if (loaded.paths.repos.some((forms) => formsInside(forms, own.forms))) return REGISTERED_PATH_INSIDE;
    for (const forms of loaded.paths.worktrees.filter((item) => formsInside(item, own.forms))) {
      const found = await checkPathExists(deps, input.machine, forms[0] ?? "");
      if (!found.ok) return found.detail;
      if (found.exists) return REGISTERED_PATH_INSIDE;
    }
    return null;
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function dropScratchWorktreesNow(rawDeps: GcRulesDeps, input: DropScratchWorktreesInput): Promise<DropScratchWorktreesResult> {
  const deps = withRealPathCache(rawDeps);
  const blockedEarly = await checkScratchBlocked(deps, input);
  if (blockedEarly !== null) return { ok: false, removedPaths: [], blockedBy: blockedEarly };
  const listed = await listWorktrees(deps, input.machine, input.repoPath);
  if (!listed.ok) return { ok: false, removedPaths: [], error: listed.detail };
  const [rootsRes, repoRootsRes] = await Promise.all([resolveTargetPathSet(deps, input.machine, input.scratchDir), resolveTargetPathSet(deps, input.machine, input.repoPath)]);
  if (!rootsRes.ok) return { ok: false, removedPaths: [], error: rootsRes.detail };
  if (!repoRootsRes.ok) return { ok: false, removedPaths: [], error: repoRootsRes.detail };
  const removedPaths: string[] = [];
  const errors: string[] = [];
  for (const { path: wtPath } of listed.worktrees) {
    if (repoRootsRes.roots.includes(normalizePath(wtPath)) || !rootsRes.roots.some((root) => isPathInside(wtPath, root))) continue;
    // 上面列清单、解路径、删前一个都要时间：每删一个之前再查一遍。
    const blockedBy = await checkScratchBlocked(deps, input);
    if (blockedBy !== null) return { ok: false, removedPaths, blockedBy };
    const err = await runCheckedGit(deps, input.machine, "git worktree remove --force", ["git", "-C", input.repoPath, "worktree", "remove", "--force", "--", wtPath]);
    if (err !== null) errors.push(err);
    else removedPaths.push(wtPath);
  }
  const pruneErr = await runCheckedGit(deps, input.machine, "git worktree prune", ["git", "-C", input.repoPath, "worktree", "prune"]);
  if (pruneErr !== null) errors.push(pruneErr);
  return { ok: errors.length === 0, removedPaths, ...(errors.length > 0 ? { error: errors.join("; ") } : {}) };
}

/** 判定和删除整段排队：轮到之后才现取终端名单、现判能不能收。 */
export function reapMergedWorktree(deps: GcRulesDeps, input: ReapMergedWorktreeInput): Promise<ReapMergedWorktreeResult> {
  return runInRepoQueue(input, () => reapMergedWorktreeNow(deps, input), deps.client);
}

async function reapMergedWorktreeNow(rawDeps: GcRulesDeps, input: ReapMergedWorktreeInput): Promise<ReapMergedWorktreeResult> {
  const deps = withRealPathCache(rawDeps);
  const live = await readOnlineLiveView(input);
  if (!live.ok) return { status: "skipped", mergeProven: false, reason: LIVE_VIEW_UNAVAILABLE, detail: live.detail, worktreePath: input.worktreePath, branch: input.branch };
  const verdict = await evaluateWorktreeReapEligibility(deps, { ...input, ...live.view });
  if (!verdict.eligible) {
    const { mergeProven, reason, detail, refusal } = verdict;
    return {
      status: "skipped", mergeProven, reason, ...(detail !== undefined ? { detail } : {}), ...(refusal !== undefined ? { refusal } : {}),
      worktreePath: input.worktreePath, branch: input.branch,
    };
  }
  // 问 GitHub 那会儿可能进来了人：现取名单再看一次，紧接着动手。
  const entered = refuseByLive(await checkFreshLiveTerminalsInside(deps, { ...input, targetPath: input.worktreePath }));
  if (entered !== null) return { status: "skipped", mergeProven: true, ...entered, worktreePath: input.worktreePath, branch: input.branch };
  const wtErr = verdict.worktreeExists
    ? await runCheckedGit(deps, input.machine, "git worktree remove", ["git", "-C", input.repoPath, "worktree", "remove", "--", input.worktreePath])
    : await runCheckedGit(deps, input.machine, "git worktree prune", ["git", "-C", input.repoPath, "worktree", "prune"]);
  if (wtErr !== null) {
    return { status: "skipped", mergeProven: true, reason: verdict.worktreeExists ? "worktree_remove_failed" : "worktree_prune_failed", detail: wtErr, worktreePath: input.worktreePath, branch: input.branch };
  }
  const branchErr = await runCheckedGit(deps, input.machine, "git branch -D", ["git", "-C", input.repoPath, "branch", "-D", "--", input.branch]);
  if (branchErr !== null) {
    return { status: "skipped", mergeProven: true, reason: "branch_delete_failed", detail: branchErr, worktreePath: input.worktreePath, branch: input.branch };
  }
  return { status: "reaped", mergeProven: true, evidence: verdict.evidence, worktreePath: input.worktreePath, branch: input.branch };
}
