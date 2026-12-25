import type { Page } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { setMockVisualViewportHeight } from "../board-u15-test-fixture.ts";
import {
  OPAQUE_STATUS_BAR_ENV, applyIosEnvironment, measureIosBar, type IosViewportSpec,
} from "./board-bottom-bar-ios-test-fixture.ts";
import { settleMotion, startBottomBarBoard, type BottomBarBoard } from "./board-bottom-bar-test-fixture.ts";
import { openFromList } from "./board-bottom-bar-tour-test-fixture.ts";

// #1842 打回的测试：
// - 从后台回来要重量：只有外壳带着行内高度（键盘开着）时，样式自己跟不上，才分得出有没有重量。
// - 状态栏透明时页面的初始包含块比屏幕矮一个状态栏（iOS 27.3 模拟器加到主屏幕量到：屏幕 874，100% 与 100dvh 都是 812）。

const KEYBOARD_VISIBLE_HEIGHT_PX = 443;
const SCREEN_HEIGHT_PX = 874;
const MAX_NON_SAFE_PADDING_PX = 16;

const TRANSLUCENT_SHORT_BLOCK_ENV: IosViewportSpec = {
  id: "translucent-short-containing-block",
  identity: "iphone-standalone",
  viewport: { width: 402, height: 812 },
  vhPx: SCREEN_HEIGHT_PX,
  dvhPx: 812,
  safeTopPx: 62,
  safeBottomPx: 34,
  standalone: true,
};

let board: Awaited<ReturnType<typeof startBottomBarBoard>> | null = null;
beforeAll(async () => { board = await startBottomBarBoard(); });
afterAll(async () => { await board?.close(); });

function sharedBoard(): BottomBarBoard {
  if (board === null) throw new Error("the board did not start");
  return board;
}

/** 停在后台时键盘收了、可见高度回来了，但一个 resize、scroll 都没发；回到前台只来 visibilitychange。 */
async function closeKeyboardInBackground(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  })()`);
  await settleFrames(page);
  await page.evaluate(`(() => {
    window.__orcaU15VvState.height = ${String(OPAQUE_STATUS_BAR_ENV.viewport.height)};
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  })()`);
  await settleMotion(page);
}

async function composerBottom(page: Page): Promise<number> {
  const box = await page.getByTestId("message-composer").boundingBox();
  if (box === null) throw new Error("the composer is not on screen");
  return box.y + box.height;
}

it("工单埋错（从后台回来不重量）：对话页键盘开着切后台、键盘在后台收掉，回来后输入框回到可见屏幕底边", async () => {
  const page = await sharedBoard().openPhone();
  await applyIosEnvironment(page, OPAQUE_STATUS_BAR_ENV);
  await openFromList(page, "agent");
  await setMockVisualViewportHeight(page, KEYBOARD_VISIBLE_HEIGHT_PX);
  await expect.poll(() => composerBottom(page), { message: "键盘弹起：输入框贴着键盘" }).toBeLessThanOrEqual(KEYBOARD_VISIBLE_HEIGHT_PX + 1.5);

  await closeKeyboardInBackground(page);

  expect(
    Math.abs((await composerBottom(page)) - OPAQUE_STATUS_BAR_ENV.viewport.height),
    "回到前台：输入框底边贴着可见屏幕底边，不停在键盘原来的位置",
  ).toBeLessThanOrEqual(1.5);
});

it("工单「怎么算成功」第 3 条（#613 状态栏透明、页面从屏幕最顶上画起）：初始包含块比屏幕矮一个状态栏时，对话列表页底栏仍贴着屏幕底边", async () => {
  const page = await sharedBoard().openPhone();
  await applyIosEnvironment(page, TRANSLUCENT_SHORT_BLOCK_ENV);

  const bar = await measureIosBar(page, "page");
  const buttonGap = SCREEN_HEIGHT_PX - Math.max(...bar.buttons.map((button) => button.box.bottom));

  expect.soft(
    Math.abs(bar.barBottom - SCREEN_HEIGHT_PX),
    `底栏底边贴着屏幕底边，不空一截（实际 ${bar.barBottom.toFixed(1)}，屏幕 ${String(SCREEN_HEIGHT_PX)}）`,
  ).toBeLessThanOrEqual(1);
  expect.soft(buttonGap, "按钮让开底部安全区").toBeGreaterThanOrEqual(TRANSLUCENT_SHORT_BLOCK_ENV.safeBottomPx - 0.5);
  expect.soft(buttonGap, "底部安全区只让一次").toBeLessThanOrEqual(TRANSLUCENT_SHORT_BLOCK_ENV.safeBottomPx + MAX_NON_SAFE_PADDING_PX);
});
