// @vitest-environment happy-dom
// 看板顶部「页头下一行摘要」：什么算进去、什么时候消失。整个看板跑在 happy-dom 里，假后台 + 假事件流。
// - 只数「别的 AI」里「等你」（要批准 / 要回答 / 要登录）和「出错」的；正在看的那个 AI 不管什么状态都不算；答完一轮（待查看）不算，只在左栏标；
// - 不存提醒，每次照左栏那份 AI 列表现算：终端关掉 / 被收走（agent_removed）立即少数一个，状态解决（处理中 / 完成）立即不算，都不用点关闭、不靠倒计时；
// - 不管几个 AI 有事，顶部永远只有一行：1 个时写它的名字和状态词，多个时按状态分别写个数，不写 AI 名、不写项目名。
// 文案、点击、「×」、读屏播报见 BoardApp.page-alert-summary-actions.test.tsx；算法本身（哪种状态算、收起后什么时候再出来）见 alerts/page-alert-summary.test.ts；
// 真浏览器里的排版（不挡对话最后一行、一行高、卡片样式、状态词不折行、深浅配色）见 apps/server/src/testing/board-page-alert-summary.e2e.test.ts。
//
// 对外约定（文字一律走 @orca-board/i18n 双语词典，状态词用 board.status_*）：
// - 顶部提醒区 role="region"、读屏名字 board.page_alert_region_aria；
// - 摘要行 data-testid="page-alert-summary"，挂在这一行卡片本身上（真浏览器量它的圆角、边框、底色、高度），同一时间最多显示一个；
// - 摘要行 role="status"（礼貌播报），不用 role="alert"、aria-live="assertive"；
// - 整行可点的按钮 data-testid="page-alert-summary-open"，收起按钮 data-testid="page-alert-summary-dismiss"（只放图标，读屏名字走词典）；
// - 「正在看某个 AI」= 对话页开着这个 AI，且没切到设备页、工单页等别的页面。
import { t } from "@orca-board/i18n";
import { screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { visibleCopyOf } from "./board-alerts-copy-test-fixture.ts";
import type { AgentSpec, ProjectSpec } from "./board-alerts-data-test-fixture.ts";
import { resetBoardBetweenTests } from "./board-alerts-render-test-fixture.tsx";
import {
  HAS_ERROR, IMMEDIATE_MS, MANY_ZH, NEEDS_ANSWER, NEEDS_APPROVAL, NEEDS_LOGIN,
  closeTerminal, countPattern, expectNoSummarySoon, finishTurn, inViewedConversation, leftRowOf, needsYou, openConversation, openDevicesPage,
  regionCopy, settle, summaryNaming, theSummary, type Attention, type SummaryBoard, type SummaryDevice, type SummaryScene,
} from "./board-page-alert-summary-test-fixture.tsx";

// 场景：交办人开着「对接」的对话；两个项目下另有 5 个 AI，开始时都在处理中或已完成，顶部什么都没有。
const FACTORY: ProjectSpec = { id: "local:m1:aaaaaaaaaaaaaaaa", name: "社交内容工厂" };
const REBUILD: ProjectSpec = { id: "local:m1:bbbbbbbbbbbbbbbb", name: "看板重构" };
const VIEWED: AgentSpec = { id: "m1:t1", name: "对接", project: REBUILD, status: "working" };
const COORDINATOR: AgentSpec = { id: "m1:t2", name: "总控助手", project: FACTORY, status: "idle" };
const COVER_ARTIST: AgentSpec = { id: "m1:t3", name: "封面出图工人", project: FACTORY, status: "working" };
const STYLIST: AgentSpec = { id: "m1:t5", name: "样式工人", project: REBUILD, status: "idle" };
const API_WORKER: AgentSpec = { id: "m1:t6", name: "接口工人", project: REBUILD, status: "working" };
const SCHEDULER: AgentSpec = { id: "m1:t8", name: "日程同步工人", project: FACTORY, status: "idle" };
const SCENE: SummaryScene = { viewed: VIEWED, agents: [VIEWED, COORDINATOR, COVER_ARTIST, STYLIST, API_WORKER, SCHEDULER] };

resetBoardBetweenTests();

const LEAVES = {
  "切到别的 AI 的对话": (board: SummaryBoard) => openConversation(board, API_WORKER),
  "切到设备页": openDevicesPage,
} as const;

it.each([
  { device: "desktop", attention: NEEDS_APPROVAL, label: "要批准", leave: "切到别的 AI 的对话" },
  { device: "desktop", attention: HAS_ERROR, label: "出错", leave: "切到设备页" },
  { device: "iphone_standalone", attention: NEEDS_LOGIN, label: "要登录", leave: "切到设备页" },
  { device: "iphone_standalone", attention: HAS_ERROR, label: "出错", leave: "切到别的 AI 的对话" },
] satisfies readonly { device: SummaryDevice; attention: Attention; label: string; leave: keyof typeof LEAVES }[])(
  "$device：正在看对接的对话时它进入「$label」，顶部不算它；别的 AI 出错照常写出来；$leave 以后对接再进入「$label」才上顶部",
  async ({ device, attention, leave }) => {
    const board = await inViewedConversation(device, SCENE);
    needsYou(board, VIEWED, attention);
    needsYou(board, STYLIST, HAS_ERROR);
    await summaryNaming(board, STYLIST);
    expect(regionCopy(board.locale), "正在看的对接不给自己弹").not.toContain(VIEWED.name);
    expect(regionCopy(board.locale), "正在看的对接不算进个数").not.toMatch(MANY_ZH);
    expect(screen.getByTestId("conversation-view").textContent, "还停在对接的对话").toContain(VIEWED.name);

    settle(board, STYLIST, "working");
    await expectNoSummarySoon("样式工人恢复了；对接虽然还要你动手，但正在看它，顶部什么都不出");

    await LEAVES[leave](board);
    settle(board, VIEWED, "working");
    needsYou(board, VIEWED, attention);
    await summaryNaming(board, VIEWED);
  },
);

it.each(["desktop", "iphone_standalone"] as const)("%s：别的 AI 答完一轮（单条和后台合并的一条），顶部不算它们，左栏照常标「待查看」", async (device) => {
  const board = await inViewedConversation(device, SCENE);
  const finished = [COVER_ARTIST, API_WORKER, SCHEDULER];
  finishTurn(board, [COVER_ARTIST]);
  finishTurn(board, [API_WORKER, SCHEDULER]);
  needsYou(board, COORDINATOR, NEEDS_ANSWER);
  await summaryNaming(board, COORDINATOR);
  const copy = regionCopy(board.locale);
  expect(finished.filter((spec) => copy.includes(spec.name)), "答完一轮的不上顶部").toEqual([]);
  expect(copy, "顶部不出「待查看」").not.toContain(t(board.locale, "board.status_new_reply"));
  expect(copy, "答完一轮的不算进个数").not.toMatch(MANY_ZH);

  for (const spec of finished) {
    const row = await leftRowOf(board, spec);
    expect(row.getAttribute("aria-label"), `左栏里 ${spec.name} 标着「待查看」`).toContain(t(board.locale, "board.status_new_reply"));
  }
});

it.each(["desktop", "iphone_standalone"] as const)("%s：3 个 AI 等你、1 个出错，终端一个个被收走，摘要不用点关闭就立即跟着减，减到一个写它的名字，减到零消失", async (device) => {
  const board = await inViewedConversation(device, SCENE);
  const { locale } = board;
  for (const spec of [COORDINATOR, COVER_ARTIST, SCHEDULER]) needsYou(board, spec, NEEDS_ANSWER);
  needsYou(board, STYLIST, HAS_ERROR);
  await theSummary(board, (copy) => countPattern(locale, 3).test(copy) && countPattern(locale, 1).test(copy), "写着 3 个等你、1 个出错");

  closeTerminal(board, SCHEDULER);
  await theSummary(board, (copy) => countPattern(locale, 2).test(copy) && !countPattern(locale, 3).test(copy), "立即减成 2 个等你", IMMEDIATE_MS);

  closeTerminal(board, COVER_ARTIST);
  closeTerminal(board, COORDINATOR);
  const one = await theSummary(board, (copy) => copy.includes(STYLIST.name), "只剩出错的样式工人", IMMEDIATE_MS);
  expect([COORDINATOR, COVER_ARTIST, SCHEDULER].filter((spec) => visibleCopyOf(one).includes(spec.name)), "收走的都不在摘要里").toEqual([]);

  closeTerminal(board, STYLIST);
  await expectNoSummarySoon("最后一个出错的也被收走，摘要消失");
});

it.each(["desktop", "iphone_standalone"] as const)("%s：3 个 AI 都在等你、没有出错的，收走一个立即写 2 个，再收走一个写剩下那个的名字，最后一个收走摘要消失", async (device) => {
  const board = await inViewedConversation(device, SCENE);
  const { locale } = board;
  const errorWord = t(locale, "board.status_error");
  for (const spec of [COORDINATOR, COVER_ARTIST, SCHEDULER]) needsYou(board, spec, NEEDS_ANSWER);
  const three = await theSummary(board, (copy) => countPattern(locale, 3).test(copy), "写着 3 个等你");
  expect(visibleCopyOf(three), "没有出错的就不写出错").not.toContain(errorWord);

  closeTerminal(board, SCHEDULER);
  const two = await theSummary(board, (copy) => countPattern(locale, 2).test(copy), "立即减成 2 个", IMMEDIATE_MS);
  expect(visibleCopyOf(two), "收走的那个不再算").not.toMatch(countPattern(locale, 3));

  closeTerminal(board, COVER_ARTIST);
  const one = await theSummary(board, (copy) => copy.includes(COORDINATOR.name), "只剩总控助手", IMMEDIATE_MS);
  expect(visibleCopyOf(one), "剩下的那个写着等你").toContain(t(locale, "board.status_waiting"));
  expect([COVER_ARTIST, SCHEDULER].filter((spec) => visibleCopyOf(one).includes(spec.name)), "收走的都不在摘要里").toEqual([]);

  closeTerminal(board, COORDINATOR);
  await expectNoSummarySoon("减到零，摘要消失");
});

it.each([
  { device: "desktop", attention: NEEDS_APPROVAL, errorTurns: "working", waitingTurns: "idle" },
  { device: "iphone_standalone", attention: NEEDS_LOGIN, errorTurns: "idle", waitingTurns: "working" },
] satisfies readonly { device: SummaryDevice; attention: Attention; errorTurns: "working" | "idle"; waitingTurns: "working" | "idle" }[])(
  "$device：两个 AI 有事，出错的变成 $errorTurns，摘要立即只写另一个的名字；等你的变成 $waitingTurns，摘要立即消失，不用点关闭、不靠倒计时",
  async ({ device, attention, errorTurns, waitingTurns }) => {
    const board = await inViewedConversation(device, SCENE);
    const errorWord = t(board.locale, "board.status_error");
    needsYou(board, COORDINATOR, attention);
    needsYou(board, STYLIST, HAS_ERROR);
    await theSummary(board, (copy) => copy.includes(t(board.locale, "board.status_waiting")) && copy.includes(errorWord), "同时写着等你和出错");

    settle(board, STYLIST, errorTurns);
    const left = await theSummary(board, (copy) => copy.includes(COORDINATOR.name), "只剩总控助手", IMMEDIATE_MS);
    expect(visibleCopyOf(left), "恢复了的不再算").not.toContain(STYLIST.name);
    expect(visibleCopyOf(left), "恢复了的出错不再写").not.toContain(errorWord);

    settle(board, COORDINATOR, waitingTurns);
    await expectNoSummarySoon("没有要算的 AI，摘要消失");
  },
);
