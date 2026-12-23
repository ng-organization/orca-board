// #1125 验收夹具（看板展示：最近一次动静、在等什么、异常置顶）。
// 真后台 startServer + 预打包看板 + 共享浏览器（withBoardTools）；herdr-core 用 #1124 的内存假核心 SceneCore
// （共享文档里放工作组名册与 orca-merges 里 3 小时前入队的等待任务），假 GitHub 用 #1056 的假 gh（回「在合并队列第 2 位」）。
// 后台时钟由测试拨：起服务时在 NOW-5 分钟，NOW-3 分钟给两位负责人和 A-正常工人各推一次活动文字变化，之后停在 NOW 后 20 秒。
// 看板按接口里的服务端时间校正，但它的当前时间会比服务端略早几百毫秒，按整分钟取整时「3 分钟」会掉成「2 分钟」；
// 停在 NOW 后 20 秒，行上的相对时间在测试跑完前都稳定落在整分钟上（3 分钟、3 小时、30 分钟）。
// 场景（同一个项目，全部是 AI）：
//   t1 负责：合并队列排查（v2）  处理中 3 小时，3 分钟前有动静，等合并 PR #42（第 2 位，3 小时前入队）
//   t2 负责：接口压缩（Phase 2）  处理中 2 小时，3 分钟前有动静，等 2 个手下（t3、t4 是它派出的子终端）
//   t5 等批准：发布脚本（release） 卡在批准框
//   t6 Z-停住工人                 处理中，30 分钟没动静（默认 stallMinutes 20）
//   t7 X-额度满工人（Claude）      额度用完
//   t8 Y-做完工人（待接手）         工作组成员，完成后 45 分钟没人接手
//   t9 A-正常工人                 处理中 3 小时，3 分钟前有动静
// 页面只按外面看得见的东西读：左栏（手机上是抽屉）里每行 [role="treeitem"][data-terminal-id] 的可见文字、DOM 顺序、
// 选中状态、整行范围内的底色 / 边框 / 阴影，以及有没有横向溢出；不认新组件的类名。
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, parseJson, type ProjectSummary } from "@orca-board/contract";
import type { Locator, Page } from "playwright-core";
import { expect, vi } from "vitest";
import { z } from "zod";
import { loadServerConfig } from "../adapters/config.ts";
import {
  HEAD_SHA, MERGE_PR, MERGE_PR_URL, MERGE_REMOTE, MERGE_REPO_SLUG, graphqlReply, type ScriptedReply,
} from "../adapters/github-merge-fake-gh-test-fixture.ts";
import type { HerdrStatus, HerdrTerminal } from "../adapters/herdr-types.ts";
import { bootWithBoardClock } from "../board-browser-test-fixture.ts";
import { startServer, type RunningServer, type SessionLocatorPort, type StartServerOptions } from "../index.ts";
import { loadServerOrchestrationConfig } from "../server-bootstrap.ts";
import { GROUP, MIN, NOW, REPO_PROJECT_ID, SceneCore, field, iso, plantGroup, terminal } from "../service/board-activity-1124-test-fixture.ts";
import { withBoardTools } from "./project-other-group-board-test-fixture.ts";
import { adapterFor, createFakeGithub, runMergeCleanups } from "./work-groups-merge-1056-test-fixture.ts";

export const ROWS = {
  mergeLead: "m1:t1", teamLead: "m1:t2", workerA: "m1:t3", workerB: "m1:t4", approval: "m1:t5",
  stalled: "m1:t6", quota: "m1:t7", doneIdle: "m1:t8", normal: "m1:t9",
} as const;
export type RowKey = keyof typeof ROWS;

/** 每个 AI 的名字（由测试文件给：真实中英混排、全角标点、长名字）。 */
export type SceneNames = Readonly<Record<RowKey, string>>;

type BoardView = "desktop" | "phone";
export type BoardLocale = "zh-CN" | "en";
const DESKTOP = { width: 1280, height: 800 } as const;
const PHONE = { width: 390, height: 844 } as const;

const working = (msg: string): HerdrStatus => ({ state: "working", app: "claude-code", msg });

function sceneTerminals(names: SceneNames): HerdrTerminal[] {
  return [
    terminal("t1", { name: names.mergeLead, status: working("Watching the merge queue"), status_ms: NOW - 180 * MIN }),
    terminal("t2", { name: names.teamLead, status: working("Coordinating workers"), status_ms: NOW - 120 * MIN }),
    terminal("t3", { name: names.workerA, parent: "t2", status: working("Editing files"), status_ms: NOW - 2 * MIN }),
    terminal("t4", { name: names.workerB, parent: "t2", status: working("Writing docs"), status_ms: NOW - 2 * MIN }),
    terminal("t5", {
      name: names.approval, status_ms: NOW - 8 * MIN,
      status: { state: "blocked", app: "claude-code", kind: "permission", msg: "Allow Bash(pnpm release)?" },
    }),
    terminal("t6", { name: names.stalled, created_ms: NOW - 60 * MIN, status: working("Running tests"), status_ms: NOW - 30 * MIN }),
    terminal("t7", {
      name: names.quota, status_ms: NOW - 4 * MIN,
      status: { state: "error", app: "claude-code", msg: "Claude usage limit reached. Your limit will reset at 5pm." },
    }),
    terminal("t8", { name: names.doneIdle, created_ms: NOW - 90 * MIN, status: { state: "idle", app: "claude-code" }, status_ms: NOW - 45 * MIN }),
    terminal("t9", { name: names.normal, status: working("Reading files"), status_ms: NOW - 180 * MIN }),
  ];
}

const MERGE_TASK = {
  id: `merge:${GROUP}#${String(MERGE_PR)}`, groupId: GROUP, projectId: REPO_PROJECT_ID, remote: MERGE_REMOTE,
  repoSlug: MERGE_REPO_SLUG, prNumber: MERGE_PR, prUrl: MERGE_PR_URL, headCommit: HEAD_SHA, method: "merge_queue",
  enqueuedAt: iso(NOW - 180 * MIN), deadlineAt: iso(NOW + 20 * 60 * MIN), status: "waiting", failedChecks: [],
} as const;

/** GitHub 回包：PR 在合并队列里排第 `position` 位（GraphQL 原字段 mergeQueueEntry.position）。 */
function inQueueAt(position: number): ScriptedReply {
  const reply = graphqlReply({ requiresMergeQueue: true, isInMergeQueue: true, rollupState: "SUCCESS" });
  return { ...reply, stdout: (reply.stdout ?? "").replace('"position":1', `"position":${String(position)}`) };
}

const RESOLVER: NonNullable<StartServerOptions["projectResolver"]> = {
  resolveProject: (): Promise<ProjectSummary> => Promise.resolve({ kind: "remote_repo", id: REPO_PROJECT_ID, machineCode: null, name: "widgets" }),
  lookupRemoteRepo: (projectId) => Promise.resolve(projectId === REPO_PROJECT_ID ? MERGE_REMOTE : null),
  clearCache: () => undefined,
};
const NO_SESSIONS: SessionLocatorPort = { locate: () => Promise.resolve({ kind: "empty" }) };

const AgentJsonSchema = z.looseObject({ terminalId: z.string() });
const AgentsJsonSchema = z.looseObject({ projects: z.array(z.looseObject({ agents: z.array(AgentJsonSchema) })) });

async function listAgentsJson(server: RunningServer): Promise<ReadonlyMap<string, Readonly<Record<string, unknown>>>> {
  const res = await fetch(`${server.baseUrl}${API_PREFIX}/agents`, {
    headers: { [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${server.ownerToken}` },
  });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`GET ${API_PREFIX}/agents failed with ${String(res.status)}: ${text.slice(0, 300)}`);
  return new Map(parseJson(text, AgentsJsonSchema).projects.flatMap((p) => p.agents).map((a) => [a.terminalId, a]));
}

/** #1124 后台给的前置数据：看板要展示的等待对象、异常与最近动静时间。 */
function sceneFacts(agents: ReadonlyMap<string, Readonly<Record<string, unknown>>>): Record<string, unknown> {
  const get = (key: RowKey, name: string): unknown => agents.get(ROWS[key])?.[name] ?? null;
  const kind = (key: RowKey, name: string): unknown => field(get(key, name), "kind") ?? null;
  return {
    mergeLead: [kind("mergeLead", "waitingOn"), field(get("mergeLead", "waitingOn"), "prNumber"), field(get("mergeLead", "waitingOn"), "position"), kind("mergeLead", "anomaly")],
    teamLead: [kind("teamLead", "waitingOn"), field(get("teamLead", "waitingOn"), "count"), kind("teamLead", "anomaly")],
    anomalies: [kind("approval", "anomaly"), kind("stalled", "anomaly"), kind("quota", "anomaly"), kind("doneIdle", "anomaly")],
    normal: [get("normal", "lastActivityAt"), get("normal", "statusSince"), kind("normal", "anomaly")],
  };
}

const EXPECTED_SCENE = {
  mergeLead: ["merge_queue", MERGE_PR, 2, null],
  teamLead: ["children", 2, null],
  anomalies: ["approval_stuck", "stalled", "quota_exhausted", "done_idle"],
  normal: [iso(NOW - 3 * MIN), iso(NOW - 180 * MIN), null],
};

const CLOCK_LEAD_MS = 20_000;

interface ActivityScene {
  readonly server: RunningServer;
  readonly close: () => Promise<void>;
}

async function bootActivityScene(distDir: string, names: SceneNames): Promise<ActivityScene> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orca-1125-")));
  const core = new SceneCore(sceneTerminals(names));
  core.clock.nowMs = NOW - 5 * MIN;
  const configOptions = {
    env: { ORCA_HOME: join(root, "orca-home"), ORCA_PORT: "0", XDG_RUNTIME_DIR: join(root, "xdg-run"), XDG_DATA_HOME: join(root, "xdg-data") },
    homeDir: join(root, "home"),
  };
  const orchestration = await loadServerOrchestrationConfig(loadServerConfig(configOptions), { configOptions });
  plantGroup(core, orchestration.version, ["t8"], [MERGE_TASK]);
  const github = createFakeGithub({ beforeMerge: [inQueueAt(2)] });
  let server: RunningServer | null = null;
  const close = async (): Promise<void> => {
    if (server !== null) await server.stop();
    await runMergeCleanups();
    rmSync(root, { recursive: true, force: true });
  };
  try {
    server = await bootWithBoardClock((now) => startServer({
      boardDistDir: distDir, now, configOptions, herdrClient: core.client, herdrDispatch: core.base.dispatch,
      projectResolver: RESOLVER, sessionLocator: NO_SESSIONS, githubMergeAdapter: adapterFor(github), mergePollIntervalMs: 200,
    }), () => new Date(core.clock.nowMs));
    core.clock.nowMs = NOW - 3 * MIN;
    await core.setStatus("t1", working("Rebasing onto main"));
    await core.setStatus("t2", working("Reviewing worker reports"));
    await core.setStatus("t9", working("Running the unit tests"));
    core.clock.nowMs = NOW + CLOCK_LEAD_MS;
    const live = server;
    await vi.waitFor(async () => {
      expect(sceneFacts(await listAgentsJson(live)), "#1124 backend preconditions (waitingOn / anomaly / lastActivityAt)").toEqual(EXPECTED_SCENE);
    }, { timeout: 10_000, interval: 100 });
    return { server: live, close };
  } catch (err: unknown) {
    await close();
    throw err;
  }
}

export interface ActivityBoard {
  readonly server: RunningServer;
  /** 登录后的看板：desktop 为 1280×800 鼠标；phone 为 390×844、hasTouch。 */
  readonly open: (view: BoardView, locale: BoardLocale) => Promise<Page>;
}

/** 每个测试一套新后台 + 新场景（AI 名字用 `names`）；body 结束后停后台、删临时目录。 */
export async function withActivityBoard(names: SceneNames, body: (board: ActivityBoard) => Promise<void>): Promise<void> {
  await withBoardTools(async (tools) => {
    const scene = await bootActivityScene(tools.distDir, names);
    try {
      await body({
        server: scene.server,
        open: (view, locale) => tools.openBoard(scene.server, locale, view === "phone" ? { viewport: PHONE, hasTouch: true } : { viewport: DESKTOP }),
      });
    } finally {
      await scene.close();
    }
  });
}

const PROJECT_TOGGLES = '[data-testid^="project-row-"] [aria-expanded="false"]';

async function expandProjects(scope: Locator, act: (target: Locator) => Promise<void>): Promise<void> {
  await scope.locator('[data-testid^="project-row-"]').filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  for (let round = 0; round < 16; round += 1) {
    const toggle = scope.locator(PROJECT_TOGGLES).filter({ visible: true }).first();
    if ((await toggle.count()) === 0) return;
    await act(toggle);
  }
}

/** 桌面：在首页列表里用鼠标点开 工人 A（打开左栏），展开项目，鼠标挪到右下角（不压在任何行上）。 */
export async function openDesktopSidebar(page: Page): Promise<Locator> {
  const list = page.locator('[data-testid="project-list"], [data-testid="sidebar-project-list"]').filter({ visible: true }).first();
  await expandProjects(list, (t) => t.click());
  await list.getByTestId(`agent-open-${ROWS.workerA}`).filter({ visible: true }).first().click();
  const sidebar = page.locator("aside.board-sidebar");
  await sidebar.waitFor({ state: "visible", timeout: 8_000 });
  await expandProjects(sidebar, (t) => t.click());
  await page.mouse.move(DESKTOP.width - 1, DESKTOP.height - 1);
  return sidebar;
}

/** 手机：首页列表里用手指点开 负责：接口压缩（进对话），再点左上角拉出抽屉并展开项目。 */
export async function openPhoneDrawer(page: Page): Promise<Locator> {
  const home = page.getByTestId("project-list").filter({ visible: true }).first();
  await expandProjects(home, (t) => t.tap());
  await home.getByTestId(`agent-open-${ROWS.teamLead}`).filter({ visible: true }).first().tap();
  await page.getByTestId("conversation-view").filter({ visible: true }).first().waitFor({ state: "visible", timeout: 8_000 });
  await page.getByTestId("mobile-drawer-trigger").filter({ visible: true }).first().tap();
  const drawer = page.locator('[role="dialog"]').filter({ visible: true }).first();
  await drawer.waitFor({ state: "visible", timeout: 5_000 });
  // 滑出来的途中也算「看得见」：等它贴住屏幕左边、连着 5 帧不动再往下走，不然量到的是半路上的位置。
  const stoppedAt = z.number().nullable().parse(await page.evaluate(`new Promise((resolve) => {
    const drawer = [...document.querySelectorAll('[role="dialog"]')].find((el) => el.checkVisibility());
    const deadline = performance.now() + 5000;
    let last = NaN, still = 0;
    const check = () => {
      const left = drawer.getBoundingClientRect().left;
      still = left === last ? still + 1 : 0;
      last = left;
      if (still >= 5 && Math.abs(left) < 0.5) resolve(null);
      else if (performance.now() > deadline) resolve(left);
      else requestAnimationFrame(check);
    };
    check();
  })`));
  if (stoppedAt !== null) throw new Error(`phone drawer did not come to rest at the left screen edge within 5s; last left edge: ${String(stoppedAt)}px`);
  await expandProjects(drawer, (t) => t.tap());
  return drawer;
}
