// 合并测试用的后台：真后台（startServer）+ 假 herdr-core + 假 GitHub，全部经 HTTP 调用。
// 假 GitHub 经 StartServerOptions.githubMergeAdapter 注入，轮询间隔经 StartServerOptions.mergePollIntervalMs 注入。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, deriveLocalProjectId, parseJson } from "@orca-board/contract";
import { updateOwnerQuoteCache } from "@orca-board/leak-scan";
import { expect, vi } from "vitest";
import { z } from "zod";
import type { SessionLocatorPort } from "../adapters/conversation-types.ts";
import type { GithubMergeAdapter } from "../adapters/github-merge.ts";
import { MERGE_PR, MERGE_PR_URL, MERGE_REMOTE, MERGE_REPO_SLUG } from "../adapters/github-merge-fake-gh-test-fixture.ts";
import { api, type ApiResult } from "../device-pairing-test-fixture.ts";
import { startServer, type RunningServer, type StartServerOptions } from "../index.ts";
import { FAILED_CHECKS, adapterFor, createFakeGithub, onMergeCleanup, type FakeGithub, type GhScript } from "./work-group-merge-fake-github-test-fixture.ts";
import { PROJECT_ID, SETTLE, createHarness, inboxEntries, startGroup, type Harness } from "./work-groups-805-test-fixture.ts";

export const MERGES_DOC = "orca-merges";
export const NEW_LEAD = "m1:t2";

/** 本机覆写：merge_method 一行固定在第 7 行（报错要带 `<source>:7`）。 */
export const OVERRIDE_LINE = 7;
export function mergeToml(mergeMethod?: string): string {
  return [
    "# local orchestration override",
    "[merge]",
    "poll_interval_seconds = 1",
    "github_retry_attempts = 2",
    "github_retry_backoff_seconds = 1",
    ...(mergeMethod !== undefined ? [`[projects."${MERGE_REPO_SLUG}"]`, `merge_method = "${mergeMethod}"`] : []),
    "",
  ].join("\n");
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
  const home = join(h.root, `home-merge-${String(bootCount)}`);
  mkdirSync(join(home, "config"), { recursive: true });
  updateOwnerQuoteCache({ cacheDir: join(home, ".cache", "orca-board", "owner-quote"), roots: [] });
  writeFileSync(join(home, "config", "orchestration.toml"), opts.toml ?? mergeToml(), "utf8");
  const server = await startServer({
    configOptions: { env: { ORCA_HOME: home, ORCA_PORT: "0" }, homeDir: home },
    herdrClient: h.core.client, herdrDispatch: h.core.dispatch, sessionLocator: NO_SESSIONS, boardDistDir: "",
    projectResolver: RESOLVER, githubMergeAdapter: opts.adapter, mergePollIntervalMs: 25,
  });
  onMergeCleanup(() => server.stop());
  return server;
}

export interface MergeGroup {
  readonly h: Harness;
  readonly github: FakeGithub;
  readonly server: RunningServer;
  readonly groupId: string;
}

/** 起一整套：假 herdr-core、按 `script` 回包的假 GitHub、后台，再开一个工作组。 */
export async function bootMergeGroup(script: GhScript, toml?: string): Promise<MergeGroup> {
  const h = await createHarness();
  const github = createFakeGithub(script);
  const server = await bootMerge(h, { adapter: adapterFor(github), ...(toml !== undefined ? { toml } : {}) });
  const { groupId } = await startGroup(server);
  return { h, github, server, groupId };
}

export function mergeRequest(
  server: RunningServer,
  groupId: string,
  body: Readonly<Record<string, unknown>> = {},
  token: string = server.ownerToken,
): Promise<ApiResult> {
  return api(server, "POST", `/work-groups/${groupId}/merge`, { token, body: { pr: MERGE_PR, ...body } });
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

/** 拒合并：不是 2xx，也不是 401 未登录 / 404 接口不存在。软断言：不满足也接着往下查，用例照样判红。 */
export function expectRefused(res: ApiResult, label: string): void {
  const refused = res.status >= 400 && res.status !== 401 && res.status !== 404;
  expect.soft(refused, `${label}: expected a refusal (not 2xx/401/404), got HTTP ${String(res.status)}: ${res.text.slice(0, 600)}`).toBe(true);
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
