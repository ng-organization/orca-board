// @vitest-environment happy-dom
// #1157 验收测试（方案 A）：顶部摘要永远只有一行、文案怎么写、点它去哪、「×」收起后什么时候再出来、读屏怎么播。整个看板跑在 happy-dom 里。
// 对外约定（testid / aria / 文案）见 BoardApp.page-alert-summary-1157.test.tsx 文件头；电脑用鼠标点，iPhone 390×844 用手指轻触。
import { t, type Locale } from "@orca-board/i18n";
import { screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { HAN_RE, forbiddenWordFinder, stripNames, visibleCopyOf } from "./board-alerts-copy-test-fixture.ts";
import type { AgentSpec, ProjectSpec } from "./board-alerts-data-test-fixture.ts";
import {
  HAS_ERROR, NEEDS_ANSWER, NEEDS_APPROVAL, NEEDS_LOGIN,
  countPattern, expectNoSummarySoon, finishTurn, headerSays, inViewedConversation, needsYou, partOf, regionCopy, resetBoardBetweenTests,
  settle, shownSummaries, summaryNaming, theSummary, type Attention, type SummaryBoard, type SummaryDevice, type SummaryScene,
} from "./board-page-alert-summary-1157-test-fixture.tsx";

// 场景：交办人开着「对接」的对话；家庭任务平台和看板重构两个项目下另有 5 个 AI，开始时都在处理中或已完成。
const FAMILY: ProjectSpec = { id: "local:m1:cccccccccccccccc", name: "家庭任务平台" };
const BOARD: ProjectSpec = { id: "local:m1:dddddddddddddddd", name: "看板重构" };
const VIEWED: AgentSpec = { id: "m1:t11", name: "对接", project: BOARD, status: "working" };
const LEAD: AgentSpec = { id: "m1:t12", name: "总控助手", project: FAMILY, status: "working" };
const DESIGNER: AgentSpec = { id: "m1:t13", name: "封面出图工人", project: FAMILY, status: "idle" };
const PLANNER: AgentSpec = { id: "m1:t14", name: "日程同步工人", project: FAMILY, status: "working" };
const CHECKER: AgentSpec = { id: "m1:t15", name: "测试工人-iPhone 竖屏回归", project: BOARD, status: "idle" };
const REVIEWER: AgentSpec = { id: "m1:t16", name: "审查工人", project: BOARD, status: "working" };
const SCENE: SummaryScene = { viewed: VIEWED, agents: [VIEWED, LEAD, DESIGNER, PLANNER, CHECKER, REVIEWER] };
const SCENE_NAMES = [...SCENE.agents.map((a) => a.name), FAMILY.name, BOARD.name];

resetBoardBetweenTests();

const findForbidden = forbiddenWordFinder([["前", "台"], ["有新", "回复"], ["在干", "活"], ["空", "着"], ["不报", "状态"]].map((parts) => parts.join("")));
const PROJECT_NAMES = [FAMILY.name, BOARD.name];

function namesIn(copy: string, specs: readonly AgentSpec[]): readonly string[] {
  return specs.map((spec) => spec.name).filter((name) => copy.includes(name));
}

/** 读屏：礼貌播报（role="status"），不用紧急播报。 */
function expectPoliteStatus(summary: HTMLElement): void {
  expect(summary.closest('[role="status"]') ?? summary.querySelector('[role="status"]'), "摘要用 role=status 礼貌播报").not.toBeNull();
  expect(summary.closest('[role="alert"], [aria-live="assertive"]') ?? summary.querySelector('[role="alert"], [aria-live="assertive"]'), "不用紧急播报").toBeNull();
}

/** 「×」只放图标、有读屏名字；不再放「查看」「关闭」两个文字按钮。 */
function expectIconDismiss(locale: Locale, summary: HTMLElement): void {
  const closeButton = partOf(summary, "page-alert-summary-dismiss");
  expect(closeButton.textContent.replace(/[\s×✕]/gu, ""), "收起按钮没有可见文字，只放图标").toBe("");
  expect((closeButton.getAttribute("aria-label") ?? "").trim().length, "收起按钮有读屏名字").toBeGreaterThan(0);
  const buttonTexts = within(summary).queryAllByRole("button").map((button) => button.textContent.trim());
  expect(buttonTexts.filter((text) => text === t(locale, "board.page_alert_open") || text === t(locale, "board.page_alert_dismiss")), "不再有「查看」「关闭」文字按钮").toEqual([]);
}

function expectCopyFollowsDictionary(locale: Locale, copy: string): void {
  expect(findForbidden(copy), "不出现禁用词").toEqual([]);
  expect(HAN_RE.test(stripNames(copy, SCENE_NAMES)), "除了名字以外的中文只在中文界面出现").toBe(locale === "zh-CN");
  expect(PROJECT_NAMES.filter((name) => copy.includes(name)), "项目名不进这一行").toEqual([]);
}

it.each([
  { device: "desktop", locale: "zh-CN" },
  { device: "iphone_standalone", locale: "zh-CN" },
  { device: "desktop", locale: "en" },
  { device: "iphone_standalone", locale: "en" },
] satisfies readonly { device: SummaryDevice; locale: Locale }[])("验收 2（$device，$locale）：别的 3 个 AI 等你、1 个出错，顶部只有一行，按状态写个数（3 个等你、1 个出错），不写名字、不一条一行", async ({ device, locale }) => {
  const board = await inViewedConversation(device, SCENE, locale);
  const others = [LEAD, DESIGNER, PLANNER, CHECKER];
  needsYou(board, LEAD, NEEDS_APPROVAL);
  needsYou(board, DESIGNER, NEEDS_ANSWER);
  needsYou(board, PLANNER, NEEDS_LOGIN);
  needsYou(board, CHECKER, HAS_ERROR);

  const summary = await theSummary((copy) => countPattern(locale, 3).test(copy) && countPattern(locale, 1).test(copy), "写着 3 个等你、1 个出错");
  const copy = visibleCopyOf(summary);
  expect(copy, "写状态词：等你").toContain(t(locale, "board.status_waiting"));
  expect(copy, "写状态词：出错").toContain(t(locale, "board.status_error"));
  expect([4, 5].filter((count) => countPattern(locale, count).test(copy)), "不另写总数，正在看的对接也不算").toEqual([]);
  expect(namesIn(regionCopy(locale), [VIEWED, ...others]), "多个时顶部不写 AI 名（不一条一行）").toEqual([]);
  expect(screen.queryAllByTestId("page-alert"), "不再给每个 AI 各出一条").toEqual([]);
  expectCopyFollowsDictionary(locale, copy);
  expectPoliteStatus(summary);
  expectIconDismiss(locale, summary);
});

it.each([
  { device: "desktop", locale: "zh-CN", attention: HAS_ERROR, word: "board.status_error" },
  { device: "iphone_standalone", locale: "zh-CN", attention: NEEDS_APPROVAL, word: "board.status_waiting" },
  { device: "desktop", locale: "en", attention: NEEDS_LOGIN, word: "board.status_waiting" },
] satisfies readonly { device: SummaryDevice; locale: Locale; attention: Attention; word: "board.status_error" | "board.status_waiting" }[])(
  "只有 1 个（$device，$locale）：摘要写「AI 名 + 状态词」，不写项目名、不写个数",
  async ({ device, locale, attention, word }) => {
    const board = await inViewedConversation(device, SCENE, locale);
    needsYou(board, CHECKER, attention);
    const summary = await summaryNaming(CHECKER);
    const copy = visibleCopyOf(summary);
    expect(copy, "写状态词").toContain(t(locale, word));
    expect(/\d/u.test(stripNames(copy, SCENE_NAMES)), "只有 1 个时不写个数").toBe(false);
    expectCopyFollowsDictionary(locale, copy);
    expectPoliteStatus(summary);
    expectIconDismiss(locale, summary);
  },
);

async function dismiss(board: SummaryBoard, summary: HTMLElement): Promise<void> {
  await board.press(partOf(summary, "page-alert-summary-dismiss"));
  await expectNoSummarySoon("点「×」后摘要收起");
}

it.each(["desktop", "iphone_standalone"] as const)("验收 6 点「×」（%s）：收起后点 × 那一刻的事不再提，别的 AI 答完一轮、正在看的 AI 变化都不让它出来；之后有新的 AI 出错，摘要重新出来、两个都算", async (device) => {
  const board = await inViewedConversation(device, SCENE);
  needsYou(board, LEAD, NEEDS_ANSWER);
  await dismiss(board, await summaryNaming(LEAD));

  finishTurn(board, [DESIGNER]);
  settle(board, VIEWED, "idle");
  await headerSays(t(board.locale, "board.status_idle"));
  expect(shownSummaries(), "点 × 那一刻的事没变，摘要不出来").toEqual([]);

  needsYou(board, CHECKER, HAS_ERROR);
  const back = await theSummary((copy) => copy.includes(t(board.locale, "board.status_error")), "重新出来，写着出错");
  expect(visibleCopyOf(back), "总控助手还在等你，照样算进去").toContain(t(board.locale, "board.status_waiting"));
});

it.each(["desktop", "iphone_standalone"] as const)("验收 6 点「×」（%s）：收起后再有新的 AI 进入等你，摘要重新出来", async (device) => {
  const board = await inViewedConversation(device, SCENE);
  needsYou(board, CHECKER, HAS_ERROR);
  await dismiss(board, await summaryNaming(CHECKER));

  needsYou(board, PLANNER, NEEDS_APPROVAL);
  const back = await theSummary((copy) => copy.includes(t(board.locale, "board.status_waiting")), "重新出来，写着等你");
  expect(visibleCopyOf(back), "测试工人还在出错，照样算进去").toContain(t(board.locale, "board.status_error"));
});

it.each(["desktop", "iphone_standalone"] as const)("只有 1 个时点整行（%s）：直接进总控助手的对话，进去以后顶部不再提它", async (device) => {
  const board = await inViewedConversation(device, SCENE);
  needsYou(board, LEAD, NEEDS_ANSWER);
  await board.press(partOf(await summaryNaming(LEAD), "page-alert-summary-open"));

  await waitFor(() => { expect(screen.getByTestId("conversation-view").textContent, "进了总控助手的对话").toContain(LEAD.name); });
  expect(screen.queryByRole("dialog"), "直接进对话，不拉出左栏").toBeNull();
  await expectNoSummarySoon("正在看总控助手了，顶部不再提它");
});

it("多个时点整行（iPhone 手指）：拉出左栏（对话列表抽屉），有事的两个 AI 都在里面；不跳进任何一个对话", async () => {
  const board = await inViewedConversation("iphone_standalone", SCENE);
  needsYou(board, LEAD, NEEDS_ANSWER);
  needsYou(board, CHECKER, HAS_ERROR);
  const summary = await theSummary((copy) => copy.includes(t(board.locale, "board.status_error")) && copy.includes(t(board.locale, "board.status_waiting")), "写着等你和出错");
  await board.press(partOf(summary, "page-alert-summary-open"));

  const drawer = await screen.findByRole("dialog");
  const list = await within(drawer).findByTestId("project-list");
  for (const spec of [LEAD, CHECKER]) {
    const toggle = within(list).getByTestId(`project-row-${spec.project.id}`).querySelector('[aria-expanded="false"]');
    if (toggle instanceof HTMLElement) await board.press(toggle);
    expect(await within(list).findByTestId(`agent-row-${spec.id}`), `左栏里有 ${spec.name}`).toBeTruthy();
  }
  expect(screen.getByTestId("conversation-view").textContent, "还停在对接的对话").toContain(VIEWED.name);
});

it("多个时点整行（电脑鼠标）：左栏本来就开着，不跳进任何一个对话", async () => {
  const board = await inViewedConversation("desktop", SCENE);
  needsYou(board, LEAD, NEEDS_ANSWER);
  needsYou(board, CHECKER, HAS_ERROR);
  const summary = await theSummary((copy) => copy.includes(t(board.locale, "board.status_error")) && copy.includes(t(board.locale, "board.status_waiting")), "写着等你和出错");
  await board.press(partOf(summary, "page-alert-summary-open"));

  expect(screen.getByTestId("conversation-view").textContent, "还停在对接的对话").toContain(VIEWED.name);
  expect(screen.getByTestId("sidebar-project-list"), "左栏开着").toBeTruthy();
});
