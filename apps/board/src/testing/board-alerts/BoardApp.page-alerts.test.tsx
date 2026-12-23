// @vitest-environment happy-dom
// #1084 验收标准 2（已按 #1157 方案 A 更新页面内摘要行断言）：电脑/手机上开着看板时的页头下一行摘要，以及推送点开后落页跳对 AI（ADR 0016「点开提醒进那个 AI 的对话」）。
// 落页：冷启动地址 `/?agent=<id>&focus=<waiting|new_reply|error>[&question=<qid>]`，或已打开的看板从
// navigator.serviceWorker 收到 SW 发来的 `{ type: "orca:navigate-alert", url, agentId, focus, questionId }`，
// 都要自动选中对应 AI；冷启动用完要把地址里的 agent / focus / question 清掉，刷新不再重复跳；focus=new_reply 照现有逻辑标已读。
import { t } from "@orca-board/i18n";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RETIRED_PAGE_ALERT_ACTION_KEYS } from "../../alerts/page-alert-summary.ts";
import { createServiceWorkerPushHandlers, type AlertWindowClientLike } from "../../alerts/service-worker-push.ts";
import { installFakePushEnvironment, type DeviceKind, type FakePushEnvironment } from "./board-alerts-browser-test-fixture.ts";
import { HAN_RE, forbiddenWordFinder, stripNames, visibleCopyOf } from "./board-alerts-copy-test-fixture.ts";
import {
  agentStatusEvent, alertTriggeredEvent, boardSnapshot, resetEventSeq, type AgentSpec, type ProjectSpec,
} from "./board-alerts-data-test-fixture.ts";
import { renderAlertsBoard, setViewport, tap } from "./board-alerts-render-test-fixture.tsx";
import { createAlertsFakeServer } from "./board-alerts-server-test-fixture.ts";

const FACTORY: ProjectSpec = { id: "local:m1:aaaaaaaaaaaaaaaa", name: "社交内容工厂" };
const REBUILD: ProjectSpec = { id: "local:m1:bbbbbbbbbbbbbbbb", name: "看板重构" };
const FAMILY: ProjectSpec = { id: "local:m1:cccccccccccccccc", name: "家庭任务平台" };
const COORDINATOR: AgentSpec = { id: "m1:t1", name: "总控助手", project: FACTORY, status: "idle" };
const COVER_ARTIST: AgentSpec = { id: "m1:t3", name: "封面出图工人", project: FACTORY, status: "new_reply" };
const STYLIST: AgentSpec = { id: "m1:t5", name: "样式工人", project: REBUILD, status: "idle" };
const API_WORKER: AgentSpec = { id: "m1:t6", name: "接口工人", project: REBUILD, status: "idle" };
const SCHEDULER: AgentSpec = { id: "m1:t8", name: "日程同步工人", project: FAMILY, status: "idle" };
const AGENTS = [COORDINATOR, COVER_ARTIST, STYLIST, API_WORKER, SCHEDULER];
const ALL_NAMES = [...AGENTS.map((a) => a.name), FACTORY.name, REBUILD.name, FAMILY.name];
const QUESTION_ID = "q:answer000001";
const findForbidden = forbiddenWordFinder([["前", "台"], ["有新", "回复"], ["在干", "活"], ["空", "着"], ["不报", "状态"]].map((parts) => parts.join("")));

let pushEnv: FakePushEnvironment | null = null;

function install(device: DeviceKind): FakePushEnvironment {
  pushEnv = installFakePushEnvironment({ device, permission: "granted" });
  return pushEnv;
}

function renderBoard(device: DeviceKind, extra: Partial<Parameters<typeof renderAlertsBoard>[0]> = {}) {
  const server = createAlertsFakeServer();
  const { feed } = renderAlertsBoard({ server, device, snapshot: boardSnapshot(AGENTS), ...extra });
  return { server, feed };
}

beforeEach(() => {
  resetEventSeq();
  window.history.replaceState(null, "", "/");
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pushEnv?.restore();
  pushEnv = null;
  window.history.replaceState(null, "", "/");
  setViewport(1024, 768);
});

async function waitForBoard(): Promise<void> {
  await waitFor(() => { expect(screen.getAllByTestId(/^project-section-/u).length).toBe(3); });
}

function findPageSummary(matches: (text: string) => boolean, label: string): Promise<HTMLElement> {
  return waitFor(() => {
    const hit = screen.queryAllByTestId("page-alert-summary").find((el) => matches(el.textContent));
    if (hit === undefined) throw new Error(`页面上没出现${label}的页面内提醒摘要`);
    return hit;
  });
}

function findPageSummaryWith(name: string): Promise<HTMLElement> {
  return findPageSummary((text) => text.includes(name), `含「${name}」`);
}

function expectNonBlocking(alertEl: HTMLElement): void {
  expect(alertEl.closest('[aria-modal="true"]'), "页面内提醒不是弹窗").toBeNull();
  expect(alertEl.closest('[role="alertdialog"], [role="dialog"], dialog'), "页面内提醒不是对话框").toBeNull();
}

async function expectAgentSelected(spec: AgentSpec, device: DeviceKind): Promise<void> {
  await waitFor(() => { expect(screen.getByTestId("conversation-view").textContent, `打开了 ${spec.name} 的对话`).toContain(spec.name); });
  const sidebar = device === "desktop" ? screen.getByTestId("sidebar-project-list") : null;
  await waitFor(() => {
    expect(sidebar === null ? "true" : within(sidebar).getByTestId(`agent-row-${spec.id}`).getAttribute("aria-selected"), `左栏选中 ${spec.name}`).toBe("true");
  });
}

it("标准 2 单条（电脑，中文）：只有 1 个 AI 等你时页面顶部出现「总控助手 等你」的摘要行（不写项目名），点它选中总控助手", async () => {
  install("desktop");
  const user = userEvent.setup();
  const { feed } = renderBoard("desktop");
  await waitForBoard();

  feed.push(agentStatusEvent(COORDINATOR, "waiting", "answer"));
  feed.push(alertTriggeredEvent({ agents: [COORDINATOR], severity: "waiting", questionId: QUESTION_ID }));
  const alertEl = await findPageSummaryWith(COORDINATOR.name);
  expect(alertEl.textContent, "方案 A 不写项目名").not.toContain(FACTORY.name);
  expect(alertEl.textContent, "写状态：等你").toMatch(/等你/u);
  expectNonBlocking(alertEl);
  expect(findForbidden(visibleCopyOf(alertEl)), "单条页面内提醒不出现禁用词").toEqual([]);
  const retiredLabels: readonly string[] = RETIRED_PAGE_ALERT_ACTION_KEYS.map((key) => t("zh-CN", key));
  expect(within(alertEl).queryAllByRole("button").map((b) => b.textContent.trim()).filter((txt) => retiredLabels.includes(txt))).toEqual([]);
  expect(screen.queryByTestId("conversation-view"), "提醒来了不自动跳走").toBeNull();

  await user.click(within(alertEl).getByTestId("page-alert-summary-open"));
  await expectAgentSelected(COORDINATOR, "desktop");
});

it("标准 2 单条（电脑，英文）：出错提醒文字走英文词典（只剩 AI 名是中文、不写项目名），点 × 就收起且不跳走", async () => {
  install("desktop");
  const user = userEvent.setup();
  const { feed } = renderBoard("desktop", { locale: "en" });
  await waitForBoard();

  feed.push(agentStatusEvent(STYLIST, "error"));
  feed.push(alertTriggeredEvent({ agents: [STYLIST], severity: "error" }));
  const alertEl = await findPageSummaryWith(STYLIST.name);
  expect(alertEl.textContent, "方案 A 不写项目名").not.toContain(REBUILD.name);
  expect(alertEl.textContent, "英文状态词 Error").toMatch(/error/iu);
  expect(HAN_RE.test(stripNames(visibleCopyOf(alertEl), ALL_NAMES)), "英文界面除了名字没有写死的中文").toBe(false);
  expect(findForbidden(visibleCopyOf(alertEl)), "英文页面内提醒不出现禁用词").toEqual([]);

  await user.click(within(alertEl).getByTestId("page-alert-summary-dismiss"));
  await waitFor(() => {
    expect(screen.queryAllByTestId("page-alert-summary"), "点 × 后收起").toEqual([]);
  });
  expect(screen.queryByTestId("conversation-view"), "点 × 不跳到这个 AI").toBeNull();
});

const MERGED_COUNT: Readonly<Record<"zh-CN" | "en", (text: string) => boolean>> = {
  "zh-CN": (text) => /3\s*个\s*AI/u.test(text),
  en: (text) => /\b3\b/u.test(text) && /\bAIs?\b/u.test(text),
};

it.each(["zh-CN", "en"] as const)("标准 2 合并摘要（电脑，%s）：待查看不上顶部，3 个 AI 等你合成一行摘要，电脑上点它不跳进任何对话", async (locale) => {
  install("desktop");
  const user = userEvent.setup();
  const { feed } = renderBoard("desktop", { locale });
  await waitForBoard();
  feed.push(agentStatusEvent(API_WORKER, "new_reply"));
  feed.push(agentStatusEvent(SCHEDULER, "new_reply"));
  feed.push(alertTriggeredEvent({ agents: [COVER_ARTIST, API_WORKER, SCHEDULER], severity: "new_reply", unread: { waiting: 0, error: 0, newReply: 3 } }));
  expect(screen.queryAllByTestId("page-alert-summary"), "待查看不上顶部摘要").toEqual([]);

  const mergedAgents = [COORDINATOR, API_WORKER, SCHEDULER];
  feed.push(agentStatusEvent(COORDINATOR, "waiting", "answer"));
  feed.push(agentStatusEvent(API_WORKER, "waiting", "approval"));
  feed.push(agentStatusEvent(SCHEDULER, "waiting", "answer"));
  const merged = await findPageSummary(MERGED_COUNT[locale], "写着 3 个 AI 等你的摘要");
  expect(screen.queryAllByTestId("page-alert-summary"), "永远只有一行摘要").toHaveLength(1);
  expect(mergedAgents.filter((a) => merged.textContent.includes(a.name)), "多个时不写单个 AI 名字").toEqual([]);
  expectNonBlocking(merged);
  expect(findForbidden(visibleCopyOf(merged)), "合并提醒不出现禁用词").toEqual([]);
  expect(HAN_RE.test(stripNames(visibleCopyOf(merged), ALL_NAMES)), "只有中文界面才有名字以外的中文").toBe(locale === "zh-CN");

  await user.click(within(merged).getByTestId("page-alert-summary-open"));
  expect(screen.queryByTestId("conversation-view"), "电脑左栏已开，多个时点摘要不跳进具体对话").toBeNull();
});

it("标准 2 iPhone 390×844 手指点按页面内提醒摘要：满屏列表不出重复摘要，进入另一 AI 对话页后只有 1 个 AI 出错时 tap 直接跳到对应 AI", async () => {
  install("iphone_standalone");
  const user = userEvent.setup();
  const { feed } = renderBoard("iphone_standalone");
  await waitForBoard();
  expect(screen.queryAllByTestId("page-alert-summary"), "iPhone 满屏总览列表不渲染摘要行").toEqual([]);

  const list = screen.getByTestId("project-list");
  const toggle = within(list).getByTestId(`project-row-${COORDINATOR.project.id}`).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await tap(user, toggle);
  await tap(user, await within(list).findByTestId(`agent-open-${COORDINATOR.id}`));
  await expectAgentSelected(COORDINATOR, "iphone_standalone");

  feed.push(agentStatusEvent(STYLIST, "error"));
  feed.push(alertTriggeredEvent({ agents: [STYLIST], severity: "error" }));
  const alertEl = await findPageSummaryWith(STYLIST.name);
  expect(alertEl.textContent).toMatch(/出错/u);
  await tap(user, within(alertEl).getByTestId("page-alert-summary-open"));
  await expectAgentSelected(STYLIST, "iphone_standalone");
});

it.each(["desktop", "iphone_standalone"] as const)("标准 2 冷启动落页（%s）：从 /?agent=…&focus=waiting&question=… 打开，自动选中总控助手并清掉地址里的跳转参数", async (device) => {
  install(device);
  window.history.replaceState(null, "", `/?agent=${encodeURIComponent(COORDINATOR.id)}&focus=waiting&question=${encodeURIComponent(QUESTION_ID)}`);
  const replaceSpy = vi.spyOn(window.history, "replaceState");
  renderBoard(device, { locationHistory: { location: window.location, history: window.history } });

  await expectAgentSelected(COORDINATOR, device);
  await waitFor(() => {
    const params = new URLSearchParams(window.location.search);
    expect(["agent", "focus", "question"].filter((key) => params.has(key)), "用完清掉跳转参数，刷新不再重复跳").toEqual([]);
  });
  expect(replaceSpy, "用 replaceState 清地址，不多留一条历史").toHaveBeenCalled();
  expect(window.location.pathname).toBe("/");
});

it("标准 2 在线跳转（电脑）：已打开的看板收到 SW 发来的 orca:navigate-alert，自动选中封面出图工人并照现有逻辑标已读", async () => {
  const env = install("desktop");
  const { server } = renderBoard("desktop");
  await waitForBoard();
  expect(screen.queryByTestId("conversation-view")).toBeNull();

  env.postFromServiceWorker({
    type: "orca:navigate-alert", url: `/?agent=${encodeURIComponent(COVER_ARTIST.id)}&focus=new_reply`,
    agentId: COVER_ARTIST.id, focus: "new_reply", questionId: null,
  });
  await expectAgentSelected(COVER_ARTIST, "desktop");
  await waitFor(() => { expect(server.requestsTo("POST", `/api/agents/${COVER_ARTIST.id}/read`).length, "待查看的跳过去后标已读").toBeGreaterThan(0); });
});

it("标准 2 在线跳转（iPhone）：收到 SW 跳转消息时选中样式工人；不认识的消息类型不跳", async () => {
  const env = install("iphone_standalone");
  renderBoard("iphone_standalone");
  await waitForBoard();

  env.postFromServiceWorker({ type: "orca:something-else", agentId: COORDINATOR.id });
  env.postFromServiceWorker({
    type: "orca:navigate-alert", url: `/?agent=${encodeURIComponent(STYLIST.id)}&focus=error`,
    agentId: STYLIST.id, focus: "error", questionId: null,
  });
  await expectAgentSelected(STYLIST, "iphone_standalone");
  expect(screen.getByTestId("conversation-view").textContent, "没被别的消息带去总控助手").not.toContain(COORDINATOR.name);
});

it("标准 2 点开兜底（#1052 审查第 4 条）：已开窗口 focus() 失败时仍发站内跳转消息或改用 openWindow，不抛错", async () => {
  const origin = "https://board.example";
  const url = `/?agent=${encodeURIComponent(COORDINATOR.id)}&focus=waiting&question=${encodeURIComponent(QUESTION_ID)}`;
  const postMessage = vi.fn<(message: unknown) => void>();
  const client: AlertWindowClientLike = {
    url: `${origin}/`,
    focus: () => Promise.reject(new Error("InvalidAccessError: not allowed to focus")),
    postMessage,
  };
  const openWindow = vi.fn<(target: string) => Promise<unknown>>(() => Promise.resolve(null));
  const handlers = createServiceWorkerPushHandlers({
    origin, showNotification: () => Promise.resolve(), matchWindowClients: () => Promise.resolve([client]), openWindow,
  });

  await expect(handlers.handleNotificationClick({ data: { url, agentId: COORDINATOR.id, kind: "waiting", questionId: QUESTION_ID } })).resolves.toBeUndefined();
  const navigated = postMessage.mock.calls.some(([message]) =>
    typeof message === "object" && message !== null && Reflect.get(message, "type") === "orca:navigate-alert" && Reflect.get(message, "agentId") === COORDINATOR.id);
  const opened = openWindow.mock.calls.some(([target]) => new URL(target, origin).searchParams.get("agent") === COORDINATOR.id);
  expect(navigated || opened, "focus 失败也要让交办人落到总控助手").toBe(true);
});
