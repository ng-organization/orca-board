import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, GetIssueOutputSchema, ISSUE_GROUP_KEYS, ListIssuesOutputSchema, parseJson,
  type GetIssueOutput, type ListIssuesOutput,
} from "@orca-board/contract";
import type { BrowserContext, Locator, Page, Route } from "playwright-core";
import { vi } from "vitest";
import { z } from "zod";
import { createScopedBoardContexts, getSharedBoardBrowser, type ScopedBoardContexts } from "./board-browser-test-fixture.ts";
import { fakeHcSource, freshLoginUrl, startBoardServer } from "./board-composer-slash-picker-test-fixture.ts";
import type { RunningServer } from "./index.ts";

// #930 验收测试夹具：真后台 + 预打包看板 + 假 herdr-core（每个项目一个带 GitHub origin 的仓库、一个 AI），共享浏览器。
// 工单列表和详情一律在浏览器里用 context.route 回假数据（不改后台、不碰 GitHub）。项目和单的内容由测试文件给。

/** tokens.css 的 --color-status-waiting-fg（#f3bd63）。 */
export const WAITING_HEX = "#f3bd63";
export const WAITING_RGB = "rgb(243, 189, 99)";

export interface IssueRow {
  readonly number: number;
  readonly title: string;
}

export interface ProjectSpec {
  /** 仓库目录名和 GitHub 仓库名，也是看板上的项目名。 */
  readonly name: string;
  /** 每组的单，按 ISSUE_GROUP_KEYS 的顺序。 */
  readonly groups: readonly (readonly IssueRow[])[];
}

export interface ViewportSpec {
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly touch: boolean;
}

function issueSummary(spec: ProjectSpec, row: IssueRow, closed: boolean): Record<string, unknown> {
  return {
    number: row.number, title: row.title, url: `https://github.com/example-org/${spec.name}/issues/${String(row.number)}`,
    labels: [], updatedAt: "2026-12-18T09:00:00.000Z", closedAt: closed ? "2026-12-17T09:00:00.000Z" : null,
    pullRequests: [], workGroups: [],
  };
}

function listBody(projectId: string, spec: ProjectSpec): ListIssuesOutput {
  const groups = ISSUE_GROUP_KEYS.map((key, gi) => ({
    key, issues: (spec.groups[gi] ?? []).map((row) => issueSummary(spec, row, key === "recently_closed")),
  }));
  return ListIssuesOutputSchema.parse({ projectId, truncated: false, groups });
}

function detailBody(spec: ProjectSpec, issueNumber: number): GetIssueOutput {
  const row = spec.groups.flat().find((item) => item.number === issueNumber) ?? { number: issueNumber, title: "missing sample" };
  return GetIssueOutputSchema.parse({ ...issueSummary(spec, row, false), body: "Issue body for #930 e2e.", comments: [] });
}

const GITHUB_TIMEOUT_BODY = JSON.stringify({
  defined: true, status: 502, code: "GITHUB_UNAVAILABLE", message: "GITHUB_UNAVAILABLE",
  data: { params: { reason: "timeout" }, retryable: true, aiHint: "retry_with_backoff" },
});
const ISSUES_PATH_RE = new RegExp(`^${API_PREFIX}/projects/([^/]+)/issues(?:/(\\d+))?$`, "u");

interface IssuesRouteState {
  readonly specById: ReadonlyMap<string, ProjectSpec>;
  readonly failing: Set<string>;
  readonly calls: Map<string, number>;
}

function answerIssues(route: Route, state: IssuesRouteState): Promise<void> {
  const match = ISSUES_PATH_RE.exec(decodeURIComponent(new URL(route.request().url()).pathname));
  const projectId = match?.[1] ?? "";
  const spec = state.specById.get(projectId);
  const json = (status: number, body: string): Promise<void> => route.fulfill({ status, contentType: "application/json", body });
  if (spec === undefined) return json(404, JSON.stringify({ defined: false, status: 404, code: "NOT_FOUND", message: "NOT_FOUND" }));
  if (match?.[2] !== undefined) return json(200, JSON.stringify(detailBody(spec, Number(match[2]))));
  state.calls.set(spec.name, (state.calls.get(spec.name) ?? 0) + 1);
  if (state.failing.has(spec.name)) return json(502, GITHUB_TIMEOUT_BODY);
  return json(200, JSON.stringify(listBody(projectId, spec)));
}

const T0_MS = Date.parse("2026-12-18T09:00:00.000Z");
const ProjectsSchema = z.object({ projects: z.array(z.object({ id: z.string(), name: z.string(), kind: z.string() })) });

function makeRemoteRepo(rootDir: string, name: string): string {
  const dir = join(rootDir, name);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "remote", "add", "origin", `https://github.com/example-org/${name}.git`], { stdio: "ignore" });
  return dir;
}

function terminalIn(cwd: string, index: number): Record<string, unknown> {
  const ms = T0_MS + index * 1_000;
  const proc = { pid: process.pid, name: "claude", argv: ["claude"], cwd };
  return {
    address: `t${String(index + 1)}`, name: `issues-930-ai-${String(index + 1)}`, labels: {}, parent: null, argv: proc.argv, cwd,
    state: "live", created_ms: ms, status_ms: ms + 60_000, title: "", turn: 1, reported: true, pid: proc.pid,
    status: { state: "idle", app: "claude-code" }, foreground: proc,
  };
}

async function bootIssuesServer(rootDir: string, specs: readonly ProjectSpec[]): Promise<RunningServer> {
  const terminals = specs.map((spec, index) => terminalIn(makeRemoteRepo(rootDir, spec.name), index));
  const hcBin = join(rootDir, "fake-hc-issues-930");
  writeFileSync(hcBin, fakeHcSource(terminals), { encoding: "utf8", mode: 0o755 });
  const convFile = join(rootDir, "sess-issues-930.jsonl");
  const line = { type: "user", timestamp: "2026-12-18T09:00:01.000Z", message: { content: "open the issues page" } };
  writeFileSync(convFile, `${JSON.stringify(line)}\n`, "utf8");
  return startBoardServer(rootDir, { hcBin, convFile, sessionId: "sess-issues-930", hcSession: "isolated-board-issues-collapse-e2e-930" });
}

async function readRemoteProjectIds(server: RunningServer): Promise<ReadonlyMap<string, string>> {
  const res = await fetch(new URL(`${API_PREFIX}/agents`, server.baseUrl), {
    headers: { authorization: `Bearer ${server.ownerToken}`, [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION },
  });
  const { projects } = parseJson(await res.text(), ProjectsSchema);
  return new Map(projects.filter((p) => p.kind === "remote_repo").map((p) => [p.name, p.id]));
}

export interface OpenOptions {
  /** 这些项目的列表请求一律回 502（GitHub 超时），直到 heal。 */
  readonly failing?: readonly ProjectSpec[];
  /** 页面脚本跑之前先跑的脚本（例如让 localStorage 抛错）。 */
  readonly initScript?: string;
}

export interface IssuesWindow {
  readonly page: Page;
  readonly issues: Locator;
  readonly pageErrors: readonly string[];
  /** 手机用 tap（手指），电脑用 click（鼠标）。 */
  readonly press: (target: Locator) => Promise<void>;
  readonly listCalls: (spec: ProjectSpec) => number;
  readonly heal: (spec: ProjectSpec) => void;
  /** 刷新整页，再像人一样回到工单页。 */
  readonly reload: () => Promise<void>;
  readonly close: () => Promise<void>;
}

async function openIssuesPage(page: Page, press: (target: Locator) => Promise<void>): Promise<void> {
  const entry = page.getByTestId("issues-open-button").filter({ visible: true }).first();
  const drawer = page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first();
  await entry.or(drawer).first().waitFor({ state: "visible", timeout: 8_000 });
  if (await entry.isVisible()) {
    await press(entry);
  } else {
    await press(drawer);
    await press(page.getByTestId("mobile-drawer-content").getByTestId("issues-open-button").first());
  }
  await page.getByTestId("sidebar-issues-page").waitFor({ state: "visible" });
}

async function openWindow(
  contexts: ScopedBoardContexts<BrowserContext>, server: RunningServer, state: IssuesRouteState, vp: ViewportSpec,
  initScript: string | undefined,
): Promise<IssuesWindow> {
  const context = await contexts.newContext({ viewport: { width: vp.width, height: vp.height }, hasTouch: vp.touch, locale: "zh-CN" });
  context.setDefaultTimeout(6_000);
  if (initScript !== undefined) await context.addInitScript(initScript);
  await context.route((url) => ISSUES_PATH_RE.test(decodeURIComponent(url.pathname)), (route) => answerIssues(route, state));
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => { pageErrors.push(err.message); });
  const press = (target: Locator): Promise<void> => (vp.touch ? target.tap() : target.click());
  await page.goto(await freshLoginUrl(server));
  await openIssuesPage(page, press);
  return {
    page, issues: page.getByTestId("sidebar-issues-page"), pageErrors, press,
    listCalls: (spec) => state.calls.get(spec.name) ?? 0,
    heal: (spec) => { state.failing.delete(spec.name); },
    reload: async () => { await page.reload(); await openIssuesPage(page, press); },
    close: () => context.close(),
  };
}

export interface CollapseBoard {
  readonly idOf: (spec: ProjectSpec) => string;
  readonly open: (vp: ViewportSpec, options?: OpenOptions) => Promise<IssuesWindow>;
  readonly close: () => Promise<void>;
}

async function waitForRemoteProjects(server: RunningServer, specs: readonly ProjectSpec[]): Promise<ReadonlyMap<string, string>> {
  return vi.waitFor(async () => {
    const found = await readRemoteProjectIds(server);
    const missing = specs.filter((spec) => !found.has(spec.name)).map((spec) => spec.name);
    if (missing.length > 0) throw new Error(`fake board has not resolved remote_repo projects yet: ${missing.join(", ")}`);
    return found;
  }, { timeout: 8_000, interval: 100 });
}

/** 起一次后台（每个 spec 一个 remote_repo 项目）和共享浏览器；每条测试用 open 开自己的窗口。 */
export async function startCollapseBoard(specs: readonly ProjectSpec[]): Promise<CollapseBoard> {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-board-issues-930-")));
  const cleanups: (() => Promise<void>)[] = [() => { rmSync(rootDir, { recursive: true, force: true }); return Promise.resolve(); }];
  const runCleanups = async (): Promise<void> => { for (const cleanup of cleanups) await cleanup(); };
  try {
    const server = await bootIssuesServer(rootDir, specs);
    cleanups.unshift(() => server.stop());
    const ids = await waitForRemoteProjects(server, specs);
    const idOf = (spec: ProjectSpec): string => ids.get(spec.name) ?? `missing:${spec.name}`;
    const specById = new Map(specs.map((spec) => [idOf(spec), spec]));
    const contexts = createScopedBoardContexts(await getSharedBoardBrowser());
    cleanups.unshift(() => contexts.closeAll());
    const open = (vp: ViewportSpec, options?: OpenOptions): Promise<IssuesWindow> => openWindow(contexts, server, {
      specById, failing: new Set(options?.failing?.map((spec) => spec.name)), calls: new Map(),
    }, vp, options?.initScript);
    return { idOf, open, close: runCleanups };
  } catch (err: unknown) {
    await runCleanups();
    throw err;
  }
}
