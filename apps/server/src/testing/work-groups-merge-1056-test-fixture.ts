// #1056 验收测试夹具（#1007 子单 3）：真后台（startServer）+ #805 假 herdr-core + 假 GitHub，全部经 HTTP 调用。
//
// 假 GitHub = 一个可执行的假 `gh`（子进程），接到的参数逐行记进日志，按「剧本」回包：
// - `gh api graphql`：还没有成功的 `gh pr merge` 之前按 beforeMerge 顺序回；成功合过一次之后改按 afterMerge 顺序回；
//   两张表都是最后一条一直重复。回包形状用 #1018 夹具的 graphqlReply（GitHub GraphQL 原字段名）。
// - `gh pr merge`：按 merge 回（默认退出 0）；退出 0 就记为「已合过」。
// - 其他调用一律退出 1。
// 测试中途可以 replan() 换剧本（「已合过」保留，两张表都从头读），用来模拟 GitHub 上 PR 状态变化。
// 后台用 #1018 的真适配器 createGithubMergeAdapter（ghCommand 指向假 gh、退避 sleep 立即返回），
// 经 StartServerOptions.githubMergeAdapter 注入，轮询间隔经 StartServerOptions.mergePollIntervalMs 注入。
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, deriveLocalProjectId, parseJson } from "@orca-board/contract";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import { createGithubMergeAdapter, type GithubMergeAdapter } from "../adapters/github-merge.ts";
import {
  MERGE_PR,
  MERGE_PR_URL,
  MERGE_REMOTE,
  MERGE_REPO_SLUG,
  graphqlReply,
  type PrStateFixture,
  type RollupNode,
  type ScriptedReply,
} from "../adapters/github-merge-fake-gh-test-fixture.ts";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import { startServer, type RunningServer, type StartServerOptions } from "../index.ts";
import { PROJECT_ID, SETTLE, call, inboxEntries, type Harness } from "./work-groups-805-test-fixture.ts";

export const MERGES_DOC = "orca-merges";
export const NEW_LEAD = "m1:t2";

/** 本机覆写：merge_method 一行固定在第 7 行（报错要带 `<source>:7`）。 */
export const OVERRIDE_LINE = 7;
export function mergeToml(mergeMethod?: string): string {
  return [
    "# local orchestration override (#1056)",
    "[merge]",
    "poll_interval_seconds = 1",
    "github_retry_attempts = 2",
    "github_retry_backoff_seconds = 1",
    ...(mergeMethod !== undefined ? [`[projects."${MERGE_REPO_SLUG}"]`, `merge_method = "${mergeMethod}"`] : []),
    "",
  ].join("\n");
}

export interface GhScript {
  readonly beforeMerge: readonly ScriptedReply[];
  readonly afterMerge?: readonly ScriptedReply[];
  readonly merge?: ScriptedReply;
}

export interface FakeGithub {
  readonly command: string;
  replan(script: GhScript): void;
  mergeCalls(): readonly (readonly string[])[];
  graphqlCallCount(): number;
}

const ArgvLineSchema = z.array(z.string());
const cleanups: (() => void | Promise<void>)[] = [];

/** 放进 afterEach（在 #805 的 runCleanups 之前）：停后台、删假 gh 目录。 */
export async function runMergeCleanups(): Promise<void> {
  while (cleanups.length > 0) await cleanups.pop()?.();
}

const FAKE_GH_BODY = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
fs.appendFileSync(path.join(DIR, "argv.jsonl"), JSON.stringify(args) + "\n");
const script = JSON.parse(fs.readFileSync(path.join(DIR, "script.json"), "utf8"));
const progressPath = path.join(DIR, "progress.json");
const saved = fs.existsSync(progressPath) ? JSON.parse(fs.readFileSync(progressPath, "utf8")) : { merged: false, epoch: -1, reads: 0 };
const progress = saved.epoch === script.epoch ? saved : { merged: saved.merged, epoch: script.epoch, reads: 0 };
function pick(list) { return list[Math.min(progress.reads, list.length - 1)]; }
let reply = { exitCode: 1, stderr: "fake gh: unexpected call: " + args.join(" ") + "\n" };
if (args[0] === "api" && args.includes("graphql")) {
  reply = pick(progress.merged && script.afterMerge ? script.afterMerge : script.beforeMerge);
  progress.reads += 1;
} else if (args[0] === "pr" && args[1] === "merge") {
  reply = script.merge || { exitCode: 0 };
  if ((reply.exitCode || 0) === 0) { progress.merged = true; progress.reads = 0; }
}
fs.writeFileSync(progressPath, JSON.stringify(progress));
if (reply.stdout) process.stdout.write(reply.stdout);
if (reply.stderr) process.stderr.write(reply.stderr);
process.exitCode = reply.exitCode || 0;
`;

export function createFakeGithub(script: GhScript): FakeGithub {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "orca-1056-gh-")));
  cleanups.push(() => { rmSync(dir, { recursive: true, force: true }); });
  let epoch = 0;
  const writeScript = (next: GhScript): void => {
    const temp = join(dir, "script.json.tmp");
    writeFileSync(temp, JSON.stringify({ ...next, epoch }), "utf8");
    renameSync(temp, join(dir, "script.json"));
  };
  writeScript(script);
  const command = join(dir, "gh");
  writeFileSync(command, `#!${process.execPath}\nconst DIR = ${JSON.stringify(dir)};\n${FAKE_GH_BODY}`, { encoding: "utf8", mode: 0o755 });
  const calls = (): readonly (readonly string[])[] => {
    let text = "";
    try {
      text = readFileSync(join(dir, "argv.jsonl"), "utf8");
    } catch (err: unknown) {
      if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
    }
    return text.split("\n").filter((line) => line.length > 0).map((line) => parseJson(line, ArgvLineSchema));
  };
  return {
    command,
    replan: (next) => {
      epoch += 1;
      writeScript(next);
    },
    mergeCalls: () => calls().filter((argv) => argv[0] === "pr" && argv[1] === "merge"),
    graphqlCallCount: () => calls().filter((argv) => argv[0] === "api" && argv.includes("graphql")).length,
  };
}

/** #1018 的真适配器：gh 指向假 GitHub，退避 sleep 立即返回。 */
export function adapterFor(github: FakeGithub): GithubMergeAdapter {
  return createGithubMergeAdapter({ ghCommand: github.command, timeoutMs: 4_000, sleep: () => Promise.resolve() });
}

/** 一条 GitHub GraphQL 回包；allowed 只列仓库允许的合入方式时，其余方式改成不允许。 */
export function prState(fixture: PrStateFixture, allowed?: readonly ("rebase" | "squash" | "merge")[]): ScriptedReply {
  const reply = graphqlReply(fixture);
  if (allowed === undefined) return reply;
  const RepoSchema = z.looseObject({ data: z.looseObject({ repository: z.looseObject({}) }) });
  const parsed = parseJson(reply.stdout ?? "", RepoSchema);
  const repository = {
    ...parsed.data.repository,
    rebaseMergeAllowed: allowed.includes("rebase"),
    squashMergeAllowed: allowed.includes("squash"),
    mergeCommitAllowed: allowed.includes("merge"),
  };
  return { ...reply, stdout: JSON.stringify({ ...parsed, data: { ...parsed.data, repository } }) };
}

/** 网页报错：gh 退出 1，stdout 是 HTML，stderr 是 JSON 解析失败。 */
export const HTML_ERROR: ScriptedReply = {
  exitCode: 1,
  stdout: "<!DOCTYPE html><html><head><title>Unicorn! 502</title></head><body>502 Bad Gateway</body></html>\n",
  stderr: "invalid character '<' looking for beginning of value\n",
};

/** 失败检查：名称与链接互不包含，测试分别查名称和链接。 */
export const FAILED_CHECKS = [
  { name: "typecheck-strict", url: `https://github.com/${MERGE_REPO_SLUG}/actions/runs/7001/job/88` },
  { name: "ci/jenkins", url: "https://ci.example.test/jenkins/1056" },
] as const;

const FAILED_ROLLUP: readonly RollupNode[] = [
  { __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: `https://github.com/${MERGE_REPO_SLUG}/actions/runs/7001/job/1` },
  { __typename: "CheckRun", name: FAILED_CHECKS[0].name, status: "COMPLETED", conclusion: "FAILURE", detailsUrl: FAILED_CHECKS[0].url },
  { __typename: "StatusContext", context: FAILED_CHECKS[1].name, state: "FAILURE", targetUrl: FAILED_CHECKS[1].url },
];

const GREEN_ROLLUP: readonly RollupNode[] = [
  { __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: `https://github.com/${MERGE_REPO_SLUG}/actions/runs/7001/job/1` },
];
const PENDING_ROLLUP: readonly RollupNode[] = [
  ...GREEN_ROLLUP,
  { __typename: "CheckRun", name: "e2e", status: "IN_PROGRESS", conclusion: null, detailsUrl: `https://github.com/${MERGE_REPO_SLUG}/actions/runs/7001/job/2` },
];

/** 常用的 PR 状态（要求合并队列的仓库）。 */
export const PR = {
  queueGreen: prState({ requiresMergeQueue: true, rollupState: "SUCCESS", checks: GREEN_ROLLUP }),
  queuePending: prState({ requiresMergeQueue: true, rollupState: "PENDING", checks: PENDING_ROLLUP }),
  inQueue: prState({ requiresMergeQueue: true, isInMergeQueue: true, rollupState: "SUCCESS", checks: GREEN_ROLLUP }),
  autoMergePending: prState({ requiresMergeQueue: true, autoMergeEnabled: true, rollupState: "PENDING", checks: PENDING_ROLLUP }),
  merged: prState({ requiresMergeQueue: true, state: "MERGED", rollupState: "SUCCESS", checks: GREEN_ROLLUP }),
  /** 真被踢出：OPEN、不在队列、没开自动合并、有失败检查。 */
  ejected: prState({ requiresMergeQueue: true, rollupState: "FAILURE", checks: FAILED_ROLLUP }),
} as const;

/** 非合并队列仓库、检查全绿的 PR（allowed 为仓库允许的合入方式）。 */
export function directGreen(allowed?: readonly ("rebase" | "squash" | "merge")[]): ScriptedReply {
  return prState({ requiresMergeQueue: false, rollupState: "SUCCESS", checks: GREEN_ROLLUP }, allowed);
}

/** 测试项目在 GitHub 上：lookupRemoteRepo(PROJECT_ID) 回 github.com/acme/widgets。 */
const RESOLVER: NonNullable<StartServerOptions["projectResolver"]> = {
  resolveProject: (input) => Promise.resolve({
    kind: "local", id: deriveLocalProjectId(input.machineCode, input.cwd), machineCode: input.machineCode, name: "work",
  }),
  lookupRemoteRepo: (projectId) => Promise.resolve(projectId === PROJECT_ID ? MERGE_REMOTE : null),
  clearCache: () => undefined,
};
const NO_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };
let bootCount = 0;

export interface MergeBoot {
  readonly adapter: GithubMergeAdapter;
  readonly toml?: string;
}

/** 起一个后台：每次新数据目录，herdr-core（含 orca-merges 文档）沿用 h.core。 */
export async function bootMerge(h: Harness, opts: MergeBoot): Promise<RunningServer> {
  bootCount += 1;
  const home = join(h.root, `home-1056-${String(bootCount)}`);
  mkdirSync(join(home, "config"), { recursive: true });
  updateOwnerQuoteCache({ cacheDir: join(home, ".cache", "orca-board", "owner-quote"), roots: [] });
  writeFileSync(join(home, "config", "orchestration.toml"), opts.toml ?? mergeToml(), "utf8");
  const base: StartServerOptions = {
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0" }, homeDir: home },
    herdrClient: h.core.client, herdrDispatch: h.core.dispatch, sessionLocator: NO_SESSIONS, boardDistDir: "",
    projectResolver: RESOLVER,
  };
  // #1056 新增的两个注入点：工人在 StartServerOptions 上加 githubMergeAdapter?: GithubMergeAdapter 与 mergePollIntervalMs?: number。
  const options = { ...base, githubMergeAdapter: opts.adapter, mergePollIntervalMs: 25 };
  const server = await startServer(options);
  cleanups.push(() => server.stop());
  return server;
}

export function mergeRequest(server: RunningServer, groupId: string, body: Readonly<Record<string, unknown>> = {}): Promise<ApiResult> {
  return call(server, "POST", `/work-groups/${groupId}/merge`, { pr: MERGE_PR, ...body });
}

/** 发起一次 wait 的合入请求，返回中途掐断连接的开关（模拟发起合入的负责人终端被杀）。 */
export function detachableMerge(server: RunningServer, groupId: string): { readonly cut: () => void; readonly settled: Promise<unknown> } {
  const controller = new AbortController();
  const settled = fetch(`${server.baseUrl}${API_PREFIX}/work-groups/${groupId}/merge`, {
    method: "POST",
    headers: { authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, "content-type": "application/json" },
    body: JSON.stringify({ pr: MERGE_PR, wait: true }),
    signal: controller.signal,
  }).then((res) => res.text(), (err: unknown) => err);
  return { cut: () => { controller.abort(); }, settled };
}

const MergeOutputSchema = z.looseObject({
  status: z.string(),
  prUrl: z.string(),
  failedChecks: z.array(z.looseObject({ name: z.string(), url: z.string().nullish() })),
});
export type MergeOutput = z.infer<typeof MergeOutputSchema>;

export function mergeOutput(res: ApiResult, label: string): MergeOutput {
  expect(res.status, `${label}: HTTP ${String(res.status)}: ${res.text.slice(0, 600)}`).toBe(200);
  return parseJson(res.text, MergeOutputSchema);
}

/** 拒合并：不是 2xx，也不是 401 未登录 / 404 接口不存在。 */
export function expectRefused(res: ApiResult, label: string): void {
  const refused = res.status >= 400 && res.status !== 401 && res.status !== 404;
  expect(refused, `${label}: expected a refusal (not 2xx/401/404), got HTTP ${String(res.status)}: ${res.text.slice(0, 600)}`).toBe(true);
}

type JsonObject = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

function objectsIn(value: unknown): JsonObject[] {
  const nested = Array.isArray(value) ? value : isObject(value) ? Object.values(value) : [];
  return [...(isObject(value) ? [value] : []), ...nested.flatMap(objectsIn)];
}

/** orca-merges 文档里本组、本 PR 的等待任务（不绑文档的外层结构）。 */
export function mergeTasks(h: Harness, groupId: string): JsonObject[] {
  return objectsIn(h.core.readDoc(MERGES_DOC).value).filter((obj) => obj["groupId"] === groupId && obj["prNumber"] === MERGE_PR);
}

export async function expectWaitingTask(h: Harness, groupId: string): Promise<void> {
  await vi.waitFor(() => {
    const statuses = mergeTasks(h, groupId).map((task) => task["status"]);
    expect(statuses, `orca-merges should hold a waiting task for ${groupId}: ${JSON.stringify(h.core.readDoc(MERGES_DOC).value)}`).toContain("waiting");
  }, SETTLE);
}

export function entriesOfKind(h: Harness, groupId: string, kind: "done" | "stuck"): JsonObject[] {
  return inboxEntries(h, groupId).filter((entry) => entry["kind"] === kind);
}

/** 等收件箱出现合入成功的 done 条目（links 带 PR 链接）。 */
export async function expectDoneEntry(h: Harness, groupId: string): Promise<void> {
  await vi.waitFor(() => {
    const done = entriesOfKind(h, groupId, "done");
    expect(done.length, `oin-${groupId} should hold a done entry: ${JSON.stringify(h.core.readDoc(`oin-${groupId}`).value)}`).toBeGreaterThanOrEqual(1);
    expect(done.some((entry) => Array.isArray(entry["links"]) && entry["links"].includes(MERGE_PR_URL)), "done entry links include the PR URL").toBe(true);
  }, SETTLE);
}

/** 等收件箱出现被踢出的 stuck 条目，且条目里明确写了每个失败检查的名称和链接。 */
export async function expectStuckEntry(h: Harness, groupId: string): Promise<void> {
  await vi.waitFor(() => {
    const stuck = entriesOfKind(h, groupId, "stuck");
    expect(stuck.length, `oin-${groupId} should hold a stuck entry: ${JSON.stringify(h.core.readDoc(`oin-${groupId}`).value)}`).toBeGreaterThanOrEqual(1);
    const text = JSON.stringify(stuck);
    for (const check of FAILED_CHECKS) {
      expect(text, `stuck entry names failed check ${check.name}`).toContain(check.name);
      expect(text, `stuck entry links failed check ${check.url}`).toContain(check.url);
    }
  }, SETTLE);
}

/** 负责人换人：新终端上线、旧负责人终端退出，owg-<groupId>.leadTerminalId 改成新终端。 */
export async function handOverLead(h: Harness, groupId: string, oldLead: string, newLead: string): Promise<void> {
  await h.core.addTerminal(newLead);
  await h.core.finish(oldLead);
  const roster = z.record(z.string(), z.unknown()).parse(h.core.readDoc(`owg-${groupId}`).value);
  h.core.writeDocDirect(`owg-${groupId}`, { ...roster, leadTerminalId: newLead });
}
