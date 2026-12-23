import { LOCAL_MACHINE_CODE, parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { HerdrClientPort, HerdrExecResult, HerdrTerminal } from "../adapters/herdr-types.ts";
import { isSafeCleanupDirPath, resolveOnlineMachine } from "./work-group-cleanup-exec.ts";
import { runInRepoQueue } from "./work-group-repo-queue.ts";
import { SHORT_GIT_TIMEOUT_SECONDS, buildExecParams, formatExecFailure, hasUnsafeText } from "./work-group-worktree-helpers.ts";
import { resolveTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

const DEFAULT_REAP_BASE_REF = "refs/remotes/origin/main";
/** 轮到时取不到终端名单，或目标机器已不在线：没做过任何判定。 */
export const LIVE_VIEW_UNAVAILABLE = "live_view_unavailable";

export interface GcRulesDeps { readonly client: Pick<HerdrClientPort, "execOnMachine">; }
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

export interface EvaluateWorktreeInput extends LiveView {
  readonly machine: string; readonly machineCode: string; readonly repoPath: string; readonly worktreePath: string;
  readonly branch: string; readonly baseRef?: string; readonly mergedPrHeads?: readonly string[];
}
export interface ReapMergedWorktreeInput extends Omit<EvaluateWorktreeInput, keyof LiveView> { readonly readLiveView: LiveViewReader; }
type WorktreeReapEvidence = "pr_head" | "git_cherry";
type WorktreeReapEligibility =
  | { readonly eligible: true; readonly evidence: WorktreeReapEvidence; readonly worktreeExists: boolean; readonly localHead: string }
  | { readonly eligible: false; readonly reason: string; readonly detail?: string };

export interface DropScratchWorktreesInput {
  readonly machine: string; readonly repoPath: string; readonly scratchDir: string;
  /** 给了就在轮到之后现查活终端，不是 clear 就不删；解散时成员终端已全部停掉，不用给。 */
  readonly liveCheck?: Pick<FreshLiveTerminalCheckInput, "machineCode" | "readLiveView">;
  /** 轮到之后再问一次还能不能删；返回原因就不删。 */
  readonly recheck?: () => Promise<string | null>;
}
export interface DropScratchWorktreesResult {
  readonly ok: boolean; readonly removedPaths: readonly string[]; readonly error?: string;
  /** 因活终端检查没通过而没动手。 */
  readonly blockedBy?: Exclude<LiveTerminalCheckResult, { readonly state: "clear" }>;
}
export type ReapMergedWorktreeResult =
  | { readonly status: "reaped"; readonly evidence: WorktreeReapEvidence; readonly worktreePath: string; readonly branch: string }
  | { readonly status: "skipped"; readonly reason: string; readonly detail?: string; readonly worktreePath: string; readonly branch: string };

const MergedPrRowSchema = z.looseObject({
  number: z.number().int().positive(), state: z.string(), headRefName: z.string().optional(), headRefOid: z.string().min(1),
});

export const normalizePath = (raw: string): string => {
  const trimmed = raw.trim();
  return trimmed === "/" ? "/" : trimmed.replace(/\/+$/u, "");
};

export function isPathInside(candidate: string, root: string): boolean {
  const normCandidate = normalizePath(candidate);
  const normRoot = normalizePath(root);
  if (normCandidate.length === 0 || normRoot.length === 0) return false;
  return normRoot === "/" ? normCandidate.startsWith("/") : normCandidate === normRoot || normCandidate.startsWith(`${normRoot}/`);
}

export async function execSafe(
  deps: GcRulesDeps, machine: string, argv: readonly string[], cwd?: string,
): Promise<{ readonly ok: true; readonly res: HerdrExecResult } | { readonly ok: false; readonly detail: string }> {
  try {
    const base = buildExecParams(machine, argv, SHORT_GIT_TIMEOUT_SECONDS);
    return { ok: true, res: await deps.client.execOnMachine(cwd !== undefined ? { ...base, cwd } : base) };
  } catch (err: unknown) {
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

async function resolveTargetPathSet(
  deps: GcRulesDeps, machine: string, targetPath: string,
): Promise<{ readonly ok: true; readonly roots: readonly string[] } | { readonly ok: false; readonly detail: string }> {
  const norm = normalizePath(targetPath);
  const exec = await execSafe(deps, machine, ["realpath", norm]);
  if (!exec.ok) return exec;
  if (exec.res.timed_out) return { ok: false, detail: formatExecFailure("realpath", machine, exec.res) };
  if (exec.res.code !== 0) return { ok: true, roots: [norm] };
  const resolved = normalizePath(exec.res.stdout.toString("utf8"));
  return { ok: true, roots: resolved.length > 0 && resolved !== norm ? [norm, resolved] : [norm] };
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
  const exec = await execSafe(deps, machine, ["realpath", rawPath]);
  if (!exec.ok) return { unknown: true, detail: exec.detail };
  if (exec.res.timed_out) return { unknown: true, detail: formatExecFailure("realpath", machine, exec.res) };
  if (exec.res.code !== 0) return { match: false };
  const real = exec.res.stdout.toString("utf8").trim();
  return { match: real.length > 0 && roots.some((root) => isPathInside(real, root)) };
}

async function checkLiveTerminalsInside(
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

async function fetchMergedPrHeads(
  deps: GcRulesDeps, machine: string, repoPath: string, branch: string,
): Promise<{ readonly ok: true; readonly heads: readonly string[] } | { readonly ok: false; readonly detail: string }> {
  const exec = await execSafe(deps, machine, ["gh", "pr", "list", "--head", branch, "--state", "merged", "--json", "number,state,headRefName,headRefOid"], repoPath);
  if (!exec.ok) return exec;
  if (exec.res.timed_out || exec.res.code !== 0) return { ok: false, detail: formatExecFailure("gh pr list", machine, exec.res) };
  try {
    const rows = parseJson(exec.res.stdout.toString("utf8"), z.array(MergedPrRowSchema));
    return {
      ok: true,
      heads: rows.filter((r) => r.state.toUpperCase() === "MERGED" && (r.headRefName === undefined || r.headRefName === branch)).map((r) => r.headRefOid.trim().toLowerCase()),
    };
  } catch (err: unknown) {
    return { ok: false, detail: `failed to parse gh pr list output: ${err instanceof Error ? err.message : String(err)}` };
  }
}

type MergeEvidenceResult =
  | { readonly ok: true; readonly evidence: WorktreeReapEvidence; readonly localHead: string }
  | { readonly ok: false; readonly reason: string; readonly detail?: string };

async function readLocalHead(deps: GcRulesDeps, input: EvaluateWorktreeInput): Promise<{ readonly ok: true; readonly sha: string } | { readonly ok: false; readonly reason: string; readonly detail: string }> {
  const headExec = await execSafe(deps, input.machine, ["git", "-C", input.repoPath, "rev-parse", "--verify", `refs/heads/${input.branch}`]);
  if (!headExec.ok) return { ok: false, reason: "branch_check_failed", detail: headExec.detail };
  if (headExec.res.timed_out || headExec.res.code !== 0) {
    return { ok: false, reason: "branch_missing_or_unreadable", detail: formatExecFailure("git rev-parse", input.machine, headExec.res) };
  }
  const sha = headExec.res.stdout.toString("utf8").trim().toLowerCase();
  return sha.length > 0 ? { ok: true, sha } : { ok: false, reason: "branch_missing_or_unreadable", detail: "empty local head sha" };
}

async function resolveMergedHeads(deps: GcRulesDeps, input: EvaluateWorktreeInput): Promise<{ readonly ok: true; readonly heads: readonly string[] } | { readonly ok: false; readonly detail: string }> {
  return input.mergedPrHeads !== undefined
    ? { ok: true, heads: input.mergedPrHeads.map((sha) => sha.trim().toLowerCase()) }
    : fetchMergedPrHeads(deps, input.machine, input.repoPath, input.branch);
}

async function checkCherryMerged(deps: GcRulesDeps, input: EvaluateWorktreeInput, localHead: string): Promise<MergeEvidenceResult> {
  const cherryExec = await execSafe(deps, input.machine, ["git", "-C", input.repoPath, "cherry", input.baseRef ?? DEFAULT_REAP_BASE_REF, `refs/heads/${input.branch}`]);
  if (!cherryExec.ok) return { ok: false, reason: "cherry_check_failed", detail: cherryExec.detail };
  if (cherryExec.res.timed_out || cherryExec.res.code !== 0) {
    return { ok: false, reason: "cherry_check_failed", detail: formatExecFailure("git cherry", input.machine, cherryExec.res) };
  }
  const lines = cherryExec.res.stdout.toString("utf8").split(/\r?\n/u).map((l) => l.trim()).filter((l) => l.length > 0);
  return lines.length > 0 && lines.every((line) => line.startsWith("-"))
    ? { ok: true, evidence: "git_cherry", localHead }
    : { ok: false, reason: "unmerged_commits" };
}

async function verifyMergePositiveEvidence(deps: GcRulesDeps, input: EvaluateWorktreeInput): Promise<MergeEvidenceResult> {
  const head = await readLocalHead(deps, input);
  if (!head.ok) return head;
  const merged = await resolveMergedHeads(deps, input);
  if (!merged.ok) return { ok: false, reason: "merge_check_failed", detail: merged.detail };
  if (merged.heads.length === 0) return { ok: false, reason: "no_merged_pr" };
  if (merged.heads.includes(head.sha)) return { ok: true, evidence: "pr_head", localHead: head.sha };
  return checkCherryMerged(deps, input, head.sha);
}

export async function checkWorktreeClean(
  deps: GcRulesDeps, machine: string, worktreePath: string,
): Promise<{ readonly ok: true; readonly exists: boolean } | { readonly ok: false; readonly reason: string; readonly detail?: string }> {
  const existsExec = await execSafe(deps, machine, ["test", "-e", worktreePath]);
  if (!existsExec.ok) return { ok: false, reason: "exists_check_failed", detail: existsExec.detail };
  if (existsExec.res.timed_out) return { ok: false, reason: "exists_check_failed", detail: formatExecFailure("test -e", machine, existsExec.res) };
  if (existsExec.res.code === 1) return { ok: true, exists: false };
  if (existsExec.res.code !== 0) return { ok: false, reason: "exists_check_failed", detail: formatExecFailure("test -e", machine, existsExec.res) };
  const statusExec = await execSafe(deps, machine, ["git", "-C", worktreePath, "status", "--porcelain", "--untracked-files=normal"]);
  if (!statusExec.ok) return { ok: false, reason: "status_check_failed", detail: statusExec.detail };
  if (statusExec.res.timed_out || statusExec.res.code !== 0) {
    return { ok: false, reason: "status_check_failed", detail: formatExecFailure("git status --porcelain", machine, statusExec.res) };
  }
  return statusExec.res.stdout.toString("utf8").trim().length > 0 ? { ok: false, reason: "dirty_worktree" } : { ok: true, exists: true };
}

export async function evaluateWorktreeReapEligibility(
  deps: GcRulesDeps, input: EvaluateWorktreeInput,
): Promise<WorktreeReapEligibility> {
  if (hasUnsafeText(input.machine) || hasUnsafeText(input.repoPath) || hasUnsafeText(input.worktreePath) || hasUnsafeText(input.branch) || input.branch.startsWith("-")) {
    return { eligible: false, reason: "invalid_input" };
  }
  const termCheck = await checkLiveTerminalsInside(deps, {
    machine: input.machine, machineCode: input.machineCode, targetPath: input.worktreePath, terminals: input.terminals, machineCtx: input.machineCtx,
  });
  if (termCheck.state === "busy") return { eligible: false, reason: "live_terminal_inside", detail: termCheck.terminalId };
  if (termCheck.state === "unknown") return { eligible: false, reason: "terminal_check_failed", detail: termCheck.detail };
  const mergeCheck = await verifyMergePositiveEvidence(deps, input);
  if (!mergeCheck.ok) return { eligible: false, reason: mergeCheck.reason, ...(mergeCheck.detail !== undefined ? { detail: mergeCheck.detail } : {}) };
  const cleanCheck = await checkWorktreeClean(deps, input.machine, input.worktreePath);
  if (!cleanCheck.ok) return { eligible: false, reason: cleanCheck.reason, ...(cleanCheck.detail !== undefined ? { detail: cleanCheck.detail } : {}) };
  return { eligible: true, evidence: mergeCheck.evidence, worktreeExists: cleanCheck.exists, localHead: mergeCheck.localHead };
}

export interface ListedWorktree {
  readonly path: string; readonly head: string | null; readonly branch: string | null; readonly locked: boolean; readonly prunable: boolean;
}

function parseWorktreeBlock(block: string): readonly ListedWorktree[] {
  const lines = block.split(/\r?\n/u);
  const value = (label: string): string | null => lines.find((line) => line.startsWith(`${label} `))?.slice(label.length + 1).trim() ?? null;
  const has = (label: string): boolean => lines.some((line) => line === label || line.startsWith(`${label} `));
  const path = value("worktree") ?? "";
  if (path.length === 0) return [];
  return [{ path, head: value("HEAD"), branch: value("branch")?.replace(/^refs\/heads\//u, "") ?? null, locked: has("locked"), prunable: has("prunable") }];
}

/** 列出仓库登记的全部工作目录；第一条总是主仓库自己。 */
export async function listWorktrees(
  deps: GcRulesDeps, machine: string, repoPath: string,
): Promise<{ readonly ok: true; readonly worktrees: readonly ListedWorktree[] } | { readonly ok: false; readonly detail: string }> {
  const exec = await execSafe(deps, machine, ["git", "-C", repoPath, "worktree", "list", "--porcelain"]);
  if (!exec.ok) return exec;
  if (exec.res.timed_out || exec.res.code !== 0) return { ok: false, detail: formatExecFailure("git worktree list", machine, exec.res) };
  if (exec.res.truncated) return { ok: false, detail: "git worktree list output was truncated" };
  return { ok: true, worktrees: exec.res.stdout.toString("utf8").split(/\r?\n\r?\n/u).flatMap(parseWorktreeBlock) };
}

export async function runCheckedGit(deps: GcRulesDeps, machine: string, label: string, argv: readonly string[]): Promise<string | null> {
  const exec = await execSafe(deps, machine, argv);
  if (exec.ok && !exec.res.timed_out && exec.res.code === 0) return null;
  return exec.ok ? formatExecFailure(label, machine, exec.res) : exec.detail;
}

export async function dropScratchWorktrees(
  deps: GcRulesDeps, input: DropScratchWorktreesInput,
): Promise<DropScratchWorktreesResult> {
  if (hasUnsafeText(input.machine) || hasUnsafeText(input.repoPath) || hasUnsafeText(input.scratchDir) || !isSafeCleanupDirPath(input.scratchDir)) {
    return { ok: false, removedPaths: [], error: "invalid scratch worktree input" };
  }
  return runInRepoQueue(input, () => dropScratchWorktreesNow(deps, input));
}

async function dropScratchWorktreesNow(deps: GcRulesDeps, input: DropScratchWorktreesInput): Promise<DropScratchWorktreesResult> {
  if (input.liveCheck !== undefined) {
    const live = await checkFreshLiveTerminalsInside(deps, { machine: input.machine, targetPath: input.scratchDir, ...input.liveCheck });
    if (live.state !== "clear") return { ok: false, removedPaths: [], blockedBy: live };
  }
  const refusal = await input.recheck?.() ?? null;
  if (refusal !== null) return { ok: false, removedPaths: [], blockedBy: { state: "unknown", detail: refusal } };
  const listed = await listWorktrees(deps, input.machine, input.repoPath);
  if (!listed.ok) return { ok: false, removedPaths: [], error: listed.detail };
  const [rootsRes, repoRootsRes] = await Promise.all([resolveTargetPathSet(deps, input.machine, input.scratchDir), resolveTargetPathSet(deps, input.machine, input.repoPath)]);
  const roots = rootsRes.ok ? rootsRes.roots : [normalizePath(input.scratchDir)];
  const repoRoots = repoRootsRes.ok ? repoRootsRes.roots : [normalizePath(input.repoPath)];
  const removedPaths: string[] = [];
  const errors: string[] = [];
  for (const { path: wtPath } of listed.worktrees) {
    if (repoRoots.some((repoRoot) => normalizePath(wtPath) === repoRoot) || !roots.some((root) => isPathInside(wtPath, root))) continue;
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
  return runInRepoQueue(input, () => reapMergedWorktreeNow(deps, input));
}

async function reapMergedWorktreeNow(deps: GcRulesDeps, input: ReapMergedWorktreeInput): Promise<ReapMergedWorktreeResult> {
  const live = await readOnlineLiveView(input);
  if (!live.ok) return { status: "skipped", reason: LIVE_VIEW_UNAVAILABLE, detail: live.detail, worktreePath: input.worktreePath, branch: input.branch };
  const verdict = await evaluateWorktreeReapEligibility(deps, { ...input, ...live.view });
  if (!verdict.eligible) {
    return { status: "skipped", reason: verdict.reason, ...(verdict.detail !== undefined ? { detail: verdict.detail } : {}), worktreePath: input.worktreePath, branch: input.branch };
  }
  const wtErr = verdict.worktreeExists
    ? await runCheckedGit(deps, input.machine, "git worktree remove", ["git", "-C", input.repoPath, "worktree", "remove", "--", input.worktreePath])
    : await runCheckedGit(deps, input.machine, "git worktree prune", ["git", "-C", input.repoPath, "worktree", "prune"]);
  if (wtErr !== null) {
    return { status: "skipped", reason: verdict.worktreeExists ? "worktree_remove_failed" : "worktree_prune_failed", detail: wtErr, worktreePath: input.worktreePath, branch: input.branch };
  }
  const branchErr = await runCheckedGit(deps, input.machine, "git branch -D", ["git", "-C", input.repoPath, "branch", "-D", "--", input.branch]);
  if (branchErr !== null) {
    return { status: "skipped", reason: "branch_delete_failed", detail: branchErr, worktreePath: input.worktreePath, branch: input.branch };
  }
  return { status: "reaped", evidence: verdict.evidence, worktreePath: input.worktreePath, branch: input.branch };
}
