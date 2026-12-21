// #1105 验收测试用：假 GitHub 的 REST 路由（工单 / 评论 / 标签 / 搜索 / Actions run、job 与日志下载）。
// 日志下载与真 GitHub 一样先回 302，再由不带鉴权的「对象存储」地址给出纯文本日志。
import {
  BOT_LOGIN,
  commentJson,
  issueJson,
  jobJson,
  paginate,
  runJson,
  searchIssues,
  stampNow,
  type FakeGitHubState,
  type FakeIssue,
  type FakeJob,
  type FakeRun,
} from "./flaky-ledger.fake-github-state.integration-helper.ts";

interface RouteContext {
  readonly state: FakeGitHubState;
  readonly url: URL;
  readonly params: readonly string[];
  readonly body: Readonly<Record<string, unknown>>;
}

export interface RouteResult {
  readonly status: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

interface Route {
  readonly method: string;
  readonly pattern: RegExp;
  readonly auth: boolean;
  readonly handle: (ctx: RouteContext) => RouteResult;
}

const R = String.raw`/repos/[^/]+/[^/]+`;
const BLOB_LOG_PREFIX = "/__fake-blob/job-logs/";

const notFound = (): RouteResult => ({ status: 404, json: { message: "Not Found" } });
const unprocessable = (message: string): RouteResult => ({ status: 422, json: { message } });

function listResult(items: readonly unknown[], url: URL): RouteResult {
  const page = paginate(items, url);
  return { status: 200, json: page.items, ...(page.link !== null ? { headers: { link: page.link } } : {}) };
}

function findIssue(ctx: RouteContext): FakeIssue | undefined {
  return ctx.state.issues.find((issue) => issue.number === Number(ctx.params[0]));
}

function labelNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item: unknown): string[] => {
    if (typeof item === "string") return [item];
    if (typeof item === "object" && item !== null && "name" in item && typeof item.name === "string") {
      return [item.name];
    }
    return [];
  });
}

function bodyLabels(body: Readonly<Record<string, unknown>>): string[] {
  return labelNames(Array.isArray(body["labels"]) ? body["labels"] : body["names"]);
}

function listIssues(ctx: RouteContext): RouteResult {
  const stateParam = ctx.url.searchParams.get("state") ?? "open";
  const wanted = (ctx.url.searchParams.get("labels") ?? "").split(",").filter((s) => s.length > 0);
  const since = ctx.url.searchParams.get("since");
  const asc = ctx.url.searchParams.get("direction") === "asc";
  const items = ctx.state.issues
    .filter((issue) => stateParam === "all" || issue.state === stateParam)
    .filter((issue) => wanted.every((label) => issue.labels.includes(label)))
    .filter((issue) => since === null || issue.updatedAt >= since)
    .sort((a, b) => (asc ? a.number - b.number : b.number - a.number))
    .map((issue) => issueJson(ctx.state, issue));
  return listResult(items, ctx.url);
}

function createIssue(ctx: RouteContext): RouteResult {
  const title = ctx.body["title"];
  if (typeof title !== "string" || title.trim().length === 0) return unprocessable("title is required");
  const body = typeof ctx.body["body"] === "string" ? ctx.body["body"] : "";
  const labels = bodyLabels(ctx.body);
  for (const label of labels) ctx.state.labels.add(label);
  const now = stampNow(ctx.state);
  const issue: FakeIssue = {
    number: ctx.state.nextIssueNumber++,
    title, body, state: "open", labels, createdAt: now, updatedAt: now, closedAt: null, author: BOT_LOGIN, comments: [],
  };
  ctx.state.issues.push(issue);
  return { status: 201, json: issueJson(ctx.state, issue) };
}

function updateIssue(ctx: RouteContext): RouteResult {
  const issue = findIssue(ctx);
  if (issue === undefined) return notFound();
  const { title, body, state } = ctx.body;
  if (typeof title === "string") issue.title = title;
  if (typeof body === "string") issue.body = body;
  if (Array.isArray(ctx.body["labels"])) issue.labels = bodyLabels(ctx.body);
  issue.updatedAt = stampNow(ctx.state);
  if ((state === "open" || state === "closed") && state !== issue.state) {
    issue.state = state;
    issue.closedAt = state === "closed" ? issue.updatedAt : null;
  }
  return { status: 200, json: issueJson(ctx.state, issue) };
}

function listComments(ctx: RouteContext): RouteResult {
  const issue = findIssue(ctx);
  if (issue === undefined) return notFound();
  const since = ctx.url.searchParams.get("since");
  const items = issue.comments
    .filter((c) => since === null || c.updatedAt >= since)
    .map((c) => commentJson(ctx.state, issue, c));
  return listResult(items, ctx.url);
}

function createComment(ctx: RouteContext): RouteResult {
  const issue = findIssue(ctx);
  if (issue === undefined) return notFound();
  const body = ctx.body["body"];
  if (typeof body !== "string" || body.length === 0) return unprocessable("body is required");
  const now = stampNow(ctx.state);
  const comment = { id: 70_000 + ctx.state.seq, body, createdAt: now, updatedAt: now, author: BOT_LOGIN };
  issue.comments.push(comment);
  issue.updatedAt = now;
  return { status: 201, json: commentJson(ctx.state, issue, comment) };
}

function editComment(ctx: RouteContext): RouteResult {
  const id = Number(ctx.params[0]);
  const issue = ctx.state.issues.find((i) => i.comments.some((c) => c.id === id));
  const comment = issue?.comments.find((c) => c.id === id);
  if (issue === undefined || comment === undefined) return notFound();
  if (typeof ctx.body["body"] === "string") {
    comment.body = ctx.body["body"];
    comment.updatedAt = stampNow(ctx.state);
  }
  return { status: 200, json: commentJson(ctx.state, issue, comment) };
}

function addIssueLabels(ctx: RouteContext, replace: boolean): RouteResult {
  const issue = findIssue(ctx);
  if (issue === undefined) return notFound();
  const incoming = Array.isArray(ctx.body["labels"]) || Array.isArray(ctx.body["names"]) ? bodyLabels(ctx.body) : [];
  issue.labels = [...new Set([...(replace ? [] : issue.labels), ...incoming])];
  for (const label of incoming) ctx.state.labels.add(label);
  return { status: 200, json: issueJson(ctx.state, issue)["labels"] };
}

function labelJson(name: string): Record<string, unknown> {
  return { id: name.length, name, color: "0e8a16", description: "" };
}

function findRun(ctx: RouteContext): FakeRun | undefined {
  return ctx.state.runs.get(Number(ctx.params[0]));
}

function listRunJobs(ctx: RouteContext): RouteResult {
  const run = findRun(ctx);
  if (run === undefined) return notFound();
  const page = paginate(run.jobs, ctx.url);
  return {
    status: 200,
    json: { total_count: run.jobs.length, jobs: page.items.map((job) => jobJson(ctx.state, run, job)) },
    ...(page.link !== null ? { headers: { link: page.link } } : {}),
  };
}

function findJob(ctx: RouteContext): { readonly run: FakeRun; readonly job: FakeJob } | null {
  const id = Number(ctx.params[0]);
  for (const run of ctx.state.runs.values()) {
    const job = run.jobs.find((j) => j.id === id);
    if (job !== undefined) return { run, job };
  }
  return null;
}

function searchResult(ctx: RouteContext): RouteResult {
  const matched = searchIssues(ctx.state, ctx.url.searchParams.get("q") ?? "");
  const page = paginate(matched, ctx.url);
  return {
    status: 200,
    json: {
      total_count: matched.length,
      incomplete_results: false,
      items: page.items.map((issue) => ({ ...issueJson(ctx.state, issue), score: 1 })),
    },
    ...(page.link !== null ? { headers: { link: page.link } } : {}),
  };
}

function pullJson(ctx: RouteContext): RouteResult {
  const prNumber = Number(ctx.params[0]);
  const run = [...ctx.state.runs.values()].find((r) => r.prNumber === prNumber);
  if (run === undefined) return notFound();
  return {
    status: 200,
    json: {
      number: prNumber, state: "open", title: `PR ${String(prNumber)}`, merged: false,
      html_url: `https://github.com/${ctx.state.repo}/pull/${String(prNumber)}`,
      head: { ref: `feat/pr-${String(prNumber)}`, sha: run.headSha }, base: { ref: "main", sha: run.headSha },
    },
  };
}

const route = (method: string, path: string, handle: Route["handle"], auth = true): Route => ({
  method, pattern: new RegExp(`^${path}$`, "u"), auth, handle,
});

export const ROUTES: readonly Route[] = [
  route("GET", R, (ctx) => ({
    status: 200,
    json: { full_name: ctx.state.repo, default_branch: "main", html_url: `https://github.com/${ctx.state.repo}` },
  })),
  route("GET", `${R}/issues`, listIssues),
  route("POST", `${R}/issues`, createIssue),
  route("GET", `${R}/issues/(\\d+)`, (ctx) => {
    const issue = findIssue(ctx);
    return issue === undefined ? notFound() : { status: 200, json: issueJson(ctx.state, issue) };
  }),
  route("PATCH", `${R}/issues/(\\d+)`, updateIssue),
  route("GET", `${R}/issues/(\\d+)/comments`, listComments),
  route("POST", `${R}/issues/(\\d+)/comments`, createComment),
  route("PATCH", `${R}/issues/comments/(\\d+)`, editComment),
  route("POST", `${R}/issues/(\\d+)/labels`, (ctx) => addIssueLabels(ctx, false)),
  route("PUT", `${R}/issues/(\\d+)/labels`, (ctx) => addIssueLabels(ctx, true)),
  route("GET", `${R}/labels`, (ctx) => listResult([...ctx.state.labels].map(labelJson), ctx.url)),
  route("GET", `${R}/labels/([^/]+)`, (ctx) => {
    const name = decodeURIComponent(ctx.params[0] ?? "");
    return ctx.state.labels.has(name) ? { status: 200, json: labelJson(name) } : notFound();
  }),
  route("POST", `${R}/labels`, (ctx) => {
    const name = typeof ctx.body["name"] === "string" ? ctx.body["name"] : "";
    if (name.length === 0 || ctx.state.labels.has(name)) return unprocessable("label invalid or already_exists");
    ctx.state.labels.add(name);
    return { status: 201, json: labelJson(name) };
  }),
  route("GET", "/search/issues", searchResult),
  route("GET", `${R}/pulls/(\\d+)`, pullJson),
  route("GET", `${R}/actions/runs/(\\d+)(?:/attempts/1)?`, (ctx) => {
    const run = findRun(ctx);
    return run === undefined ? notFound() : { status: 200, json: runJson(ctx.state, run) };
  }),
  route("GET", `${R}/actions/runs/(\\d+)(?:/attempts/1)?/jobs`, listRunJobs),
  route("GET", `${R}/actions/jobs/(\\d+)`, (ctx) => {
    const found = findJob(ctx);
    return found === null ? notFound() : { status: 200, json: jobJson(ctx.state, found.run, found.job) };
  }),
  route("GET", `${R}/actions/jobs/(\\d+)/logs`, (ctx) => {
    const found = findJob(ctx);
    if (found === null) return notFound();
    return { status: 302, headers: { location: `${ctx.state.apiBase}${BLOB_LOG_PREFIX}${String(found.job.id)}.txt` } };
  }),
  route("GET", `${BLOB_LOG_PREFIX}(\\d+)\\.txt`, (ctx) => {
    const found = findJob(ctx);
    return found === null ? notFound() : { status: 200, text: found.job.log };
  }, false),
];
