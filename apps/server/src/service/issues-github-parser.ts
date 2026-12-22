import {
  ISSUE_GROUP_KEYS,
  IsoTimestampSchema,
  type IssueComment,
  type IssueDetail,
  type IssueGroup,
  type IssueGroupKey,
  type IssuePullRequest,
  type IssueSummary,
  type IssueWorkGroup,
  type IssueWorkGroupAgent,
  type ProjectGroup,
} from "@orca-board/contract";
import { z } from "zod";
import type { GithubRepoTarget } from "../adapters/github-cli-rules.ts";

const RECENTLY_CLOSED_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1_000;
const RECENTLY_CLOSED_WINDOW_MS = RECENTLY_CLOSED_DAYS * DAY_MS;
const CLOSED_SEARCH_BUFFER_DAYS = RECENTLY_CLOSED_DAYS + 1;
const ORCA_WORK_GROUP_ISSUE_PATTERN = /^wg-([1-9]\d*)-[a-z0-9]{6}$/u;
const GROUP_ISSUE_SUFFIX_PATTERN = /^.+?-([1-9]\d*)$/u;
const NEEDS_INFO_LABEL = "needs-info";

const GhIssueBaseSchema = z.object({
  number: z.number().int().min(1),
  title: z.string(),
  url: z.url(),
  state: z.enum(["OPEN", "CLOSED"]),
  labels: z.array(z.object({ name: z.string() })).optional().default([]),
  updatedAt: IsoTimestampSchema,
  closedAt: z.string().nullable().optional(),
});

const GhIssueDetailSchema = GhIssueBaseSchema.extend({
  body: z.string().nullable().optional(),
  comments: z
    .array(
      z.object({
        author: z.object({ login: z.string() }).nullable().optional(),
        createdAt: IsoTimestampSchema,
        body: z.string(),
      }),
    )
    .optional()
    .default([]),
});

const GhClosingIssueRefSchema = z.object({
  number: z.number().int().min(1),
  repository: z
    .object({ name: z.string(), owner: z.object({ login: z.string() }) })
    .optional(),
});

const GhOpenPrSchema = z.object({
  number: z.number().int().min(1),
  url: z.url(),
  isDraft: z.boolean(),
  closingIssuesReferences: z.array(GhClosingIssueRefSchema).nullable().optional(),
});

export interface ParsedGhIssue {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly state: "OPEN" | "CLOSED";
  readonly labels: readonly string[];
  readonly updatedAt: string;
  readonly closedAt: string | null;
}

export interface ParsedGhIssueDetail extends ParsedGhIssue {
  readonly body: string;
  readonly comments: readonly IssueComment[];
}

function normalizeClosedAt(raw: string | null | undefined): string | null {
  if (raw === undefined || raw === null || raw.length === 0) return null;
  const parsed = IsoTimestampSchema.safeParse(raw);
  if (!parsed.success) return null;
  const ms = Date.parse(parsed.data);
  return Number.isFinite(ms) && ms > 0 ? parsed.data : null;
}

function toParsedIssue(item: z.infer<typeof GhIssueBaseSchema>): ParsedGhIssue {
  return {
    number: item.number,
    title: item.title,
    url: item.url,
    state: item.state,
    labels: item.labels.map((label) => label.name),
    updatedAt: item.updatedAt,
    closedAt: normalizeClosedAt(item.closedAt),
  };
}

export function formatClosedSinceSearchDate(nowMs: number): string {
  return new Date(nowMs - CLOSED_SEARCH_BUFFER_DAYS * DAY_MS).toISOString().slice(0, 10);
}

export function parseGhIssueList(raw: unknown): ParsedGhIssue[] | null {
  const parsed = z.array(GhIssueBaseSchema).safeParse(raw);
  return parsed.success ? parsed.data.map(toParsedIssue) : null;
}

export function parseGhIssueDetail(raw: unknown): ParsedGhIssueDetail | null {
  const parsed = GhIssueDetailSchema.safeParse(raw);
  if (!parsed.success) return null;
  const comments: IssueComment[] = parsed.data.comments.map((comment) => {
    const login = comment.author?.login.trim() ?? "";
    return {
      author: login.length > 0 ? login : "ghost",
      createdAt: comment.createdAt,
      body: comment.body,
    };
  });
  return { ...toParsedIssue(parsed.data), body: parsed.data.body ?? "", comments };
}

function isSameRepoReference(
  ref: z.infer<typeof GhClosingIssueRefSchema>,
  target: GithubRepoTarget,
): boolean {
  if (ref.repository === undefined) return true;
  return (
    ref.repository.owner.login.toLowerCase() === target.owner &&
    ref.repository.name.toLowerCase() === target.repo
  );
}

export interface ParsedGhOpenPrs {
  readonly prsByIssue: Map<number, IssuePullRequest[]>;
  readonly totalCount: number;
}

export function parseGhOpenPrsByIssue(
  raw: unknown,
  target: GithubRepoTarget,
): ParsedGhOpenPrs | null {
  const parsed = z.array(GhOpenPrSchema).safeParse(raw);
  if (!parsed.success) return null;
  const byIssue = new Map<number, Map<number, IssuePullRequest>>();
  for (const pr of parsed.data) {
    const summary: IssuePullRequest = { number: pr.number, url: pr.url, isDraft: pr.isDraft };
    for (const ref of pr.closingIssuesReferences ?? []) {
      if (!isSameRepoReference(ref, target)) continue;
      const prMap = byIssue.get(ref.number) ?? new Map<number, IssuePullRequest>();
      byIssue.set(ref.number, prMap);
      prMap.set(pr.number, summary);
    }
  }
  const prsByIssue = new Map<number, IssuePullRequest[]>();
  for (const [issueNumber, prMap] of byIssue.entries()) {
    prsByIssue.set(issueNumber, [...prMap.values()].sort((a, b) => a.number - b.number));
  }
  return { prsByIssue, totalCount: parsed.data.length };
}

export function extractIssueNumberFromGroupLabel(groupLabel: string): number | null {
  const digits =
    ORCA_WORK_GROUP_ISSUE_PATTERN.exec(groupLabel)?.[1] ??
    GROUP_ISSUE_SUFFIX_PATTERN.exec(groupLabel)?.[1];
  if (digits === undefined) return null;
  const parsed = Number.parseInt(digits, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function ensureWorkGroupAgents(
  byIssue: Map<number, Map<string, Map<string, IssueWorkGroupAgent>>>,
  issueNumber: number,
  groupLabel: string,
): Map<string, IssueWorkGroupAgent> {
  const groupsForIssue =
    byIssue.get(issueNumber) ?? new Map<string, Map<string, IssueWorkGroupAgent>>();
  byIssue.set(issueNumber, groupsForIssue);
  const agentsMap = groupsForIssue.get(groupLabel) ?? new Map<string, IssueWorkGroupAgent>();
  groupsForIssue.set(groupLabel, agentsMap);
  return agentsMap;
}

export function collectProjectWorkGroupsByIssue(
  project: ProjectGroup | undefined,
): Map<number, IssueWorkGroup[]> {
  if (project === undefined) return new Map();
  const byIssue = new Map<number, Map<string, Map<string, IssueWorkGroupAgent>>>();
  for (const agent of project.agents) {
    const issueNumber =
      agent.groupLabel !== null ? extractIssueNumberFromGroupLabel(agent.groupLabel) : null;
    if (agent.groupLabel === null || issueNumber === null) continue;
    ensureWorkGroupAgents(byIssue, issueNumber, agent.groupLabel).set(agent.id, {
      id: agent.id,
      status: agent.status,
    });
  }
  for (const terminal of project.terminals ?? []) {
    const issueNumber =
      terminal.groupLabel !== null ? extractIssueNumberFromGroupLabel(terminal.groupLabel) : null;
    if (terminal.groupLabel === null || issueNumber === null) continue;
    ensureWorkGroupAgents(byIssue, issueNumber, terminal.groupLabel);
  }
  const result = new Map<number, IssueWorkGroup[]>();
  for (const [issueNumber, groupsForIssue] of byIssue.entries()) {
    const groups: IssueWorkGroup[] = [...groupsForIssue.entries()]
      .sort(([nameA], [nameB]) => nameA.localeCompare(nameB))
      .map(([name, agentsMap]) => ({
        name,
        agents: [...agentsMap.values()].sort((a, b) => a.id.localeCompare(b.id)),
      }));
    result.set(issueNumber, groups);
  }
  return result;
}

export function classifyIssueGroup(params: {
  readonly issue: ParsedGhIssue;
  readonly pullRequests: readonly IssuePullRequest[];
  readonly workGroups: readonly IssueWorkGroup[];
  readonly nowMs: number;
}): IssueGroupKey | null {
  const { issue, pullRequests, workGroups, nowMs } = params;
  if (issue.state === "CLOSED") {
    if (issue.closedAt === null) return null;
    return Date.parse(issue.closedAt) >= nowMs - RECENTLY_CLOSED_WINDOW_MS
      ? "recently_closed"
      : null;
  }
  const hasWaiting = workGroups.some((g) => g.agents.some((a) => a.status === "waiting"));
  if (hasWaiting || issue.labels.includes(NEEDS_INFO_LABEL)) return "waiting_on_owner";
  if (pullRequests.length > 0) return "pr_open";
  if (workGroups.length > 0) return "in_progress";
  return "not_started";
}

function compareByTimeDescThenNumberDesc(
  aTime: string | null,
  bTime: string | null,
  aNum: number,
  bNum: number,
): number {
  const msA = aTime !== null ? Date.parse(aTime) : 0;
  const msB = bTime !== null ? Date.parse(bTime) : 0;
  return msA !== msB ? msB - msA : bNum - aNum;
}

function buildIssueSummary(
  issue: ParsedGhIssue,
  pullRequests: readonly IssuePullRequest[],
  workGroups: readonly IssueWorkGroup[],
): IssueSummary {
  return {
    number: issue.number,
    title: issue.title,
    url: issue.url,
    labels: [...issue.labels],
    updatedAt: issue.updatedAt,
    closedAt: issue.closedAt,
    pullRequests: [...pullRequests],
    workGroups: [...workGroups],
  };
}

export function buildIssueDetail(
  issue: ParsedGhIssueDetail,
  pullRequests: readonly IssuePullRequest[],
  workGroups: readonly IssueWorkGroup[],
): IssueDetail {
  return {
    ...buildIssueSummary(issue, pullRequests, workGroups),
    body: issue.body,
    comments: [...issue.comments],
  };
}

export function mergeUniqueIssues(
  openIssues: readonly ParsedGhIssue[],
  closedIssues: readonly ParsedGhIssue[],
): ParsedGhIssue[] {
  const byNumber = new Map<number, ParsedGhIssue>();
  for (const issue of openIssues) byNumber.set(issue.number, issue);
  for (const issue of closedIssues) {
    const existing = byNumber.get(issue.number);
    if (existing === undefined || Date.parse(issue.updatedAt) >= Date.parse(existing.updatedAt)) {
      byNumber.set(issue.number, issue);
    }
  }
  return [...byNumber.values()];
}

export function buildIssueGroups(params: {
  readonly issues: readonly ParsedGhIssue[];
  readonly prsByIssue: ReadonlyMap<number, readonly IssuePullRequest[]>;
  readonly workGroupsByIssue: ReadonlyMap<number, readonly IssueWorkGroup[]>;
  readonly nowMs: number;
}): IssueGroup[] {
  const buckets = new Map<IssueGroupKey, IssueSummary[]>(ISSUE_GROUP_KEYS.map((key) => [key, []]));
  for (const issue of params.issues) {
    const pullRequests = params.prsByIssue.get(issue.number) ?? [];
    const workGroups = params.workGroupsByIssue.get(issue.number) ?? [];
    const groupKey = classifyIssueGroup({ issue, pullRequests, workGroups, nowMs: params.nowMs });
    if (groupKey === null) continue;
    buckets.get(groupKey)?.push(buildIssueSummary(issue, pullRequests, workGroups));
  }
  return ISSUE_GROUP_KEYS.map((key) => {
    const items = buckets.get(key) ?? [];
    items.sort((a, b) =>
      key === "recently_closed"
        ? compareByTimeDescThenNumberDesc(a.closedAt, b.closedAt, a.number, b.number)
        : compareByTimeDescThenNumberDesc(a.updatedAt, b.updatedAt, a.number, b.number),
    );
    return { key, issues: items };
  });
}
