import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { extractApiErrorSuffix } from "../github/github-api.ts";
import type { FetchLike, RepoSlug } from "../../quality/stopgap-github.ts";
import type { FlakyIssueRef } from "./ledger-format.ts";

const DEFAULT_API_BASE = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_REDIRECT_HOPS = 3;
const MAX_LIST_PAGES = 20;

const RunDetailsSchema = z.object({
  id: z.number().int().positive(),
  event: z.string(),
  status: z.string().nullable(),
  conclusion: z.string().nullable(),
  head_branch: z.string(),
  head_sha: z.string(),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  pull_requests: z.array(z.object({ number: z.number().int().positive() })).optional(),
});
const RunJobSchema = z.object({ id: z.number().int().positive(), name: z.string(), conclusion: z.string().nullable() });
const RunJobsPageSchema = z.object({ jobs: z.array(RunJobSchema) });
const IssueItemSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  title: z.string(),
  body: z.string().nullable(),
  closed_at: z.string().nullable().optional(),
  pull_request: z.record(z.string(), z.unknown()).optional(),
});
const SearchIssuesResponseSchema = z.object({ items: z.array(IssueItemSchema) });
const IssueCommentSchema = z.object({ id: z.number().int().positive(), body: z.string().nullable() });

export interface LedgerGitHubClient {
  readonly repo: RepoSlug;
  readonly token: string;
  readonly apiBase: string;
  readonly fetchImpl?: FetchLike;
}
export interface WorkflowRunDetails {
  readonly id: number;
  readonly event: string;
  readonly status: string | null;
  readonly conclusion: string | null;
  readonly headBranch: string;
  readonly headSha: string;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
  readonly pullRequestNumbers: readonly number[];
}
interface WorkflowJobSummary {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string | null;
}
interface IssueCommentSummary {
  readonly id: number;
  readonly body: string;
}

export function normalizeApiBase(rawBase: string | undefined): string {
  const base = (rawBase ?? DEFAULT_API_BASE).trim();
  const trimmed = base.endsWith("/") ? base.slice(0, -1) : base;
  return trimmed.length > 0 ? trimmed : DEFAULT_API_BASE;
}

const repoBaseUrl = (client: LedgerGitHubClient): string =>
  `${client.apiBase}/repos/${encodeURIComponent(client.repo.owner)}/${encodeURIComponent(client.repo.repo)}`;

const buildAuthHeaders = (token: string, withJsonBody: boolean): Record<string, string> => ({
  Accept: "application/vnd.github+json",
  Authorization: `Bearer ${token}`,
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "orca-board-flaky-ledger",
  ...(withJsonBody ? { "Content-Type": "application/json" } : {}),
});

async function apiRequest(
  client: LedgerGitHubClient,
  url: string,
  options?: { readonly method?: "GET" | "POST"; readonly body?: unknown },
): Promise<{ readonly status: number; readonly ok: boolean; readonly body: string; readonly headers: Headers }> {
  const fetchFn = client.fetchImpl ?? fetch;
  const hasBody = options?.body !== undefined;
  const response = await fetchFn(url, {
    method: options?.method ?? "GET",
    headers: buildAuthHeaders(client.token, hasBody),
    ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  return { status: response.status, ok: response.ok, body: await response.text(), headers: response.headers };
}

function parseNextLinkUrl(linkHeader: string | null): string | null {
  return linkHeader === null ? null : (/<(?<nextUrl>[^>]+)>;\s*rel="next"/u.exec(linkHeader)?.groups?.["nextUrl"] ?? null);
}

const isRedirectStatus = (status: number): boolean =>
  status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

const isLoopbackHttp = (url: URL, apiBaseUrl: URL): boolean =>
  url.protocol === "http:" &&
  apiBaseUrl.protocol === "http:" &&
  url.origin === apiBaseUrl.origin &&
  (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1");

const escapeSearchPhrase = (raw: string): string => raw.replace(/["\\]/gu, " ").replace(/\s+/gu, " ").trim();

const toFlakyIssueRef = (item: z.infer<typeof IssueItemSchema>): FlakyIssueRef => ({
  number: item.number,
  state: item.state,
  title: item.title,
  body: item.body ?? "",
  closedAt: item.closed_at ?? null,
});

interface PagedBatch<T> {
  readonly rawCount: number;
  readonly items: readonly T[];
}

function resolveSameOriginNextLink(linkHeader: string | null, apiBaseOrigin: string, errorLabel: string): string | null {
  const rawNext = parseNextLinkUrl(linkHeader);
  if (rawNext === null) return null;
  const parsed = new URL(rawNext, `${apiBaseOrigin}/`);
  if (parsed.origin !== apiBaseOrigin) {
    throw new Error(`${errorLabel}：拒绝携带令牌跳转到不同源分页地址（${parsed.origin}）`);
  }
  return parsed.href;
}

async function fetchPaged<T>(
  client: LedgerGitHubClient,
  initialUrl: string,
  errorLabel: string,
  extractBatch: (rawBody: string) => PagedBatch<T>,
): Promise<readonly T[]> {
  const results: T[] = [];
  const apiBaseOrigin = new URL(client.apiBase).origin;
  let nextUrl: string | null = initialUrl;
  for (let page = 0; page < MAX_LIST_PAGES && nextUrl !== null; page += 1) {
    const res = await apiRequest(client, nextUrl);
    if (!res.ok) throw new Error(`${errorLabel}：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`);
    const batch = extractBatch(res.body);
    results.push(...batch.items);
    nextUrl = batch.rawCount < 100 ? null : resolveSameOriginNextLink(res.headers.get("link"), apiBaseOrigin, errorLabel);
  }
  if (nextUrl !== null) {
    throw new Error(`${errorLabel}：分页超过上限（${String(MAX_LIST_PAGES)} 页），已中止避免静默截断`);
  }
  return results;
}

export async function fetchWorkflowRunDetails(client: LedgerGitHubClient, runId: number): Promise<WorkflowRunDetails> {
  const res = await apiRequest(client, `${repoBaseUrl(client)}/actions/runs/${String(runId)}`);
  if (!res.ok) {
    throw new Error(`查询工作流 run ${String(runId)} 失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`);
  }
  const p = parseJson(res.body, RunDetailsSchema);
  return {
    id: p.id, event: p.event, status: p.status, conclusion: p.conclusion,
    headBranch: p.head_branch, headSha: p.head_sha,
    createdAt: p.created_at ?? null, updatedAt: p.updated_at ?? null,
    pullRequestNumbers: (p.pull_requests ?? []).map((pr) => pr.number),
  };
}

export function listWorkflowRunJobs(client: LedgerGitHubClient, runId: number): Promise<readonly WorkflowJobSummary[]> {
  const url = `${repoBaseUrl(client)}/actions/runs/${String(runId)}/jobs?per_page=100&page=1`;
  return fetchPaged(client, url, `列出 run ${String(runId)} 的 job 失败`, (body) => {
    const jobs = parseJson(body, RunJobsPageSchema).jobs;
    return { rawCount: jobs.length, items: jobs };
  });
}

/**
 * 下载 job 纯文本日志：手动跟随 302 跳转，并对跳转后的对象存储地址剥离 Authorization 头。
 */
export async function downloadJobLog(client: LedgerGitHubClient, jobId: number): Promise<string> {
  const fetchFn = client.fetchImpl ?? fetch;
  const apiBaseUrl = new URL(client.apiBase);
  let currentUrl = `${repoBaseUrl(client)}/actions/jobs/${String(jobId)}/logs`;
  let sendAuth = true;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    const headers: Record<string, string> = sendAuth
      ? buildAuthHeaders(client.token, false)
      : { "User-Agent": "orca-board-flaky-ledger" };
    const response = await fetchFn(currentUrl, { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (isRedirectStatus(response.status)) {
      const location = response.headers.get("location");
      if (location === null || location.length === 0) {
        throw new Error(`下载 job ${String(jobId)} 日志收到 ${String(response.status)} 但缺少 Location 头`);
      }
      const targetUrl = new URL(location, currentUrl);
      if (targetUrl.protocol !== "https:" && !isLoopbackHttp(targetUrl, apiBaseUrl)) {
        throw new Error(`下载 job ${String(jobId)} 日志跳转地址协议不安全：${targetUrl.protocol}`);
      }
      currentUrl = targetUrl.href;
      sendAuth = false;
      continue;
    }
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`下载 job ${String(jobId)} 日志失败：HTTP ${String(response.status)}${extractApiErrorSuffix(text)}`);
    }
    return text;
  }
  throw new Error(`下载 job ${String(jobId)} 日志跳转次数超过上限（${String(MAX_REDIRECT_HOPS)}）`);
}

function searchRepoIssues(client: LedgerGitHubClient, query: string): Promise<readonly FlakyIssueRef[]> {
  const url = `${client.apiBase}/search/issues?q=${encodeURIComponent(query)}&per_page=100&page=1`;
  return fetchPaged(client, url, "搜索工单失败", (body) => {
    const rawItems = parseJson(body, SearchIssuesResponseSchema).items;
    return { rawCount: rawItems.length, items: rawItems.filter((item) => item.pull_request === undefined).map(toFlakyIssueRef) };
  });
}

export async function findLedgerIssue(client: LedgerGitHubClient, title: string): Promise<FlakyIssueRef | null> {
  const slug = `${client.repo.owner}/${client.repo.repo}`;
  const matched = await searchRepoIssues(client, `repo:${slug} is:issue in:title "${escapeSearchPhrase(title)}"`);
  const exact = matched.filter((issue) => issue.title === title).sort((a, b) => a.number - b.number);
  return exact.find((issue) => issue.state === "open") ?? exact[0] ?? null;
}

export async function searchMatchingFlakyIssues(
  client: LedgerGitHubClient,
  displayName: string,
  failureKey: string,
): Promise<readonly FlakyIssueRef[]> {
  const slug = `${client.repo.owner}/${client.repo.repo}`;
  const terms = [...new Set([escapeSearchPhrase(displayName), escapeSearchPhrase(failureKey)])];
  const byNumber = new Map<number, FlakyIssueRef>();
  for (const term of terms) {
    if (term.length === 0) continue;
    for (const issue of await searchRepoIssues(client, `repo:${slug} is:issue "${term}"`)) {
      byNumber.set(issue.number, issue);
    }
  }
  return [...byNumber.values()].sort((a, b) => b.number - a.number);
}

export async function createRepoIssue(
  client: LedgerGitHubClient,
  params: { readonly title: string; readonly body: string; readonly labels?: readonly string[] },
): Promise<FlakyIssueRef> {
  const payload = {
    title: params.title, body: params.body,
    ...(params.labels !== undefined && params.labels.length > 0 ? { labels: params.labels } : {}),
  };
  const res = await apiRequest(client, `${repoBaseUrl(client)}/issues`, { method: "POST", body: payload });
  if (!res.ok) throw new Error(`创建工单 "${params.title}" 失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`);
  return toFlakyIssueRef(parseJson(res.body, IssueItemSchema));
}

export function listIssueComments(client: LedgerGitHubClient, issueNumber: number): Promise<readonly IssueCommentSummary[]> {
  const url = `${repoBaseUrl(client)}/issues/${String(issueNumber)}/comments?per_page=100&page=1`;
  return fetchPaged(client, url, `读取工单 #${String(issueNumber)} 评论失败`, (body) => {
    const rawItems = parseJson(body, z.array(IssueCommentSchema));
    return { rawCount: rawItems.length, items: rawItems.map((item) => ({ id: item.id, body: item.body ?? "" })) };
  });
}

export async function createIssueComment(
  client: LedgerGitHubClient,
  issueNumber: number,
  body: string,
): Promise<IssueCommentSummary> {
  const res = await apiRequest(client, `${repoBaseUrl(client)}/issues/${String(issueNumber)}/comments`, {
    method: "POST", body: { body },
  });
  if (!res.ok) {
    throw new Error(`给工单 #${String(issueNumber)} 追加评论失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`);
  }
  const parsed = parseJson(res.body, IssueCommentSchema);
  return { id: parsed.id, body: parsed.body ?? body };
}
