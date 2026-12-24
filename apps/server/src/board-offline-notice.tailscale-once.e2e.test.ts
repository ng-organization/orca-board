import { t, type Locale } from "@orca-board/i18n";
import { expect, it } from "vitest";
import {
  BOARD_EVENTS_PATH,
  DESKTOP,
  HEALTH_PATH,
  LOCALES,
  OPEN_AGENT_ID,
  PHONE,
  REPLY_AGENT_ID,
  conversationEventsPath,
  loseHost,
  loseNetwork,
  markReadPath,
  openConversation,
  pinPath,
  pressHeaderMenuItem,
  readAlertState,
  waitForFailures,
  waitForMessages,
  withTailscaleBoard,
  type AlertState,
  type BoardDevice,
  type ConversationLines,
  type OpenTailscaleBoard,
  type TailscaleBoard,
} from "./board-offline-notice-tailscale-test-fixture.ts";

// #968 验收预写（第 1 条）：断线时同一时刻可见页面上「Tailscale」提示只出现一次，断线黄条和出错提示都还在。
// 真实路径（都在真浏览器里跑真后台，手机 390×844 hasTouch 用 .tap()，桌面 1280×800 用鼠标，中英文各一遍）：
// - 后台连不上（手机 Tailscale 断了，浏览器仍算在线）：对话开着时连接全断，黄条带上 Tailscale 提示；
//   这时在对话页头菜单点「置顶」，请求连不上，红条「连不上后台」出现。现在的代码红条也拼上 Tailscale 提示，页面上出现两次。
// - 手机没网（浏览器判离线）：对话开着时连接全断，什么都不点，黄条和对话区红条都带 Tailscale 提示；
//   再切到另一段「干完没看」的对话（看板顺手标已查看、读新对话都失败），页面上一共出现三次。

const LINES: ConversationLines = {
  owner: "请把断线时的提示整理一下：先在手机上复现，再动手改；中英文都要核对，别漏掉「后台连不上」和「手机没网」两种情况。",
  ai: "好的。我先在 390×844 的手机视口里断开连接，再点「置顶」、切换对话，看同一时刻页面上会出现几条提示，整理好结果再告诉你。",
};

function describeState(state: AlertState): string {
  return JSON.stringify(state);
}

/**
 * Waits until the board has handled the cut (both streams failed at least twice), has its reachability verdict
 * (with the browser still online that takes a failed `/health` probe; offline it is immediate) and shows the yellow notice.
 */
async function waitForDisconnectedWithHint(board: TailscaleBoard, browserOnline: boolean): Promise<AlertState> {
  await waitForFailures(board, BOARD_EVENTS_PATH, 2);
  await waitForFailures(board, conversationEventsPath(OPEN_AGENT_ID), 2);
  await waitForFailures(board, HEALTH_PATH, browserOnline ? 1 : 0);
  await expect.poll(async () => {
    const state = await readAlertState(board.page);
    return state.offline.length === 1 && state.tailscale >= 1;
  }, { message: `${board.tag}: 断开后出现断线黄条，页面上有 Tailscale 提示`, timeout: 8_000 }).toBe(true);
  return readAlertState(board.page);
}

function expectOfflineNoticeKept(state: AlertState, locale: Locale, tag: string): void {
  expect.soft(state.offline.length, `${tag}: 断线黄条仍可见（${describeState(state)}）`).toBe(1);
  expect.soft(state.offline.join(" "), `${tag}: 断线黄条仍写着「${t(locale, "board.offline_notice")}」`).toContain(t(locale, "board.offline_notice"));
}

function expectSingleHint(state: AlertState, tag: string): void {
  expect.soft(state.tailscale, `${tag}: 同一时刻可见页面上 Tailscale 提示只出现一次（${describeState(state)}）`).toBe(1);
}

async function runPinWhileHostUnreachable(open: OpenTailscaleBoard, device: BoardDevice, locale: Locale): Promise<void> {
  const board = await open(device, locale);
  await openConversation(board, OPEN_AGENT_ID);
  await waitForMessages(board);
  await loseHost(board);
  const before = await waitForDisconnectedWithHint(board, true);
  expectSingleHint(before, `${board.tag} 后台连不上、还没操作`);

  await pressHeaderMenuItem(board, t(locale, "board.pin_item_title"));
  await waitForFailures(board, pinPath(OPEN_AGENT_ID), 1);
  await expect.poll(async () => (await readAlertState(board.page)).banner.length, {
    message: `${board.tag}: 点「置顶」连不上后台，出错红条出现`, timeout: 5_000,
  }).toBe(1);
  const after = await readAlertState(board.page);
  const tag = `${board.tag} 后台连不上时点「置顶」失败`;
  expectOfflineNoticeKept(after, locale, tag);
  expect.soft(after.banner.join(" "), `${tag}: 出错红条仍写着「${t(locale, "board.error_backend_unreachable")}」`).toContain(t(locale, "board.error_backend_unreachable"));
  expectSingleHint(after, tag);
  await board.page.context().close();
}

async function runSwitchWhileNetworkOffline(open: OpenTailscaleBoard, device: BoardDevice, locale: Locale): Promise<void> {
  const board = await open(device, locale);
  await openConversation(board, OPEN_AGENT_ID);
  await waitForMessages(board);
  await loseNetwork(board);
  const idle = await waitForDisconnectedWithHint(board, false);
  expectSingleHint(idle, `${board.tag} 手机没网、对话开着、什么都没点`);

  await openConversation(board, REPLY_AGENT_ID);
  await waitForFailures(board, markReadPath(REPLY_AGENT_ID), 1);
  await waitForFailures(board, conversationEventsPath(REPLY_AGENT_ID), 2);
  const errorText = t(locale, "board.error_backend_unreachable");
  await expect.poll(async () => {
    const state = await readAlertState(board.page);
    return [...state.banner, ...state.conversationError].join(" ").includes(errorText);
  }, { message: `${board.tag}: 切对话失败后出现「${errorText}」`, timeout: 5_000 }).toBe(true);
  const after = await readAlertState(board.page);
  const tag = `${board.tag} 手机没网时切到另一段对话`;
  expectOfflineNoticeKept(after, locale, tag);
  expect.soft([...after.banner, ...after.conversationError].join(" "), `${tag}: 出错提示仍可见`).toContain(errorText);
  expectSingleHint(after, tag);
  await board.page.context().close();
}

/** Runs `scenario` in its own window for `locale`; returns how many finished. */
async function runForLocale(device: BoardDevice, locale: Locale, scenario: (open: OpenTailscaleBoard, device: BoardDevice, locale: Locale) => Promise<void>): Promise<number> {
  let finished = 0;
  await withTailscaleBoard(LINES, async (open) => {
    await scenario(open, device, locale);
    finished += 1;
  });
  return finished;
}

it.each(LOCALES)("#968 第 1 条（手机 390×844 触屏 .tap()，%s）：后台连不上时点「置顶」失败，页面上 Tailscale 提示只出现一次，黄条红条都还在", async (locale) => {
  expect(await runForLocale(PHONE, locale, runPinWhileHostUnreachable), "本条语言跑完").toBe(1);
});

it.each(LOCALES)("#968 第 1 条（桌面 1280×800，%s）：后台连不上时点「置顶」失败，页面上 Tailscale 提示只出现一次，黄条红条都还在", async (locale) => {
  expect(await runForLocale(DESKTOP, locale, runPinWhileHostUnreachable), "本条语言跑完").toBe(1);
});

it.each(LOCALES)("#968 第 1 条（手机 390×844 触屏 .tap()，%s）：手机没网时对话开着、再切到另一段对话，页面上 Tailscale 提示只出现一次，断线状态与出错提示都还在", async (locale) => {
  expect(await runForLocale(PHONE, locale, runSwitchWhileNetworkOffline), "本条语言跑完").toBe(1);
});

it.each(LOCALES)("#968 第 1 条（桌面 1280×800，%s）：手机没网时对话开着、再切到另一段对话，页面上 Tailscale 提示只出现一次，断线状态与出错提示都还在", async (locale) => {
  expect(await runForLocale(DESKTOP, locale, runSwitchWhileNetworkOffline), "本条语言跑完").toBe(1);
});
