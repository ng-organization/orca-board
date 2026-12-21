// #1104 验收测试用：本地假 GitHub（REST 工作流运行列表 / 取消接口 + GraphQL 合并队列）与清理 CLI 子进程运行器。
// 只按 GitHub 公开接口的形状应答，不依赖工人尚未写出的内部文件名或函数名：
//   - REST：GET /repos/{owner}/{repo}/actions/runs 认 event、status、branch、head_sha、per_page（上限 100）、page，
//     按 created_at 新到旧排，带 total_count 与 Link 翻页头；GET .../runs/{id}；POST .../runs/{id}/cancel（或 force-cancel）。
//   - GraphQL：repository.mergeQueue(branch).entries(first, after) 翻页，同时给 nodes 与 edges，游标形如 fake-cursor-<序号>。
//   - 令牌不对一律 401。
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const CLI_PATH = "tools/ci-guards/merge-queue-cleanup/cancel-stale-runs.ts";
const OWNER = "example-org";
const REPO = "orca-board";
const FAKE_TOKEN = "acceptance-fake-token-1104";
const RUNS_PATH = `/repos/${OWNER}/${REPO}/actions/runs`;
const CLI_TIMEOUT_MS = 4_000;
const WORKFLOW_FILES = {
  ci: ".github/workflows/ci.yml",
  secrets: ".github/workflows/secrets.yml",
  "merge-group-guard": ".github/workflows/merge-group-guard.yml",
  "merge-queue-cancel-stale": ".github/workflows/merge-queue-cancel-stale.yml",
} as const;

type WorkflowName = keyof typeof WORKFLOW_FILES;
type RunStatus = "queued" | "in_progress" | "waiting" | "pending" | "completed";
export const IN_FLIGHT_STATUSES = ["queued", "in_progress", "waiting", "pending"] as const;
export const MERGE_GROUP_WORKFLOWS = ["ci", "secrets", "merge-group-guard"] as const;

export interface FakeRun {
  readonly id: number;
  readonly headSha: string;
  /** 默认 merge_group。 */
  readonly event?: string;
  /** 默认 in_progress。 */
  readonly status?: RunStatus;
  /** 默认 ci。 */
  readonly workflow?: WorkflowName;
  /** created_at 距应答时刻的秒数，默认 600。 */
  readonly ageSeconds?: number;
  /** merge_group 临时分支所属的目标分支，默认 main。 */
  readonly baseBranch?: string;
}

export interface FakeReply {
  readonly status: number;
  readonly body: unknown;
}

export interface FakeGitHubOptions {
  /** 目标分支 → 合并队列条目的 headCommit.oid（null 表示该条目 headCommit 为空）。 */
  readonly queues: Readonly<Record<string, readonly (string | null)[]>>;
  readonly runs: readonly FakeRun[];
  /** 第 n 次（从 0 起）GraphQL 请求改用这个应答；返回 null 按队列正常应答。 */
  readonly graphqlReply?: (requestIndex: number) => FakeReply | null;
  /** 第 n 次（从 0 起）取消请求回的 HTTP 状态码，默认 202。 */
  readonly cancelStatus?: (cancelIndex: number) => number;
  /** GraphQL 服务路径，默认 /graphql。 */
  readonly graphqlPath?: string;
}

export interface FakeGitHub {
  readonly apiBase: string;
  /** 收到的取消请求对应的 run id，按到达顺序。 */
  readonly cancelled: number[];
  /** 每次 GraphQL 请求解析出的目标分支。 */
  readonly graphqlBranches: string[];
  readonly graphqlBodies: string[];
  readonly authFailures: string[];
}

const GraphqlBodySchema = z.object({
  query: z.string(),
  variables: z.record(z.string(), z.unknown()).nullish(),
});
type GraphqlBody = z.infer<typeof GraphqlBodySchema>;

const openServers = new Set<Server>();

export function fakeSha(tag: string, index: number): string {
  return createHash("sha1").update(`${tag}:${String(index)}`).digest("hex");
}

export function repoArgs(fake: FakeGitHub): string[] {
  return ["--repo", `${OWNER}/${REPO}`, "--api-base", fake.apiBase];
}

export function uniqueSorted(ids: readonly number[]): number[] {
  return [...new Set(ids)].sort((a, b) => a - b);
}

/** 0 到 n-1。 */
export function range(n: number): number[] {
  return [...new Array<number>(n).keys()];
}

/** 摘要里是否有一行同时含关键字和这个独立数字（前后不紧挨其他数字）。 */
export function summaryLineHas(output: string, keyword: RegExp, count: number): boolean {
  const num = new RegExp(`(?<!\\d)${String(count)}(?!\\d)`, "u");
  return output.split(/\r?\n/u).some((line) => keyword.test(line) && num.test(line));
}

function entryNode(oid: string | null, position: number): Record<string, unknown> {
  return {
    id: `MQE_fake_${String(position)}`, position: position + 1, state: "AWAITING_CHECKS", enqueuedAt: "2026-12-20T00:00:00Z",
    headCommit: oid === null ? null : { oid },
    baseCommit: { oid: "0".repeat(40) },
    pullRequest: { number: 4000 + position, headRefOid: fakeSha("pr-head", position) },
  };
}

/** 一页 mergeQueue.entries 的 GraphQL 应答体（offset 是本页第一条在整个队列里的序号）。 */
export function graphqlPageBody(oids: readonly (string | null)[], hasNextPage: boolean, offset = 0, totalCount = oids.length): Record<string, unknown> {
  const nodes = oids.map((oid, i) => entryNode(oid, offset + i));
  const entries = {
    totalCount,
    pageInfo: {
      hasNextPage,
      hasPreviousPage: offset > 0,
      startCursor: nodes.length > 0 ? `fake-cursor-${String(offset + 1)}` : null,
      endCursor: nodes.length > 0 ? `fake-cursor-${String(offset + nodes.length)}` : null,
    },
    nodes,
    edges: nodes.map((node, i) => ({ cursor: `fake-cursor-${String(offset + i + 1)}`, node })),
  };
  const mergeQueue = { id: "MQ_fake", url: `https://github.com/${OWNER}/${REPO}/queue/main`, entries };
  const rateLimit = { cost: 1, limit: 5000, remaining: 4999, resetAt: "2026-12-21T01:00:00Z" };
  return { data: { rateLimit, repository: { id: "R_fake", nameWithOwner: `${OWNER}/${REPO}`, mergeQueue } } };
}

/** 在 query 文本里找 name: "字面值" / name: 数字 / name: $变量（变量再到 variables 里取）。 */
function pickArgument(body: GraphqlBody, name: string): string | undefined {
  const m = new RegExp(`\\b${name}\\s*:\\s*(?:"([^"]*)"|(\\d+)|\\$(\\w+))`, "u").exec(body.query);
  if (m === null) return undefined;
  const literal = m[1] ?? m[2];
  if (literal !== undefined) return literal;
  const value = body.variables?.[m[3] ?? ""];
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

function normalGraphqlReply(state: FakeState, raw: string): FakeReply {
  const body = parseJson(raw, GraphqlBodySchema);
  const branch = pickArgument(body, "branch") ?? "main";
  state.fake.graphqlBranches.push(branch);
  const queue = state.options.queues[branch];
  if (queue === undefined) {
    return { status: 200, body: { data: { repository: { id: "R_fake", mergeQueue: null } } } };
  }
  const first = Math.min(100, Math.max(1, Number(pickArgument(body, "first") ?? "100")));
  const offset = Number(/fake-cursor-(\d+)/u.exec(raw)?.[1] ?? "0");
  const page = queue.slice(offset, offset + first);
  return { status: 200, body: graphqlPageBody(page, offset + first < queue.length, offset, queue.length) };
}

type MutableFake = Omit<FakeGitHub, "apiBase"> & { apiBase: string };

interface FakeState {
  readonly options: FakeGitHubOptions;
  readonly fake: MutableFake;
  graphqlCount: number;
}

function runJson(state: FakeState, run: FakeRun, nowMs: number): Record<string, unknown> {
  const event = run.event ?? "merge_group";
  const status = run.status ?? "in_progress";
  const workflow = run.workflow ?? "ci";
  const created = new Date(nowMs - (run.ageSeconds ?? 600) * 1000).toISOString();
  const headBranch =
    event === "merge_group"
      ? `gh-readonly-queue/${run.baseBranch ?? "main"}/pr-${String(run.id % 997)}-${run.headSha}`
      : `feature/run-${String(run.id)}`;
  const url = `${state.fake.apiBase}${RUNS_PATH}/${String(run.id)}`;
  return {
    id: run.id, node_id: `WFR_fake_${String(run.id)}`, run_number: run.id, run_attempt: 1,
    name: workflow, display_title: `${workflow} #${String(run.id)}`, path: WORKFLOW_FILES[workflow],
    workflow_id: 1000 + Object.keys(WORKFLOW_FILES).indexOf(workflow),
    event, status, conclusion: status === "completed" ? "failure" : null,
    head_branch: headBranch, head_sha: run.headSha,
    created_at: created, updated_at: created, run_started_at: created,
    url, html_url: `https://github.com/${OWNER}/${REPO}/actions/runs/${String(run.id)}`,
    cancel_url: `${url}/cancel`, jobs_url: `${url}/jobs`,
  };
}

function runMatches(query: URLSearchParams, run: Record<string, unknown>): boolean {
  const checks: readonly [string, readonly unknown[]][] = [
    ["event", [run["event"]]],
    ["status", [run["status"], run["conclusion"]]],
    ["branch", [run["head_branch"]]],
    ["head_sha", [run["head_sha"]]],
  ];
  return checks.every(([key, values]) => {
    const wanted = query.get(key);
    return wanted === null || values.includes(wanted);
  });
}

function positiveInt(raw: string | null, fallback: number): number {
  const n = Number(raw ?? "");
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function listRuns(state: FakeState, url: URL, res: ServerResponse): void {
  const nowMs = Date.now();
  const all = state.options.runs
    .map((run) => runJson(state, run, nowMs))
    .filter((run) => runMatches(url.searchParams, run))
    .sort((a, b) => {
      const byCreated = String(b["created_at"]).localeCompare(String(a["created_at"]));
      return byCreated !== 0 ? byCreated : Number(b["id"]) - Number(a["id"]);
    });
  const perPage = Math.min(100, positiveInt(url.searchParams.get("per_page"), 30));
  const page = positiveInt(url.searchParams.get("page"), 1);
  const lastPage = Math.max(1, Math.ceil(all.length / perPage));
  const pageUrl = (n: number): string => {
    const next = new URL(url);
    next.searchParams.set("per_page", String(perPage));
    next.searchParams.set("page", String(n));
    return next.toString();
  };
  const links = page < lastPage ? [`<${pageUrl(page + 1)}>; rel="next"`, `<${pageUrl(lastPage)}>; rel="last"`] : [];
  const body = { total_count: all.length, workflow_runs: all.slice((page - 1) * perPage, page * perPage) };
  send(res, { status: 200, body }, links.length > 0 ? { link: links.join(", ") } : {});
}

function cancelRun(state: FakeState, runId: number, res: ServerResponse): void {
  const status = state.options.cancelStatus?.(state.fake.cancelled.length) ?? 202;
  state.fake.cancelled.push(runId);
  if (!state.options.runs.some((run) => run.id === runId)) {
    send(res, { status: 404, body: { message: "Not Found" } });
    return;
  }
  const message = status === 409 ? "Cannot cancel a workflow run that is completed." : "Server Error";
  send(res, { status, body: status < 300 ? {} : { message } });
}

function send(res: ServerResponse, reply: FakeReply, headers: Readonly<Record<string, string>> = {}): void {
  res.writeHead(reply.status, { "content-type": "application/json; charset=utf-8", ...headers });
  res.end(JSON.stringify(reply.body));
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function handle(state: FakeState, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", state.fake.apiBase);
  const raw = await readBody(req);
  if (!(req.headers.authorization ?? "").includes(FAKE_TOKEN)) {
    state.fake.authFailures.push(`${req.method ?? "?"} ${url.pathname}`);
    send(res, { status: 401, body: { message: "Bad credentials" } });
    return;
  }
  if (req.method === "POST" && url.pathname === (state.options.graphqlPath ?? "/graphql")) {
    state.fake.graphqlBodies.push(raw);
    const index = state.graphqlCount++;
    send(res, state.options.graphqlReply?.(index) ?? normalGraphqlReply(state, raw));
    return;
  }
  if (req.method === "GET" && url.pathname === RUNS_PATH) {
    listRuns(state, url, res);
    return;
  }
  const runMatch = /^\/(\d+)(\/(?:force-)?cancel)?$/u.exec(url.pathname.slice(RUNS_PATH.length));
  const run = state.options.runs.find((r) => r.id === Number(runMatch?.[1]));
  if (url.pathname.startsWith(RUNS_PATH) && runMatch !== null) {
    if (req.method === "POST" && runMatch[2] !== undefined) cancelRun(state, Number(runMatch[1]), res);
    else if (req.method === "GET" && runMatch[2] === undefined && run !== undefined) send(res, { status: 200, body: runJson(state, run, Date.now()) });
    else send(res, { status: 404, body: { message: "Not Found" } });
    return;
  }
  send(res, { status: 404, body: { message: "Not Found" } });
}

export async function startFakeGitHub(options: FakeGitHubOptions): Promise<FakeGitHub> {
  const fake: MutableFake = { apiBase: "", cancelled: [], graphqlBranches: [], graphqlBodies: [], authFailures: [] };
  const state: FakeState = { options, fake, graphqlCount: 0 };
  const server = createServer((req, res) => {
    handle(state, req, res).catch((err: unknown) => {
      send(res, { status: 500, body: { message: `假服务出错：${String(err)}` } });
    });
  });
  openServers.add(server);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      resolveListen();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("假 GitHub 服务没拿到端口");
  fake.apiBase = `http://127.0.0.1:${String(address.port)}`;
  return fake;
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolveClose) => {
    server.closeAllConnections();
    server.close(() => {
      resolveClose();
    });
  });
}

export async function closeFakeGitHubs(): Promise<void> {
  const servers = [...openServers];
  openServers.clear();
  await Promise.all(servers.map(closeServer));
}

export interface CliResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** stdout 与 stderr 合在一起（摘要写到哪一路都认）。 */
  readonly output: string;
}

/** 子进程环境去掉本机与 CI 的 GitHub / 代理相关变量，只放测试给的令牌，保证只连本地假服务。 */
function cliEnv(tokenEnv: "GITHUB_TOKEN" | "GH_TOKEN"): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(?:GITHUB_|GH_|RUNNER_|ACTIONS_)|proxy/iu.test(key)) continue;
    env[key] = value;
  }
  return { ...env, NO_PROXY: "127.0.0.1,localhost", [tokenEnv]: FAKE_TOKEN };
}

/** 真实起子进程跑 node tools/ci-guards/merge-queue-cleanup/cancel-stale-runs.ts，4 秒不结束就杀掉。 */
export function runCli(args: readonly string[], tokenEnv: "GITHUB_TOKEN" | "GH_TOKEN" = "GITHUB_TOKEN"): Promise<CliResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      env: cliEnv(tokenEnv),
      stdio: ["ignore", "pipe", "pipe"],
      timeout: CLI_TIMEOUT_MS,
      killSignal: "SIGKILL",
    });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", rejectRun);
    child.on("close", (code, signal) => {
      resolveRun({ code, signal, output: Buffer.concat(chunks).toString("utf8") });
    });
  });
}
