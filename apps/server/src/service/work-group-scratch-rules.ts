import { parseJson, type WorkGroupRosterDoc, type WorkGroupScratchDirRecord } from "@orca-board/contract";
import { z } from "zod";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { execSafe, normalizePath, type GcRulesDeps, type ReapMergedWorktreeResult } from "./work-group-gc-rules.ts";
import { readAllWorkGroupRosters } from "./work-group-orphan-cleanup.ts";
import { formsInside, isIssueInUse, loadProtectedPaths, readPathForms } from "./work-group-protected-paths.ts";
import { formatExecFailure } from "./work-group-worktree-helpers.ts";

const IssueStateSchema = z.looseObject({ number: z.number().int().positive(), state: z.string() });
/** 这几种「没收掉」都是先判定了已合入、后面才停下的。 */
const SKIPPED_AFTER_MERGE_PROOF: ReadonlySet<string> = new Set(["dirty_worktree", "worktree_remove_failed", "worktree_prune_failed", "branch_delete_failed"]);

export const provesMerged = (result: ReapMergedWorktreeResult): boolean =>
  result.status === "reaped" || SKIPPED_AFTER_MERGE_PROOF.has(result.reason);

export const isIssueCompleted = (roster: WorkGroupRosterDoc, issueNumber: number | undefined): boolean =>
  issueNumber !== undefined && roster.completedIssues.includes(issueNumber);

/** 只有 GitHub 明确答「已关闭」才返回 null；查不到、答得不对、不知道是哪个仓库，都返回原因。 */
export async function refuseByGithubIssue(deps: GcRulesDeps, machine: string, scratch: WorkGroupScratchDirRecord): Promise<string | null> {
  if (scratch.issueNumber === undefined || scratch.repoPath === undefined) return "issue_or_repo_not_registered";
  const exec = await execSafe(deps, machine, ["gh", "issue", "view", String(scratch.issueNumber), "--json", "number,state"], scratch.repoPath);
  if (!exec.ok) return exec.detail;
  if (exec.res.timed_out || exec.res.code !== 0) return formatExecFailure("gh issue view", machine, exec.res);
  try {
    const issue = parseJson(exec.res.stdout.toString("utf8"), IssueStateSchema);
    return issue.number === scratch.issueNumber && issue.state.toUpperCase() === "CLOSED" ? null : "issue_not_closed";
  } catch (err: unknown) {
    return `failed to parse gh issue view output: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** 用现读的组文档再判一遍这个验收临时目录能不能删；返回不能删的原因，能删返回 null。 */
export async function refuseScratchRemoval(
  client: HerdrClientPort, input: { readonly groupId: string; readonly machine: string; readonly scratch: WorkGroupScratchDirRecord },
): Promise<string | null> {
  const { machine, scratch } = input;
  try {
    const rosters = await readAllWorkGroupRosters(client);
    const roster = rosters.find((item) => item.groupId === input.groupId);
    const registered = roster?.scratchDirs.some((item) => item.machineCode === scratch.machineCode && item.path === scratch.path && item.issueNumber === scratch.issueNumber) === true;
    if (roster === undefined || !registered) return "no_longer_registered";
    if (isIssueInUse(roster, scratch.issueNumber)) return "issue_in_use";
    const loaded = await loadProtectedPaths({ client }, { machine, machineCode: scratch.machineCode, rosters });
    if (!loaded.ok) return loaded.detail;
    const own = await readPathForms({ client }, machine, normalizePath(scratch.path));
    if (!own.ok) return own.detail;
    const { worktrees, repos, scratchDirs } = loaded.paths;
    if ([...worktrees, ...repos].some((forms) => formsInside(forms, own.forms))) return "registered_path_inside";
    const usedByOther = scratchDirs.some((other) => other.inUse && (formsInside(other.forms, own.forms) || formsInside(own.forms, other.forms)));
    return usedByOther ? "overlaps_scratch_in_use" : null;
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
}
