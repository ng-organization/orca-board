import { ORIGIN_REMOTE_NAME, normalizeGitRemoteUrl, parseJson, type WorkGroupRosterDoc, type WorkGroupScratchDirRecord } from "@orca-board/contract";
import { z } from "zod";
import { buildReadJsonArgv, parseGithubRemote } from "../adapters/github-cli-rules.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import { normalizePath, readStdout, type GcRulesDeps } from "./work-group-gc-exec.ts";
import { readAllWorkGroupRosters } from "./work-group-orphan-cleanup.ts";
import { formsInside, isIssueInUse, loadProtectedPaths, readPathForms } from "./work-group-protected-paths.ts";

const IssueStateSchema = z.looseObject({ number: z.number().int().positive(), state: z.string() });

export const isIssueCompleted = (roster: WorkGroupRosterDoc, issueNumber: number | undefined): boolean =>
  issueNumber !== undefined && roster.completedIssues.includes(issueNumber);

/** 从 `origin` 得出 GitHub 仓库；得不出返回 null。不让 gh 按目录自己猜：同时有 upstream 时它可能问到另一个仓库的同号单。 */
async function readOriginSlug(deps: GcRulesDeps, machine: string, repoPath: string): Promise<string | null> {
  const origin = await readStdout(deps, machine, "git remote get-url", ["git", "-C", repoPath, "remote", "get-url", ORIGIN_REMOTE_NAME]);
  const remote = origin.ok ? normalizeGitRemoteUrl(origin.stdout) : null;
  return remote === null ? null : parseGithubRemote(remote)?.slug ?? null;
}

/** 只有 GitHub 明确答「已关闭」才返回 null；查不到、答得不对、不知道是哪个仓库，都返回原因。 */
export async function refuseByGithubIssue(deps: GcRulesDeps, machine: string, scratch: WorkGroupScratchDirRecord): Promise<string | null> {
  if (scratch.issueNumber === undefined || scratch.repoPath === undefined) return "issue_or_repo_not_registered";
  const slug = await readOriginSlug(deps, machine, scratch.repoPath);
  const argv = slug === null ? null : buildReadJsonArgv(["issue", "view", String(scratch.issueNumber), "--json", "number,state"], slug);
  if (argv === null) return "github_repo_unknown";
  const answer = await readStdout(deps, machine, "gh issue view", ["gh", ...argv]);
  if (!answer.ok) return answer.detail;
  try {
    const issue = parseJson(answer.stdout, IssueStateSchema);
    return issue.number === scratch.issueNumber && issue.state.toUpperCase() === "CLOSED" ? null : "issue_not_closed";
  } catch (err: unknown) {
    return `failed to parse gh issue view output: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** 用现读的组文档再判一遍这个验收临时目录能不能删；返回不能删的原因，能删返回 null。`git` 带真实路径缓存时，第二遍起很快。 */
export async function refuseScratchRemoval(
  client: HerdrClientPort, git: GcRulesDeps, input: { readonly groupId: string; readonly machine: string; readonly scratch: WorkGroupScratchDirRecord },
): Promise<string | null> {
  const { machine, scratch } = input;
  try {
    const rosters = await readAllWorkGroupRosters(client);
    const roster = rosters.find((item) => item.groupId === input.groupId);
    const registered = roster?.scratchDirs.some((item) => item.machineCode === scratch.machineCode && item.path === scratch.path && item.issueNumber === scratch.issueNumber) === true;
    if (roster === undefined || !registered) return "no_longer_registered";
    if (isIssueInUse(roster, scratch.issueNumber)) return "issue_in_use";
    const loaded = await loadProtectedPaths(git, { machine, machineCode: scratch.machineCode, rosters });
    if (!loaded.ok) return loaded.detail;
    const own = await readPathForms(git, machine, normalizePath(scratch.path));
    if (!own.ok) return own.detail;
    const { worktrees, repos, scratchDirs } = loaded.paths;
    if ([...worktrees, ...repos].some((forms) => formsInside(forms, own.forms))) return "registered_path_inside";
    const usedByOther = scratchDirs.some((other) => other.inUse && (formsInside(other.forms, own.forms) || formsInside(own.forms, other.forms)));
    return usedByOther ? "overlaps_scratch_in_use" : null;
  } catch (err: unknown) {
    return err instanceof Error ? err.message : String(err);
  }
}
