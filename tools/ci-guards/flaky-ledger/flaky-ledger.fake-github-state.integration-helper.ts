// #1105 验收测试用：假 GitHub 的内存数据（工单、评论、标签、工作流 run、job 与日志），
// 以及按 GitHub REST 文档返回的 JSON 形状、分页和工单搜索。只给本目录的集成测试用。

export const BOT_LOGIN = "github-actions[bot]";
export const HUMAN_LOGIN = "orca-maintainer";

export interface FakeComment {
  readonly id: number;
  body: string;
  readonly createdAt: string;
  updatedAt: string;
  readonly author: string;
}

export interface FakeIssue {
  readonly number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  labels: string[];
  readonly createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  readonly author: string;
  readonly comments: FakeComment[];
}

export interface FakeJob {
  readonly id: number;
  readonly name: string;
  readonly conclusion: "success" | "failure";
  readonly log: string;
}

export interface FakeRun {
  readonly id: number;
  readonly prNumber: number;
  readonly headBranch: string;
  readonly headSha: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly jobs: readonly FakeJob[];
}

export interface FakeGitHubState {
  readonly repo: string;
  apiBase: string;
  nowMs: number;
  seq: number;
  nextIssueNumber: number;
  readonly issues: FakeIssue[];
  readonly runs: Map<number, FakeRun>;
  readonly labels: Set<string>;
  readonly unhandled: string[];
}

export function createFakeGitHubState(repo: string): FakeGitHubState {
  return {
    repo,
    apiBase: "",
    nowMs: Date.parse("2026-01-01T00:00:00.000Z"),
    seq: 0,
    nextIssueNumber: 500,
    issues: [],
    runs: new Map(),
    labels: new Set(["bug", "ready-for-agent", "needs-triage"]),
    unhandled: [],
  };
}

/** 以当前假时钟为准、每次往后错开 1 秒的时间戳，保证同一次运行内写入的先后可分。 */
export function stampNow(state: FakeGitHubState): string {
  state.seq += 1;
  return new Date(state.nowMs + state.seq * 1_000).toISOString();
}

function userJson(login: string): Record<string, unknown> {
  return { login, id: login.length, type: login === BOT_LOGIN ? "Bot" : "User" };
}

export function issueJson(state: FakeGitHubState, issue: FakeIssue): Record<string, unknown> {
  const n = String(issue.number);
  return {
    id: issue.number * 1_000 + 7,
    node_id: `I_fake${n}`,
    number: issue.number,
    title: issue.title,
    body: issue.body,
    state: issue.state,
    state_reason: issue.state === "closed" ? "completed" : null,
    locked: false,
    labels: issue.labels.map((name, idx) => ({ id: idx + 1, name, color: "0e8a16", description: "" })),
    assignees: [],
    comments: issue.comments.length,
    created_at: issue.createdAt,
    updated_at: issue.updatedAt,
    closed_at: issue.closedAt,
    user: userJson(issue.author),
    author_association: "MEMBER",
    html_url: `https://github.com/${state.repo}/issues/${n}`,
    url: `${state.apiBase}/repos/${state.repo}/issues/${n}`,
    repository_url: `${state.apiBase}/repos/${state.repo}`,
  };
}

export function commentJson(
  state: FakeGitHubState,
  issue: FakeIssue,
  comment: FakeComment,
): Record<string, unknown> {
  return {
    id: comment.id,
    node_id: `IC_fake${String(comment.id)}`,
    body: comment.body,
    created_at: comment.createdAt,
    updated_at: comment.updatedAt,
    user: userJson(comment.author),
    author_association: comment.author === BOT_LOGIN ? "NONE" : "MEMBER",
    html_url: `https://github.com/${state.repo}/issues/${String(issue.number)}#issuecomment-${String(comment.id)}`,
    issue_url: `${state.apiBase}/repos/${state.repo}/issues/${String(issue.number)}`,
  };
}

function runHtmlUrl(state: FakeGitHubState, runId: number): string {
  return `https://github.com/${state.repo}/actions/runs/${String(runId)}`;
}

export function runJson(state: FakeGitHubState, run: FakeRun): Record<string, unknown> {
  const api = `${state.apiBase}/repos/${state.repo}/actions/runs/${String(run.id)}`;
  return {
    id: run.id,
    name: "ci",
    display_title: "ci",
    path: ".github/workflows/ci.yml",
    workflow_id: 4242,
    run_number: run.id % 10_000,
    run_attempt: 1,
    event: "merge_group",
    status: "completed",
    conclusion: "failure",
    head_branch: run.headBranch,
    head_sha: run.headSha,
    created_at: run.createdAt,
    run_started_at: run.createdAt,
    updated_at: run.updatedAt,
    html_url: runHtmlUrl(state, run.id),
    url: api,
    jobs_url: `${api}/jobs`,
    logs_url: `${api}/logs`,
    pull_requests: [],
    head_commit: { id: run.headSha, message: "Merge queue commit", timestamp: run.createdAt },
    repository: { full_name: state.repo, html_url: `https://github.com/${state.repo}` },
    head_repository: { full_name: state.repo, html_url: `https://github.com/${state.repo}` },
  };
}

export function jobJson(state: FakeGitHubState, run: FakeRun, job: FakeJob): Record<string, unknown> {
  return {
    id: job.id,
    run_id: run.id,
    run_attempt: 1,
    workflow_name: "ci",
    name: job.name,
    status: "completed",
    conclusion: job.conclusion,
    head_branch: run.headBranch,
    head_sha: run.headSha,
    started_at: run.createdAt,
    completed_at: run.updatedAt,
    html_url: `${runHtmlUrl(state, run.id)}/job/${String(job.id)}`,
    url: `${state.apiBase}/repos/${state.repo}/actions/jobs/${String(job.id)}`,
    labels: ["ubuntu-24.04"],
    steps: [],
  };
}

export interface PageSlice<T> {
  readonly items: readonly T[];
  readonly link: string | null;
}

/** 按 GitHub 规则分页：默认每页 30 条、最多 100 条，带 Link 头的 next / last。 */
export function paginate<T>(items: readonly T[], url: URL): PageSlice<T> {
  const perPageRaw = Number(url.searchParams.get("per_page") ?? "30");
  const perPage = Number.isFinite(perPageRaw) ? Math.min(100, Math.max(1, Math.trunc(perPageRaw))) : 30;
  const pageRaw = Number(url.searchParams.get("page") ?? "1");
  const page = Number.isFinite(pageRaw) ? Math.max(1, Math.trunc(pageRaw)) : 1;
  const last = Math.max(1, Math.ceil(items.length / perPage));
  const slice = items.slice((page - 1) * perPage, page * perPage);
  if (page >= last) return { items: slice, link: null };
  const nextUrl = new URL(url);
  nextUrl.searchParams.set("page", String(page + 1));
  const lastUrl = new URL(url);
  lastUrl.searchParams.set("page", String(last));
  return { items: slice, link: `<${nextUrl.href}>; rel="next", <${lastUrl.href}>; rel="last"` };
}

interface SearchFilters {
  state: "open" | "closed" | null;
  onlyPulls: boolean;
  repoMismatch: boolean;
  scopes: Set<string>;
  readonly labels: string[];
  readonly terms: string[];
}

const SEARCH_TOKEN_RE = /(?<qkey>[a-z]+):"(?<qval>[^"]*)"|"(?<phrase>[^"]*)"|(?<word>\S+)/gu;
const QUALIFIER_RE = /^(?<key>[a-z]+):(?<val>.+)$/u;
const KNOWN_QUALIFIERS: ReadonlySet<string> = new Set([
  "repo", "is", "in", "state", "label", "type", "author", "sort", "order", "created", "updated", "closed", "no",
]);

function applyQualifier(state: FakeGitHubState, filters: SearchFilters, key: string, value: string): void {
  const v = value.toLowerCase();
  if (key === "repo") filters.repoMismatch ||= v !== state.repo.toLowerCase();
  if ((key === "is" || key === "state") && (v === "open" || v === "closed")) filters.state = v;
  if ((key === "is" || key === "type") && (v === "pr" || v === "pull-request")) filters.onlyPulls = true;
  if (key === "in") filters.scopes = new Set(v.split(","));
  if (key === "label") filters.labels.push(value);
}

function parseSearchQuery(state: FakeGitHubState, q: string): SearchFilters {
  const filters: SearchFilters = {
    state: null, onlyPulls: false, repoMismatch: false, scopes: new Set(["title", "body"]), labels: [], terms: [],
  };
  for (const m of q.matchAll(SEARCH_TOKEN_RE)) {
    const g = m.groups ?? {};
    const qualified = g["word"] === undefined ? null : QUALIFIER_RE.exec(g["word"])?.groups;
    if (g["qkey"] !== undefined) {
      applyQualifier(state, filters, g["qkey"], g["qval"] ?? "");
    } else if (g["phrase"] !== undefined) {
      filters.terms.push(g["phrase"]);
    } else if (qualified?.["key"] !== undefined && KNOWN_QUALIFIERS.has(qualified["key"])) {
      applyQualifier(state, filters, qualified["key"], qualified["val"] ?? "");
    } else if (g["word"] !== undefined && !g["word"].startsWith("-")) {
      filters.terms.push(g["word"]);
    }
  }
  return filters;
}

function issueHaystack(issue: FakeIssue, scopes: ReadonlySet<string>): string {
  const parts: string[] = [];
  if (scopes.has("title")) parts.push(issue.title);
  if (scopes.has("body")) parts.push(issue.body);
  if (scopes.has("comments")) parts.push(...issue.comments.map((c) => c.body));
  return parts.join("\n").toLowerCase();
}

/** 近似 GitHub 工单搜索：词与引号短语按不分大小写的子串匹配，认 repo / is / state / in / label 限定。 */
export function searchIssues(state: FakeGitHubState, q: string): readonly FakeIssue[] {
  const filters = parseSearchQuery(state, q);
  if (filters.repoMismatch || filters.onlyPulls) return [];
  return state.issues
    .filter((issue) => filters.state === null || issue.state === filters.state)
    .filter((issue) => filters.labels.every((label) => issue.labels.includes(label)))
    .filter((issue) => {
      const hay = issueHaystack(issue, filters.scopes);
      return filters.terms.every((term) => hay.includes(term.toLowerCase()));
    })
    .sort((a, b) => b.number - a.number);
}
