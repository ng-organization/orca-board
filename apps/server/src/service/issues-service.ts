import {
  AccountSelectionFailureRecordSchema,
  AccountSelectionRecordReadSchema,
  ISSUES_LIST_MAX_ITEMS,
  LOCAL_MACHINE_CODE,
  WorkGroupDocGroupIdSchema,
  WorkGroupRosterDocSchema,
  containsEmailLikeText,
  workGroupRosterDocName,
  type AccountSelectionFailureRecord,
  type AccountSelectionRecordRead,
  type GetIssueInput,
  type GetIssueOutput,
  type GithubUnavailableReason,
  type IssueWorkGroup,
  type IssueWorkGroupAgent,
  type ListIssuesInput,
  type ListIssuesOutput,
  type ProjectId,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import type { GithubCliAdapter } from "../adapters/github-cli.ts";
import { parseGithubRemote, type GithubReadResult, type GithubRepoTarget } from "../adapters/github-cli-rules.ts";
import type { HerdrClientPort } from "../adapters/herdr-types.ts";
import type { ProjectResolverPort } from "../adapters/project-resolver.ts";
import type { BoardService } from "./board-service.ts";
import {
  buildIssueDetail,
  buildIssueGroups,
  collectProjectWorkGroupsByIssue,
  formatClosedSinceSearchDate,
  mergeUniqueIssues,
  parseGhIssueDetail,
  parseGhIssueList,
  parseGhOpenPrsByIssue,
} from "./issues-github-parser.ts";

const ISSUE_LIST_LIMIT = String(ISSUES_LIST_MAX_ITEMS);
const PR_LIST_LIMIT = String(ISSUES_LIST_MAX_ITEMS);
const ISSUE_LIST_JSON_FIELDS = "number,title,url,state,labels,updatedAt,closedAt";
const ISSUE_VIEW_JSON_FIELDS = "number,title,url,state,labels,updatedAt,closedAt,body,comments";
const PR_LIST_JSON_FIELDS = "number,url,isDraft,closingIssuesReferences";
const HOST_PATH_PATTERN = /(?:^|[\s"'`(=:])(?:\/[A-Za-z0-9._-]+){2,}|[A-Za-z]:\\[A-Za-z0-9._\\-]+/u;

const OPEN_ISSUES_ARGS = [
  "issue", "list", "--state", "open", "--limit", ISSUE_LIST_LIMIT, "--json", ISSUE_LIST_JSON_FIELDS,
] as const;

const OPEN_PRS_ARGS = [
  "pr", "list", "--state", "open", "--limit", PR_LIST_LIMIT, "--json", PR_LIST_JSON_FIELDS,
] as const;

export type IssuesServiceError =
  | { readonly ok: false; readonly code: "GITHUB_UNAVAILABLE"; readonly reason: GithubUnavailableReason }
  | { readonly ok: false; readonly code: "ISSUE_NOT_FOUND"; readonly projectId: ProjectId; readonly number: number };

type IssuesServiceResult<T> =
  | { readonly ok: true; readonly output: T }
  | IssuesServiceError;

export interface IssuesServiceDeps {
  readonly boardService: Pick<BoardService, "listAgents">;
  readonly projectResolver: Pick<ProjectResolverPort, "lookupRemoteRepo">;
  readonly githubCli: Pick<GithubCliAdapter, "readJson">;
  readonly herdrClient?: Pick<HerdrClientPort, "getDoc">;
  readonly now?: () => Date;
}

export interface IssuesService {
  listIssues(input: ListIssuesInput): Promise<IssuesServiceResult<ListIssuesOutput>>;
  getIssue(input: GetIssueInput): Promise<IssuesServiceResult<GetIssueOutput>>;
}

interface ResolvedGithubProject {
  readonly remote: string;
  readonly target: GithubRepoTarget;
}

function githubUnavailable(reason: GithubUnavailableReason): IssuesServiceError {
  return { ok: false, code: "GITHUB_UNAVAILABLE", reason };
}

function buildRecentClosedIssuesArgs(nowMs: number): readonly string[] {
  return [
    "issue", "list", "--state", "closed", "--search", `closed:>=${formatClosedSinceSearchDate(nowMs)}`,
    "--limit", ISSUE_LIST_LIMIT, "--json", ISSUE_LIST_JSON_FIELDS,
  ];
}

function buildIssueViewArgs(number: number): readonly string[] {
  return ["issue", "view", String(number), "--json", ISSUE_VIEW_JSON_FIELDS];
}

function firstFailure(results: readonly GithubReadResult[]): GithubUnavailableReason | null {
  for (const res of results) {
    if (!res.ok) return res.reason;
  }
  return null;
}

async function resolveProjectGithubTarget(
  projectResolver: IssuesServiceDeps["projectResolver"],
  projectId: ProjectId,
): Promise<ResolvedGithubProject | null> {
  const remote = await projectResolver.lookupRemoteRepo(projectId);
  if (remote === null) return null;
  const target = parseGithubRemote(remote);
  if (target === null) return null;
  return { remote, target };
}

function collectProjectWorkGroups(
  boardService: IssuesServiceDeps["boardService"],
  projectId: ProjectId,
) {
  const snapshot = boardService.listAgents({ kind: "owner" });
  const project = snapshot.projects.find((entry) => entry.id === projectId);
  return collectProjectWorkGroupsByIssue(project);
}

type RosterLookupResult =
  | { readonly ok: true; readonly roster: WorkGroupRosterDoc }
  | { readonly ok: false; readonly reason: string };

async function readWorkGroupRosterForProject(
  herdrClient: Pick<HerdrClientPort, "getDoc">,
  projectId: ProjectId,
  groupName: string,
): Promise<RosterLookupResult> {
  const validGroupId = WorkGroupDocGroupIdSchema.safeParse(groupName);
  if (!validGroupId.success) return { ok: false, reason: "invalid_group_id" };
  if (herdrClient.getDoc === undefined) return { ok: false, reason: "doc_api_unavailable" };
  try {
    const entry = await herdrClient.getDoc({ name: workGroupRosterDocName(validGroupId.data) });
    if (entry.value === null || entry.value === undefined) return { ok: false, reason: "not_found" };
    const parsed = WorkGroupRosterDocSchema.safeParse(entry.value);
    if (!parsed.success) return { ok: false, reason: "invalid_roster" };
    return parsed.data.projectId === projectId
      ? { ok: true, roster: parsed.data }
      : { ok: false, reason: "project_mismatch" };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : "doc_read_failed" };
  }
}

function buildMemberSelectionMap(roster: WorkGroupRosterDoc): ReadonlyMap<string, AccountSelectionRecordRead> {
  const byId = new Map<string, AccountSelectionRecordRead>();
  for (const member of roster.members) {
    if (member.accountSelection === undefined) continue;
    const parsed = AccountSelectionRecordReadSchema.safeParse(member.accountSelection);
    if (!parsed.success) continue;
    if (member.agentId !== undefined) byId.set(member.agentId, parsed.data);
    byId.set(member.terminalId, parsed.data);
    if (!member.terminalId.includes(":")) {
      byId.set(`${LOCAL_MACHINE_CODE}:${member.terminalId}`, parsed.data);
    }
  }
  return byId;
}

function sanitizeFailureMessage(message: string, code: string): string {
  if (containsEmailLikeText(message) || HOST_PATH_PATTERN.test(message)) {
    return `Account selection failed (${code}).`;
  }
  return message;
}

function extractSelectionFailures(roster: WorkGroupRosterDoc): readonly AccountSelectionFailureRecord[] {
  const out: AccountSelectionFailureRecord[] = [];
  for (const raw of roster.recentSelectionFailures ?? []) {
    const parsed = AccountSelectionFailureRecordSchema.safeParse(raw);
    if (!parsed.success) continue;
    const cleanMessage = sanitizeFailureMessage(parsed.data.message, parsed.data.code);
    out.push(
      cleanMessage === parsed.data.message ? parsed.data : { ...parsed.data, message: cleanMessage },
    );
  }
  return out;
}

async function enrichIssueWorkGroups(
  herdrClient: Pick<HerdrClientPort, "getDoc"> | undefined,
  projectId: ProjectId,
  workGroups: readonly IssueWorkGroup[],
): Promise<readonly IssueWorkGroup[]> {
  if (herdrClient?.getDoc === undefined || workGroups.length === 0) return workGroups;
  return Promise.all(
    workGroups.map(async (group): Promise<IssueWorkGroup> => {
      const lookup = await readWorkGroupRosterForProject(herdrClient, projectId, group.name);
      if (!lookup.ok) return group;
      const selectionByMemberId = buildMemberSelectionMap(lookup.roster);
      const agents: IssueWorkGroupAgent[] = group.agents.map((agent) => {
        const selection = selectionByMemberId.get(agent.id);
        return selection !== undefined ? { ...agent, accountSelection: selection } : agent;
      });
      const failures = extractSelectionFailures(lookup.roster);
      return failures.length > 0
        ? { ...group, agents, recentSelectionFailures: [...failures] }
        : { ...group, agents };
    }),
  );
}

async function executeListIssues(
  deps: IssuesServiceDeps,
  now: () => Date,
  input: ListIssuesInput,
): Promise<IssuesServiceResult<ListIssuesOutput>> {
  const resolved = await resolveProjectGithubTarget(deps.projectResolver, input.projectId);
  if (resolved === null) return githubUnavailable("not_on_github");

  const nowMs = now().getTime();
  const [openRes, closedRes, prsRes] = await Promise.all([
    deps.githubCli.readJson(resolved.remote, OPEN_ISSUES_ARGS),
    deps.githubCli.readJson(resolved.remote, buildRecentClosedIssuesArgs(nowMs)),
    deps.githubCli.readJson(resolved.remote, OPEN_PRS_ARGS),
  ]);
  const failure = firstFailure([openRes, closedRes, prsRes]);
  if (failure !== null) return githubUnavailable(failure);
  if (!openRes.ok || !closedRes.ok || !prsRes.ok) return githubUnavailable("failed");

  const openIssues = parseGhIssueList(openRes.data);
  const closedIssues = parseGhIssueList(closedRes.data);
  const parsedPrs = parseGhOpenPrsByIssue(prsRes.data, resolved.target);
  if (openIssues === null || closedIssues === null || parsedPrs === null) {
    return githubUnavailable("failed");
  }

  const workGroupsByIssue = collectProjectWorkGroups(deps.boardService, input.projectId);
  const issues = mergeUniqueIssues(openIssues, closedIssues);
  const groups = buildIssueGroups({
    issues,
    prsByIssue: parsedPrs.prsByIssue,
    workGroupsByIssue,
    nowMs,
  });
  const truncated =
    openIssues.length >= ISSUES_LIST_MAX_ITEMS ||
    closedIssues.length >= ISSUES_LIST_MAX_ITEMS ||
    parsedPrs.totalCount >= ISSUES_LIST_MAX_ITEMS;
  return { ok: true, output: { projectId: input.projectId, groups, truncated } };
}

async function executeGetIssue(
  deps: IssuesServiceDeps,
  input: GetIssueInput,
): Promise<IssuesServiceResult<GetIssueOutput>> {
  const resolved = await resolveProjectGithubTarget(deps.projectResolver, input.projectId);
  if (resolved === null) return githubUnavailable("not_on_github");

  const [issueRes, prsRes] = await Promise.all([
    deps.githubCli.readJson(resolved.remote, buildIssueViewArgs(input.number)),
    deps.githubCli.readJson(resolved.remote, OPEN_PRS_ARGS),
  ]);
  if (!issueRes.ok) {
    if (issueRes.notFound === true) {
      return { ok: false, code: "ISSUE_NOT_FOUND", projectId: input.projectId, number: input.number };
    }
    return githubUnavailable(issueRes.reason);
  }
  if (!prsRes.ok) return githubUnavailable(prsRes.reason);

  const parsedIssue = parseGhIssueDetail(issueRes.data);
  const parsedPrs = parseGhOpenPrsByIssue(prsRes.data, resolved.target);
  if (parsedIssue === null || parsedPrs === null) return githubUnavailable("failed");

  const workGroupsByIssue = collectProjectWorkGroups(deps.boardService, input.projectId);
  const baseWorkGroups = workGroupsByIssue.get(parsedIssue.number) ?? [];
  const enrichedWorkGroups = await enrichIssueWorkGroups(
    deps.herdrClient,
    input.projectId,
    baseWorkGroups,
  );
  const output = buildIssueDetail(
    parsedIssue,
    parsedPrs.prsByIssue.get(parsedIssue.number) ?? [],
    enrichedWorkGroups,
  );
  return { ok: true, output };
}

export function createIssuesService(deps: IssuesServiceDeps): IssuesService {
  const now = deps.now ?? (() => new Date());
  return {
    listIssues: (input) => executeListIssues(deps, now, input),
    getIssue: (input) => executeGetIssue(deps, input),
  };
}
