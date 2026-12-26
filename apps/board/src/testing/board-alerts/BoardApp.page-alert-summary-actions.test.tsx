// @vitest-environment happy-dom
// 看板顶部摘要：永远只有一行、文案怎么写、点它去哪、「×」收起后什么时候再出来、读屏怎么播。整个看板跑在 happy-dom 里。
// 对外约定（testid / aria）见 BoardApp.page-alert-summary.test.tsx 文件头；电脑用鼠标点，iPhone 390×844 用手指轻触。
import { t, type Locale } from "@orca-board/i18n";
import { screen, waitFor, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { RETIRED_PAGE_ALERT_ACTION_KEYS } from "../../alerts/page-alert-summary.ts";
import { HAN_RE, findForbiddenWords, stripNames, visibleCopyOf } from "./board-alerts-copy-test-fixture.ts";
import type { AgentSpec, ProjectSpec } from "./board-alerts-data-test-fixture.ts";
import { resetBoardBetweenTests } from "./board-alerts-render-test-fixture.tsx";
import {
  HAS_ERROR, NEEDS_ANSWER, NEEDS_APPROVAL, NEEDS_LOGIN,
  countPattern, expectNoSummarySoon, finishTurn, headerSays, inViewedConversation, leftRowOf, needsYou, partOf, regionCopy,
  settle, shownSummaries, startSummaryBoard, summaryNaming, theSummary, type Attention, type SummaryBoard, type SummaryDevice, type SummaryScene,
} from "./board-page-alert-summary-test-fixture.tsx";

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

const PROJECT_NAMES = [FAMILY.name, BOARD.name];
/** 多人摘要打头那句要说清数的是 AI：「3 个 AI 等你」/「3 AIs …」。 */
const THREE_AIS: Readonly<Record<Locale, RegExp>> = { "zh-CN": /(?<!\d)3\s*个\s*AI/u, en: /\b3\b.*\bAIs\b/u };

function namesIn(copy: string, specs: readonly AgentSpec[]): readonly string[] {
  return specs.map((spec) => spec.name).filter((name) => copy.includes(name));
}

/** 不打断人：不是弹窗、不在对话框里；读屏用礼貌播报（role="status"），不用紧急播报。 */
function expectUnobtrusive(summary: HTMLElement): void {
  expect(summary.closest('[aria-modal="true"], [role="alertdialog"], [role="dialog"], dialog'), "页面内提醒不是弹窗").toBeNull();
  expect(summary.closest('[role="status"]') ?? summary.querySelector('[role="status"]'), "摘要用 role=status 礼貌播报").not.toBeNull();
  expect(summary.closest('[role="alert"], [aria-live="assertive"]') ?? summary.querySelector('[role="alert"], [aria-live="assertive"]'), "不用紧急播报").toBeNull();
}

/** 「×」只放图标、有读屏名字；不再放「查看」「关闭」两个文字按钮。 */
function expectIconDismiss(locale: Locale, summary: HTMLElement): void {
  const closeButton = partOf(summary, "page-alert-summary-dismiss");
  expect(closeButton.textContent.replace(/[\s×✕]/gu, ""), "收起按钮没有可见文字，只放图标").toBe("");
  expect((closeButton.getAttribute("aria-label") ?? "").trim().length, "收起按钮有读屏名字").toBeGreaterThan(0);
  const buttonTexts = within(summary).queryAllByRole("button").map((button) => button.textContent.trim());
  expect(RETIRED_PAGE_ALERT_ACTION_KEYS.map((key) => t(locale, key)).filter((label) => buttonTexts.includes(label)), "不再有「查看」「关闭」文字按钮").toEqual([]);
}

function expectViewing(spec: AgentSpec): void {
  expect(screen.getByTestId("conversation-view").textContent, `开着的是${spec.name}的对话`).toContain(spec.name);
}

function expectCopyFollowsDictionary(locale: Locale, copy: string): void {
  expect(findForbiddenWords(copy), "不出现禁用词").toEqual([]);
  expect(HAN_RE.test(stripNames(copy, SCENE_NAMES)), "除了名字以外的中文只在中文界面出现").toBe(locale === "zh-CN");
  expect(PROJECT_NAMES.filter((name) => copy.includes(name)), "项目名不进这一行").toEqual([]);
}

const MULTI_SUMMARY_CASES = [
  { device: "desktop", locale: "en" },
  { device: "iphone_standalone", locale: "zh-CN" },
] as const satisfies readonly { device: SummaryDevice; locale: Locale }[];

it.each(MULTI_SUMMARY_CASES)("$device，$locale：别的 3 个 AI 等你、1 个出错，顶部只有一行，按状态写个数（3 个等你、1 个出错），不写名字、不一条一行", async ({ device, locale }) => {
  const board = await inViewedConversation(device, SCENE, locale);
  const others = [LEAD, DESIGNER, PLANNER, CHECKER];
  needsYou(board, LEAD, NEEDS_APPROVAL);
  needsYou(board, DESIGNER, NEEDS_ANSWER);
  needsYou(board, PLANNER, NEEDS_LOGIN);
  needsYou(board, CHECKER, HAS_ERROR);

  const summary = await theSummary(board, (copy) => countPattern(locale, 3).test(copy) && countPattern(locale, 1).test(copy), "写着 3 个等你、1 个出错");
  const copy = visibleCopyOf(summary);
  expect(copy, "写明数的是 AI").toMatch(THREE_AIS[locale]);
  expect(copy, "写状态词：等你").toContain(t(locale, "board.status_waiting"));
  expect(copy, "写状态词：出错").toContain(t(locale, "board.status_error"));
  expect([4, 5].filter((count) => countPattern(locale, count).test(copy)), "不另写总数，正在看的对接也不算").toEqual([]);
  expect(namesIn(regionCopy(locale), [VIEWED, ...others]), "多个时顶部不写 AI 名（不一条一行）").toEqual([]);
  expect(screen.queryAllByTestId("page-alert"), "不再给每个 AI 各出一条").toEqual([]);
  expectCopyFollowsDictionary(locale, copy);
  expectUnobtrusive(summary);
  expectIconDismiss(locale, summary);
});

it.each(MULTI_SUMMARY_CASES)("$device，$locale：别的 3 个 AI 都是出错、没有一个在等你，汇总只写「3 个 AI 出错」，不写等你、不重复写第二段出错", async ({ device, locale }) => {
  const board = await inViewedConversation(device, SCENE, locale);
  for (const spec of [LEAD, DESIGNER, CHECKER]) needsYou(board, spec, HAS_ERROR);

  const summary = await theSummary(board, (copy) => countPattern(locale, 3).test(copy), "写着 3 个出错");
  const expectedLead = `${t(locale, "board.page_alert_summary_lead", { count: 3 })}${t(locale, "board.status_error")}`;
  const expectedVisible = device === "desktop" ? expectedLead : "3";
  const visibleReason = device === "desktop" ? "电脑宽度屏幕上照旧显示整句" : "手机宽度屏幕上只显示数字 3";
  expect(partOf(summary, "page-alert-summary-open").textContent.trim(), visibleReason).toBe(expectedVisible);
  expect(partOf(summary, "page-alert-summary-open").getAttribute("aria-label"), "读屏整句只写 3 个 AI 出错").toBe(expectedLead);
  expect(
    [...summary.querySelectorAll("[data-summary-status]")].map((el) => el.getAttribute("data-summary-status")),
    "只有一个 error 状态词，不重复拼第二段出错、也不混进等你",
  ).toEqual(["error"]);
  expect(summary.querySelector(".status-dot--error")).not.toBeNull();
  expect(summary.querySelector(".status-dot--waiting")).toBeNull();
  expect(visibleCopyOf(summary)).not.toContain(t(locale, "board.status_waiting"));
  expect(namesIn(regionCopy(locale), [VIEWED, LEAD, DESIGNER, CHECKER])).toEqual([]);
  expectCopyFollowsDictionary(locale, visibleCopyOf(summary));
});

it.each([
  { device: "desktop", locale: "zh-CN", attention: HAS_ERROR, word: "board.status_error" },
  { device: "iphone_standalone", locale: "zh-CN", attention: NEEDS_APPROVAL, word: "board.status_waiting" },
  { device: "desktop", locale: "en", attention: NEEDS_LOGIN, word: "board.status_waiting" },
] satisfies readonly { device: SummaryDevice; locale: Locale; attention: Attention; word: "board.status_error" | "board.status_waiting" }[])(
  "只有 1 个（$device，$locale）：摘要写「AI 名 + 状态词」，不写项目名、不写个数，也不自动跳走；点整行直接进它的对话，进去以后顶部不再提它",
  async ({ device, locale, attention, word }) => {
    const board = await inViewedConversation(device, SCENE, locale);
    needsYou(board, CHECKER, attention);
    const summary = await summaryNaming(board, CHECKER);
    const copy = visibleCopyOf(summary);
    expect(copy, "写状态词").toContain(t(locale, word));
    expect(/\d/u.test(stripNames(copy, SCENE_NAMES)), "只有 1 个时不写个数").toBe(false);
    expectCopyFollowsDictionary(locale, copy);
    expectUnobtrusive(summary);
    expectIconDismiss(locale, summary);
    expectViewing(VIEWED);

    await board.press(partOf(summary, "page-alert-summary-open"));
    await waitFor(() => { expectViewing(CHECKER); });
    expect(screen.queryByRole("dialog"), "直接进对话，不拉出左栏").toBeNull();
    await expectNoSummarySoon("正在看它了，顶部不再提它");
    expect((await leftRowOf(board, CHECKER)).getAttribute("aria-selected"), "左栏里它那一行变成选中").toBe("true");
  },
);

it("没打开任何对话（电脑）：提醒来了只出摘要、不自动跳走，点「×」收起也不跳进那个 AI", async () => {
  const board = await startSummaryBoard("desktop", SCENE, "zh-CN");
  needsYou(board, CHECKER, HAS_ERROR);
  const summary = await summaryNaming(board, CHECKER);
  expect(screen.queryByTestId("conversation-view"), "提醒来了不自动跳走").toBeNull();

  await dismiss(board, summary);
  expect(screen.queryByTestId("conversation-view"), "点 × 不跳到这个 AI").toBeNull();
});

it("没打开任何对话（iPhone）：满屏就是对话列表，列表里标着出错，顶部不再重复出摘要", async () => {
  const board = await startSummaryBoard("iphone_standalone", SCENE, "zh-CN");
  needsYou(board, CHECKER, HAS_ERROR);

  await waitFor(async () => { expect((await leftRowOf(board, CHECKER)).getAttribute("aria-label")).toContain(t("zh-CN", "board.status_error")); });
  expect(shownSummaries(), "满屏列表不出摘要").toEqual([]);
  expect(screen.queryByTestId("conversation-view"), "也不自动跳走").toBeNull();
});

async function dismiss(board: SummaryBoard, summary: HTMLElement): Promise<void> {
  await board.press(partOf(summary, "page-alert-summary-dismiss"));
  await expectNoSummarySoon("点「×」后摘要收起");
}

it.each(["desktop", "iphone_standalone"] as const)("点「×」收起（%s）：那一刻的事不再提，别的 AI 答完一轮、正在看的 AI 变化都不让它出来；之后有新的 AI 出错或等你，摘要重新出来，旧的照算", async (device) => {
  const board = await inViewedConversation(device, SCENE);
  const waitingWord = t(board.locale, "board.status_waiting");
  const errorWord = t(board.locale, "board.status_error");
  needsYou(board, LEAD, NEEDS_ANSWER);
  await dismiss(board, await summaryNaming(board, LEAD));

  finishTurn(board, [DESIGNER]);
  settle(board, VIEWED, "idle");
  await headerSays(t(board.locale, "board.status_idle"));
  expect(shownSummaries(), "点 × 那一刻的事没变，摘要不出来").toEqual([]);

  needsYou(board, CHECKER, HAS_ERROR);
  const back = await theSummary(board, (copy) => copy.includes(errorWord), "新的 AI 出错，重新出来");
  expect(visibleCopyOf(back), "总控助手还在等你，照样算进去").toContain(waitingWord);

  await dismiss(board, back);
  needsYou(board, PLANNER, NEEDS_APPROVAL);
  const again = await theSummary(board, (copy) => countPattern(board.locale, 2).test(copy), "新的 AI 等你，重新出来，加上总控助手共 2 个等你");
  expect(visibleCopyOf(again), "测试工人还在出错，照样算进去").toContain(errorWord);
});

it("多个时点整行（iPhone 手指）：拉出左栏（对话列表抽屉），有事的两个 AI 都在里面；不跳进任何一个对话", async () => {
  const board = await inViewedConversation("iphone_standalone", SCENE);
  needsYou(board, LEAD, NEEDS_ANSWER);
  needsYou(board, CHECKER, HAS_ERROR);
  const summary = await theSummary(board, (copy) => copy.includes(t(board.locale, "board.status_error")) && copy.includes(t(board.locale, "board.status_waiting")), "写着等你和出错");
  await board.press(partOf(summary, "page-alert-summary-open"));

  const drawer = await screen.findByRole("dialog");
  const list = await within(drawer).findByTestId("project-list");
  for (const spec of [LEAD, CHECKER]) {
    const toggle = within(list).getByTestId(`project-row-${spec.project.id}`).querySelector('[aria-expanded="false"]');
    if (toggle instanceof HTMLElement) await board.press(toggle);
    expect(await within(list).findByTestId(`agent-row-${spec.id}`), `左栏里有 ${spec.name}`).toBeTruthy();
  }
  expectViewing(VIEWED);
});

it("多个时点整行（电脑鼠标）：左栏本来就开着，不跳进任何一个对话", async () => {
  const board = await inViewedConversation("desktop", SCENE);
  needsYou(board, LEAD, NEEDS_ANSWER);
  needsYou(board, CHECKER, HAS_ERROR);
  const summary = await theSummary(board, (copy) => copy.includes(t(board.locale, "board.status_error")) && copy.includes(t(board.locale, "board.status_waiting")), "写着等你和出错");
  await board.press(partOf(summary, "page-alert-summary-open"));

  expectViewing(VIEWED);
  expect(screen.getByTestId("sidebar-project-list"), "左栏开着").toBeTruthy();
});
