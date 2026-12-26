import { ORIGIN_REMOTE_NAME, parseJson } from "@orca-board/contract";
import { z } from "zod";
import { execSafe, readStdout, type CheckFailure, type GcRulesDeps } from "./work-group-gc-exec.ts";
import { formatExecFailure } from "./work-group-worktree-helpers.ts";

/** 主干。合没合入、内容在不在主干里，都跟它比。 */
const DEFAULT_REAP_BASE_REF = `refs/remotes/${ORIGIN_REMOTE_NAME}/main`;
const LOCAL_BRANCH_PREFIX = "refs/heads/";
const SHORT_SHA_LENGTH = 12;
const MAX_LISTED_COMMITS = 5;
/** 这两种是明确没合入；合入判定的其余原因都是没查成。 */
const NOT_MERGED_REASONS: ReadonlySet<string> = new Set(["no_merged_pr", "unmerged_commits"]);

export type WorktreeReapEvidence = "pr_head" | "git_cherry";

export interface TreeCheckInput {
  readonly machine: string; readonly repoPath: string; readonly worktreePath: string;
  /** 登记的分支。 */
  readonly branch: string;
  readonly baseRef?: string; readonly mergedPrHeads?: readonly string[];
  /** 没有自己的已合入 PR 时也按内容判合入；默认关，只有解散时打开。 */
  readonly allowCherryWithoutPr?: boolean;
}

/** 目录现在停在哪；`branch` 为 null 是游离状态。 */
interface TreeState { readonly branch: string | null; readonly head: string; }

/** 哪一样没过。`detached` 是游离、且提交不在主干里；`unknown` 是没查成。 */
export type TreeRefusalKind = "branch_changed" | "detached" | "unmerged" | "unpushed" | "unknown";
export interface TreeRefusal {
  readonly ok: false; readonly kind: TreeRefusalKind; readonly reason: string; readonly detail?: string;
  /** 登记的分支已证明合入。 */
  readonly mergeProven: boolean;
  /** 读不出来，或目录已经没了，就是 null。 */
  readonly state: TreeState | null;
}
export type TreeVerdict =
  | { readonly ok: true; readonly evidence: WorktreeReapEvidence; readonly localHead: string; readonly state: TreeState | null }
  | TreeRefusal;

const MergedPrRowSchema = z.looseObject({
  number: z.number().int().positive(), state: z.string(), headRefName: z.string().optional(), headRefOid: z.string().min(1),
});

const shortSha = (sha: string): string => sha.slice(0, SHORT_SHA_LENGTH);

export function listCommits(commits: readonly string[]): string {
  const more = commits.length - MAX_LISTED_COMMITS;
  return `${commits.slice(0, MAX_LISTED_COMMITS).map(shortSha).join(", ")}${more > 0 ? ` and ${String(more)} more` : ""}`;
}

function describeTreeState(state: TreeState | null): string {
  if (state === null) return "current branch and commit unknown";
  return state.branch === null ? `now detached at ${shortSha(state.head)}` : `now on ${state.branch} at ${shortSha(state.head)}`;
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

async function readLocalHead(deps: GcRulesDeps, input: TreeCheckInput): Promise<{ readonly ok: true; readonly sha: string } | { readonly ok: false; readonly reason: string; readonly detail: string }> {
  const headExec = await execSafe(deps, input.machine, ["git", "-C", input.repoPath, "rev-parse", "--verify", `refs/heads/${input.branch}`]);
  if (!headExec.ok) return { ok: false, reason: "branch_check_failed", detail: headExec.detail };
  if (headExec.res.timed_out || headExec.res.code !== 0) {
    return { ok: false, reason: "branch_missing_or_unreadable", detail: formatExecFailure("git rev-parse", input.machine, headExec.res) };
  }
  const sha = headExec.res.stdout.toString("utf8").trim().toLowerCase();
  return sha.length > 0 ? { ok: true, sha } : { ok: false, reason: "branch_missing_or_unreadable", detail: "empty local head sha" };
}

async function resolveMergedHeads(deps: GcRulesDeps, input: TreeCheckInput): Promise<{ readonly ok: true; readonly heads: readonly string[] } | { readonly ok: false; readonly detail: string }> {
  return input.mergedPrHeads !== undefined
    ? { ok: true, heads: input.mergedPrHeads.map((sha) => sha.trim().toLowerCase()) }
    : fetchMergedPrHeads(deps, input.machine, input.repoPath, input.branch);
}

async function checkCherryMerged(deps: GcRulesDeps, input: TreeCheckInput, localHead: string, checkAllCommits: boolean): Promise<MergeEvidenceResult> {
  const baseRef = input.baseRef ?? DEFAULT_REAP_BASE_REF;
  const branchRef = `refs/heads/${input.branch}`;
  let commits: readonly string[] | null = null;
  if (checkAllCommits) {
    const listed = await readStdout(deps, input.machine, "git rev-list", ["git", "-C", input.repoPath, "rev-list", `${baseRef}..${branchRef}`]);
    if (!listed.ok) return { ok: false, reason: "cherry_check_failed", detail: listed.detail };
    commits = listed.stdout.split(/\r?\n/u).map((l) => l.trim()).filter((l) => l.length > 0);
  }
  const cherry = await readStdout(deps, input.machine, "git cherry", ["git", "-C", input.repoPath, "cherry", baseRef, branchRef]);
  if (!cherry.ok) return { ok: false, reason: "cherry_check_failed", detail: cherry.detail };
  const lines = cherry.stdout.split(/\r?\n/u).map((l) => l.trim()).filter((l) => l.length > 0);
  if (lines.length === 0 || !lines.every((line) => line.startsWith("- "))) return { ok: false, reason: "unmerged_commits" };
  if (commits !== null) {
    const landed = new Set(lines.map((line) => line.slice(2).trim()));
    if (!commits.every((sha) => landed.has(sha))) return { ok: false, reason: "unmerged_commits" };
  }
  return { ok: true, evidence: "git_cherry", localHead };
}

async function verifyMergePositiveEvidence(deps: GcRulesDeps, input: TreeCheckInput): Promise<MergeEvidenceResult> {
  const head = await readLocalHead(deps, input);
  if (!head.ok) return head;
  const merged = await resolveMergedHeads(deps, input);
  if (!merged.ok) return { ok: false, reason: "merge_check_failed", detail: merged.detail };
  if (merged.heads.includes(head.sha)) return { ok: true, evidence: "pr_head", localHead: head.sha };
  const noMergedPr = merged.heads.length === 0;
  const cherry = await checkCherryMerged(deps, input, head.sha, noMergedPr);
  if (cherry.ok && noMergedPr && input.allowCherryWithoutPr !== true) {
    return { ok: false, reason: "no_merged_pr" };
  }
  return cherry;
}

export async function checkPathExists(deps: GcRulesDeps, machine: string, path: string): Promise<{ readonly ok: true; readonly exists: boolean } | CheckFailure> {
  const exec = await execSafe(deps, machine, ["test", "-e", path]);
  if (!exec.ok) return exec;
  if (exec.res.timed_out || (exec.res.code !== 0 && exec.res.code !== 1)) return { ok: false, detail: formatExecFailure("test -e", machine, exec.res) };
  return { ok: true, exists: exec.res.code === 0 };
}

/** 目录里有没有没提交的改动；目录须已确认存在。返回 null 表示干净。 */
export async function refuseByStatus(deps: GcRulesDeps, machine: string, worktreePath: string): Promise<{ readonly reason: string; readonly detail?: string } | null> {
  const status = await execSafe(deps, machine, ["git", "-C", worktreePath, "status", "--porcelain", "--untracked-files=normal"]);
  if (!status.ok) return { reason: "status_check_failed", detail: status.detail };
  if (status.res.timed_out || status.res.code !== 0) {
    return { reason: "status_check_failed", detail: formatExecFailure("git status --porcelain", machine, status.res) };
  }
  return status.res.stdout.toString("utf8").trim().length > 0 ? { reason: "dirty_worktree" } : null;
}

async function readTreeState(deps: GcRulesDeps, machine: string, worktreePath: string): Promise<{ readonly ok: true; readonly state: TreeState } | CheckFailure> {
  const symbolic = await execSafe(deps, machine, ["git", "-C", worktreePath, "symbolic-ref", "--quiet", "HEAD"]);
  if (!symbolic.ok) return symbolic;
  // `--quiet` 时退出 1 就是游离状态，其余非 0 都是没查成。
  if (symbolic.res.timed_out || (symbolic.res.code !== 0 && symbolic.res.code !== 1)) {
    return { ok: false, detail: formatExecFailure("git symbolic-ref", machine, symbolic.res) };
  }
  const ref = symbolic.res.stdout.toString("utf8").trim();
  if (symbolic.res.code === 0 && !ref.startsWith(LOCAL_BRANCH_PREFIX)) return { ok: false, detail: `HEAD points to "${ref}", not to a local branch` };
  const parsed = await readStdout(deps, machine, "git rev-parse HEAD", ["git", "-C", worktreePath, "rev-parse", "--verify", "HEAD"]);
  if (!parsed.ok) return parsed;
  const head = parsed.stdout.trim().toLowerCase();
  if (head.length === 0) return { ok: false, detail: "git rev-parse HEAD returned nothing" };
  return { ok: true, state: { branch: symbolic.res.code === 0 ? ref.slice(LOCAL_BRANCH_PREFIX.length) : null, head } };
}

const REFUSAL_TEXT: Readonly<Record<TreeRefusalKind, string>> = {
  branch_changed: "the directory is no longer on its registered branch",
  detached: "HEAD is detached on a commit that is not in the trunk",
  unmerged: "the registered branch is not merged",
  unpushed: "it has commits that were never pushed",
  unknown: "could not verify that it is safe to remove",
};

/** 给人看的一句：哪一样没过、登记的分支、现在停在哪。 */
export function describeTreeRefusal(refusal: Pick<TreeRefusal, "kind" | "reason" | "detail" | "state">, branch: string): string {
  const { kind, reason, detail } = refusal;
  const cause = kind === "unknown" ? `; ${reason}${detail !== undefined ? `: ${detail}` : ""}` : "";
  return `${REFUSAL_TEXT[kind]} (registered branch ${branch}, ${describeTreeState(refusal.state)}${cause})`;
}

interface StrayCommitsInput {
  readonly machine: string; readonly dir: string;
  /** 从哪些提交往回找，写法同 `git rev-list`。 */
  readonly from: readonly string[];
  /** 已经在这些引用里的不算。 */
  readonly savedIn: readonly string[];
  readonly baseRef?: string;
}

/**
 * 不在 `savedIn` 里、内容也不在主干里的提交，只列各条线最前面那个；没有就是空的。
 * `git cherry` 不列合并提交，所以没存过的合并提交一律算在内。
 */
export async function findStrayCommits(deps: GcRulesDeps, input: StrayCommitsInput): Promise<{ readonly ok: true; readonly tips: readonly string[] } | CheckFailure> {
  const { machine, dir } = input;
  const listed = await readStdout(deps, machine, "git rev-list", ["git", "-C", dir, "rev-list", "--parents", ...input.from, "--not", ...input.savedIn, "--"]);
  if (!listed.ok) return listed;
  const rows = listed.stdout.split(/\r?\n/u).filter((line) => line.length > 0).map((line) => line.split(" "));
  const parents = new Set(rows.flatMap((row) => row.slice(1)));
  const commits = rows.flatMap((row) => row.slice(0, 1));
  const tips = commits.filter((sha) => !parents.has(sha));
  const landed = new Set<string>();
  for (const tip of tips) {
    const cherry = await readStdout(deps, machine, "git cherry", ["git", "-C", dir, "cherry", input.baseRef ?? DEFAULT_REAP_BASE_REF, tip]);
    if (!cherry.ok) return cherry;
    for (const line of cherry.stdout.split(/\r?\n/u)) if (line.startsWith("- ")) landed.add(line.slice(2).trim());
  }
  return { ok: true, tips: commits.every((sha) => landed.has(sha)) ? [] : tips };
}

type Finding = Pick<TreeRefusal, "kind" | "reason" | "detail">;

/** 目录现在的分支就是登记的那条，提交也就是判过合入的那个；游离的只有提交在主干里才行。 */
async function refuseByPlace(deps: GcRulesDeps, input: TreeCheckInput, state: TreeState, mergedHead: string): Promise<Finding | null> {
  if (state.branch === null) {
    const baseRef = input.baseRef ?? DEFAULT_REAP_BASE_REF;
    const stray = await findStrayCommits(deps, { machine: input.machine, dir: input.worktreePath, from: [state.head], savedIn: [baseRef], baseRef });
    if (!stray.ok) return { kind: "unknown", reason: "trunk_check_failed", detail: stray.detail };
    return stray.tips.length > 0 ? { kind: "detached", reason: "detached_not_in_trunk" } : null;
  }
  if (state.branch !== input.branch) return { kind: "branch_changed", reason: "branch_changed" };
  return state.head === mergedHead ? null : { kind: "unknown", reason: "head_changed" };
}

async function refuseByUnpushed(deps: GcRulesDeps, input: TreeCheckInput, localHead: string): Promise<Finding | null> {
  const stray = await findStrayCommits(deps, {
    machine: input.machine, dir: input.repoPath, from: [localHead], savedIn: ["--remotes"], ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
  });
  if (!stray.ok) return { kind: "unknown", reason: "unpushed_check_failed", detail: stray.detail };
  return stray.tips.length > 0 ? { kind: "unpushed", reason: "unpushed_commits" } : null;
}

/**
 * 收工作目录之前的三样核对：现在的分支就是登记的那条、现在的提交已合入、没有没推的提交。
 * 按单回收、定时巡检、解散整组都用这一个；只在排队轮到之后调用。查不出来一律算没过。
 */
export async function checkTreeCommits(deps: GcRulesDeps, input: TreeCheckInput, worktreeExists: boolean): Promise<TreeVerdict> {
  const merge = await verifyMergePositiveEvidence(deps, input);
  const read = worktreeExists ? await readTreeState(deps, input.machine, input.worktreePath) : null;
  const state = read?.ok === true ? read.state : null;
  if (!merge.ok) return { ...merge, kind: NOT_MERGED_REASONS.has(merge.reason) ? "unmerged" : "unknown", mergeProven: false, state };
  if (read?.ok === false) return { ok: false, kind: "unknown", reason: "head_unreadable", detail: read.detail, mergeProven: true, state };
  const misplaced = state === null ? null : await refuseByPlace(deps, input, state, merge.localHead);
  // 本地分支头就是已合入 PR 的头提交：GitHub 上有，必然推过。
  const finding = misplaced ?? (merge.evidence === "pr_head" ? null : await refuseByUnpushed(deps, input, merge.localHead));
  return finding === null ? { ok: true, evidence: merge.evidence, localHead: merge.localHead, state } : { ok: false, ...finding, mergeProven: true, state };
}

/** 查完到动手之间，目录有没有又换了分支或多了提交；返回 null 表示没变。 */
export async function refuseByMoved(deps: GcRulesDeps, machine: string, worktreePath: string, before: TreeState | null): Promise<Finding | null> {
  const now = await readTreeState(deps, machine, worktreePath);
  if (!now.ok) return { kind: "unknown", reason: "head_unreadable", detail: now.detail };
  return now.state.branch === before?.branch && now.state.head === before.head ? null : { kind: "unknown", reason: "head_changed" };
}
