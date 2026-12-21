// #1096 验收测试用（只给 workflows.merge-queue-speed-and-flaky.acceptance.e2e.test.ts 用），不依赖工人要写的模块：
// 1) 本地 node:http 假 GitHub REST API。认的端点（{repo} 即 /repos/example-org/orca-board）：
//    GET  {repo}/actions/runs、{repo}/actions/workflows/{id 或文件名}/runs（event / status / branch / head_sha 筛选，新的在前）
//    GET  {repo}/actions/runs/{id}、{repo}/actions/runs/{id}[/attempts/{n}]/jobs、{repo}/actions/jobs/{id}/logs（302 到纯文本日志）
//    POST {repo}/actions/runs/{id}/cancel（及 force-cancel；已完成的回 409）
//    GET  {repo}/branches[/{name}]、{repo}/git/ref/heads/{name}、{repo}/git/matching-refs/heads/{prefix}、{repo}/git/refs/heads/{name}
//    GET/POST {repo}/issues、GET/PATCH {repo}/issues/{n}、GET/POST {repo}/issues/{n}/comments、PATCH {repo}/issues/comments/{id}、
//    POST {repo}/issues/{n}/labels、GET {repo}/labels/{name}、POST {repo}/labels、GET /search/issues?q=
//    要求 Authorization 带假 token；列表按 per_page（默认 30）/ page 分页并给 Link 头；别的端点回 404 并记进 unknown。
// 2) 异步起子进程黑盒跑 node tools/run-with-ci-env.ts node tools/ci-guards/flaky-ledger/<CLI>（假服务在本进程里应答）。
// 3) 用 git fast-import 一次造出 42 个提交的测试仓库；跑 scan-git --all 时 PATH 最前放一个逐行记调用、再转给真 git 的薄替身。
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { basename, dirname, join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { buildFakeGitHubToken, buildFakeStripeKey } from "../testing/fixtures/guard-runner.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
export const FAKE_REPO = "example-org/orca-board";
const FAKE_TOKEN = "ghs_acceptance_1096_fake_token";
const WEB = `https://github.com/${FAKE_REPO}`;
const WORKFLOW_IDS: Readonly<Record<string, number>> = { ci: 11, secrets: 12, "merge-group-guard": 13 };

interface FakeRun {
  readonly id: number; readonly event: string; status: string; conclusion: string | null; readonly head_branch: string;
  readonly head_sha: string; readonly workflow_id: number; readonly name: string; readonly path: string; readonly created_at: string;
}
interface FakeJob { readonly id: number; readonly run_id: number; readonly name: string; readonly conclusion: string; readonly log: string }
interface FakeComment { readonly id: number; body: string; readonly created_at: string }
export interface FakeIssue {
  readonly number: number; title: string; body: string; state: "open" | "closed"; labels: string[];
  readonly created_at: string; closed_at: string | null; readonly comments: FakeComment[];
}
/** clock：新建 Issue / 评论、改状态时记的时间（测试推进 --now 时同步改）。 */
export interface FakeGitHubState {
  readonly runs: FakeRun[]; readonly jobs: FakeJob[]; readonly branches: Set<string>; readonly issues: FakeIssue[];
  readonly cancelAttempts: number[]; readonly unknown: string[]; nextId: number; clock: string;
}
interface Failing { readonly file: string; readonly name: string }

export const emptyState = (): FakeGitHubState => ({ runs: [], jobs: [], branches: new Set(["main"]), issues: [], cancelAttempts: [], unknown: [], nextId: 1, clock: "2026-12-01T00:00:00.000Z" });

const shaOf = (branch: string): string => /-([0-9a-f]{40})$/u.exec(branch)?.[1] ?? "9".repeat(40);

function fakeRun(id: number, event: string, status: string, branch: string, workflow: string, createdAt: string): FakeRun {
  const common = { id, event, status, head_branch: branch, head_sha: shaOf(branch), name: workflow, created_at: createdAt };
  return { ...common, conclusion: status === "completed" ? "success" : null, workflow_id: WORKFLOW_IDS[workflow] ?? 99, path: `.github/workflows/${workflow}.yml` };
}

const QUEUE = (pr: number, c: string): string => `gh-readonly-queue/main/pr-${String(pr)}-${c.repeat(40)}`;

/** pr-11 分支已删、pr-12 旧分支 b 被新分支 c 取代（ci 与 secrets 各一条）、pr-13 仍在、pr-14 已删且排队中、pr-15 已删但已完成；另有 35 条更新的已完成 PR 运行把它们挤到第 2 页。 */
export function supersededRunsFixture(): FakeGitHubState {
  const s = emptyState();
  const t = (min: number): string => new Date(Date.parse("2026-12-21T08:00:00Z") + min * 60_000).toISOString();
  const mg = (id: number, status: string, branch: string, wf: string, min: number): void => { s.runs.push(fakeRun(id, "merge_group", status, branch, wf, t(min))); };
  mg(501, "in_progress", QUEUE(11, "a"), "ci", 1); mg(502, "queued", QUEUE(12, "b"), "ci", 2); mg(512, "in_progress", QUEUE(12, "b"), "secrets", 2);
  mg(503, "in_progress", QUEUE(12, "c"), "ci", 5); mg(513, "in_progress", QUEUE(12, "c"), "secrets", 5); mg(504, "in_progress", QUEUE(13, "d"), "ci", 3);
  mg(514, "in_progress", QUEUE(13, "d"), "merge-group-guard", 3); mg(508, "queued", QUEUE(14, "e"), "ci", 4); mg(507, "completed", QUEUE(15, "f"), "ci", 0);
  s.runs.push(fakeRun(505, "pull_request", "in_progress", "feat/gone", "ci", t(6)), fakeRun(506, "push", "in_progress", "main", "ci", t(6)));
  s.runs.push(...[...Array(35).keys()].map((k) => fakeRun(900 + k, "pull_request", "completed", `feat/${String(k)}`, "ci", t(10 + k))));
  for (const branch of [QUEUE(12, "b"), QUEUE(12, "c"), QUEUE(13, "d")]) s.branches.add(branch);
  return s;
}

const E = "\u001b";
const dim = (text: string): string => `${E}[2m${text}${E}[22m`;

/** 按真实 GitHub 作业日志的样子写：行首时间戳、vitest 彩色转义码，FAIL 行去色后是「FAIL  integration  <文件> > <套件> > <用例>」。 */
function failedTestLog(stamp: string, failing: Failing): string {
  const parts = failing.name.split(" > ");
  return [
    "##[group]Run pnpm run test --project integration",
    `${E}[31m     ${E}[31m×${E}[31m ${parts.at(-1) ?? ""}${E}[39m${E}[33m 719${dim("ms")}${E}[39m`,
    `${E}[31m⎯⎯⎯⎯⎯⎯⎯${E}[39m${E}[1m${E}[41m Failed Tests 1 ${E}[49m${E}[22m${E}[31m⎯⎯⎯⎯⎯⎯⎯${E}[39m`,
    `${E}[41m${E}[1m FAIL ${E}[22m${E}[49m ${E}[30m${E}[45m integration ${E}[49m${E}[39m ${failing.file}${dim(" > ")}${parts.join(dim(" > "))}`,
    "AssertionError: expected 'flaky' to be 'stable'",
    `${dim(" Test Files ")} ${E}[1m${E}[31m1 failed${E}[39m${E}[22m${dim(" | ")}${E}[1m${E}[32m187 passed${E}[39m${E}[22m`,
    "##[error]Process completed with exit code 1.",
  ].map((line) => `${stamp} ${line}`).join("\n");
}

/** 一次合并队列 ci 失败运行：static 成功、test-integration 失败（日志里有那条 vitest 失败）、check 跟着失败。 */
export function addFailedMergeGroupRun(s: FakeGitHubState, id: number, createdAt: string, failing: Failing): void {
  s.runs.push({ ...fakeRun(id, "merge_group", "completed", `gh-readonly-queue/main/pr-${String(id)}-${"a".repeat(40)}`, "ci", createdAt), conclusion: "failure" });
  const stamp = `${createdAt.slice(0, 19)}.3821402Z`;
  const job = (n: number, name: string, conclusion: string, log: string): FakeJob => ({ id: id * 10 + n, run_id: id, name, conclusion, log: `${log}\n` });
  s.jobs.push(job(1, "static", "success", `${stamp} All static checks passed`), job(2, "test-integration", "failure", failedTestLog(stamp, failing)), job(3, "check", "failure", `${stamp} Upstream job "test-integration" finished with result "failure"`));
}

interface Reply { readonly status: number; readonly json?: unknown; readonly text?: string; readonly headers?: Readonly<Record<string, string>> }
interface Hit { readonly s: FakeGitHubState; readonly m: readonly string[]; readonly query: URLSearchParams; readonly body: string; readonly self: URL }
interface Route { readonly method: string; readonly re: RegExp; readonly handle: (h: Hit) => Reply }
const ok = (json: unknown): Reply => ({ status: 200, json });
const NOT_FOUND: Reply = { status: 404, json: { message: "Not Found" } };

const positive = (raw: string | null, fallback: number): number => (/^[1-9]\d*$/u.test(raw ?? "") ? Number(raw) : fallback);

function paged(h: Hit, items: readonly unknown[], wrap?: (page: readonly unknown[], total: number) => unknown): Reply {
  const perPage = Math.min(positive(h.query.get("per_page"), 30), 100);
  const page = positive(h.query.get("page"), 1);
  const slice = items.slice((page - 1) * perPage, page * perPage);
  const next = new URL(h.self);
  for (const [k, v] of [["page", page + 1], ["per_page", perPage]] as const) next.searchParams.set(k, String(v));
  const headers: Record<string, string> = page * perPage < items.length ? { link: `<${next.href}>; rel="next"` } : {};
  return { status: 200, json: wrap === undefined ? slice : wrap(slice, items.length), headers };
}

const runJson = (r: FakeRun): unknown => ({ ...r, html_url: `${WEB}/actions/runs/${String(r.id)}`, run_attempt: 1, run_number: r.id, updated_at: r.created_at, run_started_at: r.created_at });
const RUN_FILTERS: Readonly<Record<string, (r: FakeRun) => readonly (string | null)[]>> = {
  event: (r) => [r.event], branch: (r) => [r.head_branch], head_sha: (r) => [r.head_sha], status: (r) => [r.status, r.conclusion],
};
const newestFirst = (a: FakeRun, b: FakeRun): number => (a.created_at === b.created_at ? b.id - a.id : b.created_at.localeCompare(a.created_at));
const runMatches = (r: FakeRun, q: URLSearchParams): boolean =>
  Object.entries(RUN_FILTERS).every(([key, values]) => q.get(key) === null || values(r).includes(q.get(key)));

function listRuns(h: Hit, workflow: string | null): Reply {
  const inWorkflow = (r: FakeRun): boolean => workflow === null || String(r.workflow_id) === workflow || r.path.endsWith(`/${workflow}`);
  const hits = h.s.runs.filter((r) => inWorkflow(r) && runMatches(r, h.query)).sort(newestFirst);
  return paged(h, hits.map(runJson), (page, total) => ({ total_count: total, workflow_runs: page }));
}

function cancelRun(h: Hit): Reply {
  h.s.cancelAttempts.push(Number(h.m[1]));
  const run = h.s.runs.find((r) => String(r.id) === h.m[1]);
  if (run === undefined) return NOT_FOUND; else if (run.status === "completed") return { status: 409, json: { message: "Cannot cancel a workflow run that is completed." } };
  Object.assign(run, { status: "completed", conclusion: "cancelled" });
  return { status: 202, json: {} };
}

function listJobs(h: Hit): Reply {
  const jobs = h.s.jobs.filter((j) => String(j.run_id) === h.m[1])
    .map((j) => ({ id: j.id, run_id: j.run_id, name: j.name, status: "completed", conclusion: j.conclusion, steps: [], html_url: `${WEB}/actions/runs/${String(j.run_id)}/job/${String(j.id)}` }));
  return paged(h, jobs, (page, total) => ({ total_count: total, jobs: page }));
}

const jobLog = (h: Hit): Reply => h.s.jobs.filter((j) => String(j.id) === h.m[1]).map((j): Reply => ({ status: 200, text: j.log }))[0] ?? NOT_FOUND;
const refJson = (name: string): unknown => ({ ref: `refs/heads/${name}`, object: { sha: shaOf(name), type: "commit" } });

function gitRef(h: Hit, mode: "exact" | "matching" | "refs"): Reply {
  const name = h.m[1] ?? "";
  const matches = [...h.s.branches].filter((b) => b.startsWith(name)).sort().map(refJson);
  if (mode === "matching") return ok(matches);
  if (h.s.branches.has(name)) return ok(refJson(name));
  return mode === "refs" && matches.length > 0 ? ok(matches) : NOT_FOUND;
}

const issueJson = (i: FakeIssue): unknown => ({
  number: i.number, id: 90_000 + i.number, title: i.title, body: i.body, state: i.state, state_reason: i.state === "closed" ? "completed" : null,
  labels: i.labels.map((name) => ({ name })), comments: i.comments.length, created_at: i.created_at, updated_at: i.created_at,
  closed_at: i.closed_at, html_url: `${WEB}/issues/${String(i.number)}`, user: { login: "github-actions[bot]" },
});
const commentJson = (n: number, c: FakeComment): unknown => ({ ...c, updated_at: c.created_at, html_url: `${WEB}/issues/${String(n)}#issuecomment-${String(c.id)}`, user: { login: "github-actions[bot]" } });
const LabelsSchema = z.array(z.union([z.string(), z.object({ name: z.string() })]));
const IssueBodySchema = z.object({ title: z.string().optional(), body: z.string().nullish(), state: z.enum(["open", "closed"]).optional(), labels: LabelsSchema.optional() });
const CommentBodySchema = z.object({ body: z.string() });
const labelNames = (raw: z.infer<typeof LabelsSchema>): string[] => raw.map((l) => (typeof l === "string" ? l : l.name));

const takeId = (s: FakeGitHubState): number => (s.nextId += 1) - 1;

function createIssue(h: Hit): Reply {
  const b = parseJson(h.body, IssueBodySchema);
  const issue: FakeIssue = { number: takeId(h.s), title: b.title ?? "", body: b.body ?? "", state: "open", labels: labelNames(b.labels ?? []), created_at: h.s.clock, closed_at: null, comments: [] };
  h.s.issues.push(issue);
  return { status: 201, json: issueJson(issue) };
}

function updateIssue(issue: FakeIssue, h: Hit): Reply {
  const b = parseJson(h.body, IssueBodySchema);
  if (b.state !== undefined && b.state !== issue.state) issue.closed_at = b.state === "closed" ? h.s.clock : null;
  Object.assign(issue, { title: b.title ?? issue.title, body: b.body ?? issue.body, state: b.state ?? issue.state });
  issue.labels = b.labels === undefined ? issue.labels : labelNames(b.labels);
  return ok(issueJson(issue));
}

function listIssues(h: Hit): Reply {
  const state = h.query.get("state") ?? "open";
  const labels = (h.query.get("labels") ?? "").split(",").map((l) => l.trim()).filter((l) => l.length > 0);
  const sign = h.query.get("direction") === "asc" ? 1 : -1;
  const hits = h.s.issues.filter((i) => (state === "all" || i.state === state) && labels.every((l) => i.labels.includes(l)));
  return paged(h, [...hits].sort((a, b) => sign * (a.number - b.number)).map(issueJson));
}

const QUALIFIER_RE = /([a-z]+):("[^"]*"|\S+)/gu;

/** 简化版 GitHub 搜索：is: / state: open|closed、label: 精确筛，其余词（含引号短语）在标题加正文里不分大小写子串匹配。 */
function searchIssues(h: Hit): Reply {
  const q = h.query.get("q") ?? "";
  const quals = [...q.matchAll(QUALIFIER_RE)].map((m) => [m[1] ?? "", (m[2] ?? "").replace(/^"|"$/gu, "")] as const);
  const free = [...q.replace(QUALIFIER_RE, " ").matchAll(/"([^"]*)"|(\S+)/gu)].map((m) => (m[1] ?? m[2] ?? "").toLowerCase());
  const state = quals.find(([k, v]) => (k === "is" || k === "state") && (v === "open" || v === "closed"))?.[1];
  const labels = quals.filter(([k]) => k === "label").map(([, v]) => v);
  const fits = (i: FakeIssue): boolean => (state === undefined || i.state === state) && labels.every((l) => i.labels.includes(l));
  const hits = h.s.issues.filter((i) => fits(i) && free.every((w) => `${i.title}\n${i.body}`.toLowerCase().includes(w)));
  return paged(h, hits.map(issueJson), (page, total) => ({ total_count: total, incomplete_results: false, items: page }));
}

function addComment(issue: FakeIssue, h: Hit): Reply {
  const comment = { id: 50_000 + takeId(h.s), body: parseJson(h.body, CommentBodySchema).body, created_at: h.s.clock };
  issue.comments.push(comment);
  return { status: 201, json: commentJson(issue.number, comment) };
}

function editComment(h: Hit): Reply {
  const issue = h.s.issues.find((i) => i.comments.some((c) => String(c.id) === h.m[1]));
  const comment = issue?.comments.find((c) => String(c.id) === h.m[1]);
  if (issue === undefined || comment === undefined) return NOT_FOUND;
  comment.body = parseJson(h.body, CommentBodySchema).body;
  return ok(commentJson(issue.number, comment));
}

function addLabels(issue: FakeIssue, h: Hit): Reply {
  const raw = parseJson(h.body, z.union([LabelsSchema, z.object({ labels: LabelsSchema })]));
  issue.labels = [...new Set([...issue.labels, ...labelNames(Array.isArray(raw) ? raw : raw.labels)])];
  return ok(issue.labels.map((name) => ({ name })));
}

const route = (method: string, pattern: string, handle: (h: Hit) => Reply): Route =>
  ({ method, re: new RegExp(`^${pattern.replace("{repo}", `/repos/${FAKE_REPO}`)}$`, "u"), handle });
const issueRoute = (method: string, tail: string, then: (issue: FakeIssue, h: Hit) => Reply): Route => route(method, `{repo}/issues/(\\d+)${tail}`, (h) => {
  const issue = h.s.issues.find((i) => String(i.number) === h.m[1]);
  return issue === undefined ? NOT_FOUND : then(issue, h);
});

const ROUTES: readonly Route[] = [
  route("GET", "{repo}/actions/runs", (h) => listRuns(h, null)),
  route("GET", "{repo}/actions/workflows/([^/]+)/runs", (h) => listRuns(h, h.m[1] ?? "")),
  route("GET", "{repo}/actions/runs/(\\d+)", (h) => h.s.runs.filter((r) => String(r.id) === h.m[1]).map((r) => ok(runJson(r)))[0] ?? NOT_FOUND),
  route("GET", "{repo}/actions/runs/(\\d+)(?:/attempts/\\d+)?/jobs", listJobs),
  route("GET", "{repo}/actions/jobs/(\\d+)/logs", (h) => (jobLog(h).status === 200 ? { status: 302, headers: { location: `${h.self.origin}/_job-logs/${h.m[1] ?? ""}` } } : NOT_FOUND)),
  route("GET", "/_job-logs/(\\d+)", jobLog),
  route("POST", "{repo}/actions/runs/(\\d+)/(?:force-)?cancel", cancelRun),
  route("GET", "{repo}/branches", (h) => paged(h, [...h.s.branches].sort().map((name) => ({ name, commit: { sha: shaOf(name) } })))),
  route("GET", "{repo}/branches/(.+)", (h) => (h.s.branches.has(h.m[1] ?? "") ? ok({ name: h.m[1], commit: { sha: shaOf(h.m[1] ?? "") } }) : NOT_FOUND)),
  route("GET", "{repo}/git/ref/heads/(.+)", (h) => gitRef(h, "exact")),
  route("GET", "{repo}/git/matching-refs/heads/(.*)", (h) => gitRef(h, "matching")),
  route("GET", "{repo}/git/refs/heads/(.+)", (h) => gitRef(h, "refs")),
  route("GET", "{repo}/issues", listIssues),
  route("POST", "{repo}/issues", createIssue),
  issueRoute("GET", "", (i) => ok(issueJson(i))),
  issueRoute("PATCH", "", updateIssue),
  issueRoute("GET", "/comments", (i, h) => paged(h, i.comments.map((c) => commentJson(i.number, c)))),
  issueRoute("POST", "/comments", addComment),
  issueRoute("POST", "/labels", addLabels),
  route("PATCH", "{repo}/issues/comments/(\\d+)", editComment),
  route("GET", "{repo}/labels/([^/]+)", (h) => ok({ name: h.m[1], color: "0E8A16" })),
  route("POST", "{repo}/labels", (h) => ({ status: 201, json: parseJson(h.body, z.unknown()) })),
  route("GET", "/search/issues", searchIssues),
];

function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  return new Promise((done, fail) => { req.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => { done(Buffer.concat(chunks).toString("utf8")); }).on("error", fail); });
}

function answer(s: FakeGitHubState, method: string, self: URL, auth: string, body: string): Reply {
  const path = decodeURIComponent(self.pathname).replace(/\/+$/u, "");
  if (!path.startsWith("/_job-logs/") && !auth.includes(FAKE_TOKEN)) return { status: 401, json: { message: "Bad credentials" } };
  for (const r of ROUTES.filter((x) => x.method === method)) {
    const m = r.re.exec(path);
    if (m !== null) return r.handle({ s, m: [...m], query: self.searchParams, body, self });
  }
  s.unknown.push(`${method} ${self.pathname}${self.search}`);
  return NOT_FOUND;
}

async function serve(s: FakeGitHubState, req: IncomingMessage, res: ServerResponse, origin: string): Promise<void> {
  const body = await readBody(req);
  const reply = answer(s, req.method ?? "GET", new URL(req.url ?? "/", origin), req.headers.authorization ?? "", body);
  const type = reply.text === undefined ? "application/json; charset=utf-8" : "text/plain; charset=utf-8";
  res.writeHead(reply.status, { ...reply.headers, "content-type": type });
  res.end(reply.text ?? (reply.json === undefined ? "" : JSON.stringify(reply.json)));
}

export interface FakeGitHub { readonly url: string; readonly state: FakeGitHubState; readonly close: () => Promise<void> }

export async function startFakeGitHub(state: FakeGitHubState): Promise<FakeGitHub> {
  let origin = "http://127.0.0.1";
  const server = createServer((req, res) => {
    serve(state, req, res, origin).catch((err: unknown) => { res.writeHead(500).end(JSON.stringify({ message: `假 GitHub 处理请求出错：${String(err)}` })); });
  });
  await new Promise<void>((done) => { server.listen(0, "127.0.0.1", done); });
  const addr = server.address();
  if (addr === null || typeof addr === "string") throw new Error("假 GitHub 服务没拿到端口");
  origin = `http://127.0.0.1:${String(addr.port)}`;
  const close = (): Promise<void> => new Promise<void>((done, fail) => { server.closeAllConnections(); server.close((err) => { if (err === undefined) done(); else fail(err); }); });
  return { url: origin, state, close };
}

export interface CliRun { readonly code: number | null; readonly output: string }

/** 黑盒跑 node tools/run-with-ci-env.ts node tools/ci-guards/flaky-ledger/<cli> <args>，只给 GitHub 的几个环境变量。 */
export function runFlakyLedgerCli(cli: string, args: readonly string[], apiUrl: string): Promise<CliRun> {
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: process.env["HOME"], GITHUB_API_URL: apiUrl, GITHUB_TOKEN: FAKE_TOKEN, GITHUB_REPOSITORY: FAKE_REPO, GITHUB_SERVER_URL: "https://github.com" };
  return new Promise((done, fail) => {
    const argv = ["tools/run-with-ci-env.ts", "node", `tools/ci-guards/flaky-ledger/${cli}`, ...args];
    const child = spawn(process.execPath, argv, { cwd: REPO_ROOT, env, timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", fail);
    child.on("close", (code) => { done({ code, output: Buffer.concat(chunks).toString("utf8") }); });
  });
}

export type HistoryKind = "clean" | "deleted-file" | "commit-message" | "renamed-path";
const CODENAME = "fake-private-codename-xyz99";
const SCAN_CONFIG = `[extend]\nuseDefault = true\n\n[[rules]]\nid = "acceptance-private-codename"\ndescription = "验收用假私人代号"\nregex = '''(?i)\\b${CODENAME}\\b'''\n`;
const GIT_ENV = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
const data = (text: string): string => `data ${String(Buffer.byteLength(text))}\n${text}\n`;
const put = (path: string, text: string): string => `M 100644 inline ${path}\n${data(text)}`;

/** 第 1 个提交加 docs/notes.md，第 10 / 11 个改名再改回，第 20 个加 config/legacy.env、第 21 个删掉；泄露只按 kind 埋一处。 */
function specialOps(i: number, kind: HistoryKind): readonly string[] {
  const moved = kind === "renamed-path" ? `docs/${CODENAME}.md` : "docs/archived-notes.md";
  const legacy = kind === "deleted-file" ? `GITHUB_TOKEN=${buildFakeGitHubToken()}\n` : "GITHUB_TOKEN=placeholder\n";
  const ops: Readonly<Record<number, string>> = { 1: put("docs/notes.md", "# notes\n"), 10: `R docs/notes.md ${moved}\n`, 11: `R ${moved} docs/notes.md\n`, 20: put("config/legacy.env", legacy), 21: "D config/legacy.env\n" };
  return ops[i] === undefined ? [] : [ops[i]];
}

function commitBlock(i: number, kind: HistoryKind): string {
  const who = `Acceptance Bot <> ${String(1_760_000_000 + i * 60)} +0000`;
  const message = kind === "commit-message" && i === 30 ? `chore: rotate ${buildFakeStripeKey()}\n` : `chore: step ${String(i)}\n`;
  const extra = i % 3 === 0 ? [put(`src/part-${String(i)}.txt`, `part ${String(i)}\n`)] : [];
  const ops = [put("src/app.txt", `version ${String(i)}\n`), ...extra, ...specialOps(i, kind)];
  return `commit refs/heads/main\nauthor ${who}\ncommitter ${who}\n${data(message)}${ops.join("")}\n`;
}

function realGitRun(realGit: string, cwd: string, args: readonly string[], input?: string): void {
  const res = spawnSync(realGit, args, { cwd, encoding: "utf8", env: { ...GIT_ENV, HOME: cwd }, ...(input === undefined ? {} : { input }) });
  if (res.status !== 0) throw new Error(`造测试仓库时 git ${args.join(" ")} 失败：${res.stderr}`);
}

/** 在 root 下造一个 42 个提交的仓库（不检出工作区），仓库目录里放一份 .gitleaks.toml（默认规则 + 假私人代号规则）。 */
export function buildHistoryRepo(root: string, realGit: string, kind: HistoryKind): string {
  const repo = join(root, `repo-${kind}`);
  mkdirSync(repo, { recursive: true });
  realGitRun(realGit, repo, ["init", "-q", "-b", "main"]);
  realGitRun(realGit, repo, ["fast-import", "--quiet"], [...Array(42).keys()].map((k) => commitBlock(k + 1, kind)).join(""));
  writeFileSync(join(repo, ".gitleaks.toml"), SCAN_CONFIG);
  return repo;
}

export interface ScanTools { readonly realGit: string; readonly binDir: string; readonly gitleaks: string }
export interface ScanRun { readonly code: number | null; readonly stderr: string; readonly gitCalls: readonly string[] }

/** 在仓库里跑 node tools/guard-shared.ts scan-git --all --config <仓库>/.gitleaks.toml；PATH 最前的 git 替身每被调一次记一行。 */
export function scanAllHistory(repo: string, tools: ScanTools, workDir: string): ScanRun {
  const shimDir = join(workDir, `git-counter-${basename(repo)}`);
  const log = join(shimDir, "calls.log");
  mkdirSync(shimDir, { recursive: true }); writeFileSync(log, "");
  writeFileSync(join(shimDir, "git"), `#!/bin/sh\nprintf '%s' "$*" | /usr/bin/tr '\\n' ' ' >> '${log}'\nprintf '\\n' >> '${log}'\nexec '${tools.realGit}' "$@"\n`);
  chmodSync(join(shimDir, "git"), 0o755);
  const res = spawnSync(process.execPath, [join(REPO_ROOT, "tools/guard-shared.ts"), "scan-git", "--all", "--config", join(repo, ".gitleaks.toml")], {
    cwd: repo, encoding: "utf8", timeout: 60_000, env: { ...GIT_ENV, PATH: `${shimDir}:${tools.binDir}`, HOME: shimDir, ORCA_BOARD_GITLEAKS_BIN: tools.gitleaks },
  });
  const gitCalls = readFileSync(log, "utf8").split("\n").filter((line) => line.length > 0);
  return { code: res.status, stderr: `${res.stderr}${res.error === undefined ? "" : String(res.error)}`, gitCalls };
}
