// 顶部提醒摘要（页头下一行）的测试共用：把整个看板跑起来、开某个 AI 的对话、照真后台的先后推 AI 状态变化，按约定读顶部摘要。
// 对外约定（testid / aria）写在 BoardApp.page-alert-summary.test.tsx 文件头；这里只按那几个名字和读屏名字读，不认类名和排版。
import type { WaitingKind } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { expect } from "vitest";
import { installFakePushEnvironment } from "./board-alerts-browser-test-fixture.ts";
import { visibleCopyOf } from "./board-alerts-copy-test-fixture.ts";
import {
  agentRemovedEvent, agentStatusEvent, alertTriggeredEvent, boardSnapshot, type AgentSpec,
} from "./board-alerts-data-test-fixture.ts";
import { renderAlertsBoard, tap, type BoardEventFeed } from "./board-alerts-render-test-fixture.tsx";
import { createAlertsFakeServer } from "./board-alerts-server-test-fixture.ts";

export type SummaryDevice = "desktop" | "iphone_standalone";

/** 一套场景：交办人开着 `viewed` 的对话；`agents`（含 viewed）开始时都在处理中或已完成，顶部什么都没有。名字由测试文件给（真实中文内容）。 */
export interface SummaryScene {
  readonly viewed: AgentSpec;
  readonly agents: readonly AgentSpec[];
}

/** 要交办人动手的两种状态：等你（要批准 / 要回答 / 要登录）和出错。 */
export type Attention = { readonly status: "waiting"; readonly kind: WaitingKind } | { readonly status: "error" };

export const NEEDS_APPROVAL: Attention = { status: "waiting", kind: "approval" };
export const NEEDS_ANSWER: Attention = { status: "waiting", kind: "answer" };
export const NEEDS_LOGIN: Attention = { status: "waiting", kind: "login" };
export const HAS_ERROR: Attention = { status: "error" };

/** 状态一变，摘要就该跟着变：给渲染留的时间，远短于任何「几秒后自动收起」。 */
export const IMMEDIATE_MS = 300;

export interface SummaryBoard {
  readonly feed: BoardEventFeed;
  readonly device: SummaryDevice;
  readonly locale: Locale;
  /** 电脑用鼠标点，iPhone 用手指轻触（iphone-pitfalls 第 7 条）。 */
  readonly press: (target: Element) => Promise<void>;
}

/** 起看板，等左栏 / 首页列表出来；还没打开任何对话。 */
export async function startSummaryBoard(device: SummaryDevice, scene: SummaryScene, locale: Locale): Promise<SummaryBoard> {
  installFakePushEnvironment({ device, permission: "granted" });
  const user = userEvent.setup();
  const { feed } = renderAlertsBoard({ server: createAlertsFakeServer(), device, snapshot: boardSnapshot(scene.agents), locale });
  await screen.findByTestId(device === "desktop" ? "sidebar-project-list" : "project-list");
  const press = device === "desktop" ? (target: Element) => user.click(target) : (target: Element) => tap(user, target);
  return { feed, device, locale, press };
}

// ---------- 照真后台的先后推事件：先 agent_upserted（左栏状态变了），再 alert_triggered（后台的提醒） ----------

export function needsYou(board: SummaryBoard, spec: AgentSpec, attention: Attention): void {
  const kind = attention.status === "waiting" ? attention.kind : undefined;
  board.feed.push(agentStatusEvent(spec, attention.status, kind));
  board.feed.push(alertTriggeredEvent({ agents: [spec], severity: attention.status, ...(kind !== undefined ? { waitingKind: kind } : {}) }));
}

/** 这几个 AI 各答完一轮（后台把同时来的合成一条 alert_triggered）。 */
export function finishTurn(board: SummaryBoard, specs: readonly AgentSpec[]): void {
  for (const spec of specs) board.feed.push(agentStatusEvent(spec, "new_reply"));
  board.feed.push(alertTriggeredEvent({ agents: specs, severity: "new_reply" }));
}

/** 状态解决：交办人批准了 / 回答了 / 它自己恢复了。 */
export function settle(board: SummaryBoard, spec: AgentSpec, status: "working" | "idle"): void {
  board.feed.push(agentStatusEvent(spec, status));
}

export function closeTerminal(board: SummaryBoard, spec: AgentSpec): void {
  board.feed.push(agentRemovedEvent(spec));
}

// ---------- 走到哪一页 ----------

/** 左栏：电脑上一直在；iPhone 在首页就是首页列表，在对话页 / 设备页要点左上角三条杠拉出来。 */
async function showLeftList(board: SummaryBoard): Promise<HTMLElement> {
  if (board.device === "desktop") return screen.findByTestId("sidebar-project-list");
  const openDrawer = screen.queryByRole("dialog");
  if (openDrawer !== null) return within(openDrawer).findByTestId("project-list");
  const trigger = screen.queryByTestId("mobile-drawer-trigger");
  if (trigger === null) return screen.findByTestId("project-list");
  await board.press(trigger);
  return within(await screen.findByRole("dialog")).findByTestId("project-list");
}

async function expandAllProjects(board: SummaryBoard, list: HTMLElement): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    const toggle = list.querySelector('[data-testid^="project-row-"] [aria-expanded="false"]');
    if (!(toggle instanceof HTMLElement)) return;
    await board.press(toggle);
  }
}

/** 起看板并打开 `scene.viewed` 的对话。 */
export async function inViewedConversation(device: SummaryDevice, scene: SummaryScene, locale: Locale = "zh-CN"): Promise<SummaryBoard> {
  const board = await startSummaryBoard(device, scene, locale);
  await openConversation(board, scene.viewed);
  return board;
}

export async function openConversation(board: SummaryBoard, spec: AgentSpec): Promise<void> {
  const list = await showLeftList(board);
  await expandAllProjects(board, list);
  await board.press(await within(list).findByTestId(`agent-open-${spec.id}`));
  await waitFor(() => {
    expect(screen.queryByRole("dialog"), "drawer closes after picking a conversation").toBeNull();
    expect(screen.getByTestId("conversation-view").textContent, `conversation of ${spec.name} is open`).toContain(spec.name);
  });
}

export async function openDevicesPage(board: SummaryBoard): Promise<void> {
  const scope = board.device === "desktop" ? document.body : (await showLeftList(board)).closest('[role="dialog"]') ?? document.body;
  const entry = within(scope instanceof HTMLElement ? scope : document.body).getAllByTestId("devices-open-button").find(isShown);
  if (entry === undefined) throw new Error("devices page entry not found");
  await board.press(entry);
  await screen.findByTestId("devices-view");
  await waitFor(() => { expect(screen.queryByRole("dialog"), "drawer closes on the devices page").toBeNull(); });
}

/** 等到对话页页头写着正在看的这个 AI 的状态 `word`（用来确认它的状态变化已经到了看板）。 */
export async function headerSays(word: string): Promise<void> {
  await waitFor(() => { expect(screen.getByTestId("conversation-view").querySelector('[data-testid="conversation-header-meta"]')?.textContent ?? "", `conversation header shows ${word}`).toContain(word); });
}

/** 左栏里这个 AI 那一行（读屏名字里带着状态词）；iPhone 上会先拉出左栏。 */
export async function leftRowOf(board: SummaryBoard, spec: AgentSpec): Promise<HTMLElement> {
  const list = await showLeftList(board);
  await expandAllProjects(board, list);
  return within(list).findByTestId(`agent-row-${spec.id}`);
}

// ---------- 读顶部 ----------

/** 收起、hidden、aria-hidden、inert 里的都不算显示着。 */
function isShown(el: Element): boolean {
  return el.closest('[hidden], [aria-hidden="true"], [inert]') === null;
}

/** 显示着的「页面内提醒」区；没有就报错，免得「区里不写什么」的断言对着空的也能过。 */
function alertRegion(locale: Locale): HTMLElement {
  const [region, ...extra] = screen.queryAllByRole("region", { name: t(locale, "board.page_alert_region_aria") }).filter(isShown);
  if (region === undefined || extra.length > 0) throw new Error(`expected exactly one shown page alert region, found ${region === undefined ? "none" : String(extra.length + 1)}`);
  return region;
}

/** 顶部提醒区里给人看的全部文字（正文 + aria-label + title）。 */
export function regionCopy(locale: Locale): string {
  return visibleCopyOf(alertRegion(locale));
}

export function shownSummaries(): HTMLElement[] {
  return screen.queryAllByTestId("page-alert-summary").filter(isShown);
}

/** 等到顶部恰好一行摘要、在「页面内提醒」区里，且 `matches` 成立，返回这一行。 */
export function theSummary(board: SummaryBoard, matches: (copy: string) => boolean, what: string, timeout = 1_000): Promise<HTMLElement> {
  return waitFor(() => {
    const summaries = shownSummaries();
    expect(summaries.length, "exactly one summary row at the top").toBe(1);
    const [summary] = summaries;
    if (summary === undefined || !matches(visibleCopyOf(summary))) throw new Error(`summary row is not yet ${what}: ${summaries.map(visibleCopyOf).join(" | ")}`);
    expect(alertRegion(board.locale).contains(summary), "the summary row sits inside the page alert region").toBe(true);
    return summary;
  }, { timeout });
}

export function summaryNaming(board: SummaryBoard, spec: AgentSpec): Promise<HTMLElement> {
  return theSummary(board, (copy) => copy.includes(spec.name), `naming ${spec.name}`);
}

/** 不点关闭、不等倒计时：状态一变，摘要马上没了。 */
export async function expectNoSummarySoon(what: string): Promise<void> {
  await waitFor(() => { expect(shownSummaries(), what).toEqual([]); }, { timeout: IMMEDIATE_MS });
}

export function partOf(summary: HTMLElement, testId: "page-alert-summary-open" | "page-alert-summary-dismiss"): HTMLElement {
  return within(summary).getByTestId(testId);
}

/** 摘要里写的「N 个」（中文）或独立的数字 N（英文）。 */
export function countPattern(locale: Locale, count: number): RegExp {
  return locale === "zh-CN" ? new RegExp(`(?<!\\d)${String(count)}\\s*\\u{4e2a}`, "u") : new RegExp(`\\b${String(count)}\\b`, "u");
}

/** 两个及以上的个数：用来断言「不该被数进去的没有被数进去」。 */
export const MANY_ZH = /(?<!\d)(?:[2-9]|\d{2,})\s*\u{4e2a}/u;
