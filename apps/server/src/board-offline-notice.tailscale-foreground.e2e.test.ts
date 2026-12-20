import type { Locale } from "@orca-board/i18n";
import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import {
  BOARD_EVENTS_PATH,
  HEALTH_PATH,
  LOCALES,
  OPEN_AGENT_ID,
  PHONE,
  loseHost,
  openConversation,
  readAlertState,
  waitForFailures,
  waitForMessages,
  withTailscaleBoard,
  type AlertState,
  type ConversationLines,
  type OpenTailscaleBoard,
  type TailscaleBoard,
} from "./board-offline-notice-tailscale-test-fixture.ts";
import { settleRendering } from "./board-offline-notice-test-fixture.ts";
import { dispatchVisibility } from "./board-quota-measure-test-fixture.ts";

// #968 验收预写（第 2 条，对照 iphone-pitfalls.md 第 6 条）：手机切到后台再切回来（visibilitychange 隐藏→显示），
// 看板马上重连，回到页面头 2 秒（#720 的宽限）里不同时出黄条红条；任何时刻 Tailscale 提示不超过一次。
// - 网络在后台时已恢复：切回来立即重连成功，之后也不出断线黄条；
// - 切回来时后台仍连不上（Tailscale 还断着）：宽限内不同时出黄条红条，宽限过后断线黄条照常出现、不丢。
// 页面时钟装上并停住，只由测试往前拨（切回来那一刻不拨钟，看到的新连接只能是「切回可见页面」触发的）。

const LINES: ConversationLines = {
  owner: "我先锁屏去开个会，回来再看你的结果；要是这期间连不上，别一回来就满屏报错。",
  ai: "明白。你切回来时我会马上重新连上；真连不上，过两秒再提示「连接已断开」，不会一下子冒出一堆红条。",
};
const STEP_MS = 400;
const BACKGROUND_MS = 30_000;
const WATCH_MS = 4_000;
const FOREGROUND_GRACE_MS = 2_000;

interface Sample {
  readonly elapsedMs: number;
  readonly state: AlertState;
}

async function pageNow(page: Page): Promise<number> {
  return z.number().parse(await page.evaluate("Date.now()"));
}

function hasRed(state: AlertState): boolean {
  return state.banner.length > 0 || state.conversationError.length > 0;
}

/** Reads the page every STEP_MS of page time from the moment it came back, for WATCH_MS. */
async function watchAfterReturn(page: Page): Promise<readonly Sample[]> {
  const samples: Sample[] = [];
  for (let elapsedMs = 0; elapsedMs <= WATCH_MS; elapsedMs += STEP_MS) {
    samples.push({ elapsedMs, state: await readAlertState(page) });
    await page.clock.runFor(STEP_MS);
  }
  return samples;
}

interface BackgroundSteps {
  /** What goes wrong right after the page is hidden. */
  readonly cut: () => Promise<void>;
  /** What comes back while the page is still hidden (nothing when the host stays unreachable). */
  readonly restore?: () => Promise<void>;
}

/**
 * Advances the paused clock through `durationMs` in STEP_MS slices (below the 500 ms minimum reconnect backoff)
 * and waits for every started event-stream fetch to fail and settle before advancing again, so no retry races
 * past `restore()` or stays in flight when the page returns to the foreground.
 */
async function advanceBackgroundClock(board: TailscaleBoard, durationMs: number): Promise<void> {
  let seenStarted = (await board.eventFetches()).started;
  for (let elapsedMs = 0; elapsedMs < durationMs; elapsedMs += STEP_MS) {
    await board.page.clock.runFor(Math.min(STEP_MS, durationMs - elapsedMs));
    const counts = await board.eventFetches();
    if (counts.started > seenStarted) {
      await expect.poll(async () => (await board.eventFetches()).inFlight, {
        message: `${board.tag}: in-flight event-stream retry should settle before advancing the clock`, timeout: 8_000,
      }).toBe(0);
      await waitForFailures(board, BOARD_EVENTS_PATH, counts.started);
      await settleRendering(board.page);
      seenStarted = counts.started;
    }
  }
}

/**
 * Hides the page, cuts the connection, waits for the open stream to fail and schedule its backoff timer,
 * steps 30 s of page time in the background (waiting for each retry to fail and settle), optionally restores
 * the connection, then brings the page back; resolves once the board has sent a new event-stream request.
 */
async function backgroundAndReturn(board: TailscaleBoard, steps: BackgroundSteps): Promise<void> {
  const { page } = board;
  await page.clock.pauseAt((await pageNow(page)) + 1_000);
  await dispatchVisibility(page, "hidden");
  await steps.cut();
  await waitForFailures(board, BOARD_EVENTS_PATH, 1);
  await settleRendering(page);
  await advanceBackgroundClock(board, BACKGROUND_MS);
  await waitForFailures(board, BOARD_EVENTS_PATH, 2);
  await steps.restore?.();
  const sentBefore = board.net.sent(BOARD_EVENTS_PATH);
  await dispatchVisibility(page, "visible");
  await expect.poll(() => board.net.sent(BOARD_EVENTS_PATH), {
    message: `${board.tag}: 切回可见页面立即重连（页面时钟没拨，新的事件流请求只能是切回可见页面触发的）`, timeout: 3_000,
  }).toBeGreaterThan(sentBefore);
}

function expectNoYellowAndRedTogether(samples: readonly Sample[], tag: string): void {
  const together = samples.filter((s) => s.elapsedMs < FOREGROUND_GRACE_MS && s.state.offline.length > 0 && hasRed(s.state));
  expect.soft(together, `${tag}: 回到页面头 2 秒内不同时出黄条红条`).toEqual([]);
  const repeatedHint = samples.filter((s) => s.state.tailscale > 1);
  expect.soft(repeatedHint, `${tag}: 任何时刻 Tailscale 提示不超过一次`).toEqual([]);
}

async function openWithClock(open: OpenTailscaleBoard, locale: Locale): Promise<TailscaleBoard> {
  const board = await open(PHONE, locale, { clock: true });
  await openConversation(board, OPEN_AGENT_ID);
  await waitForMessages(board);
  return board;
}

it("#968 第 2 条（手机 390×844 触屏，中英文）：切后台期间网络恢复，切回可见页面立即重连，不同时出黄条红条，之后也没有断线黄条", async () => {
  let finished = 0;
  await withTailscaleBoard(LINES, async (open) => {
    for (const locale of LOCALES) {
      const board = await openWithClock(open, locale);
      const isCut = (url: URL): boolean => url.pathname === BOARD_EVENTS_PATH || url.pathname === HEALTH_PATH;
      await backgroundAndReturn(board, {
        cut: async () => {
          await board.page.route(isCut, (route) => route.abort("connectionrefused"));
          board.proxy.dropEvents();
        },
        restore: () => board.page.unroute(isCut),
      });
      const samples = await watchAfterReturn(board.page);
      const tag = `${board.tag} 后台期间网络恢复`;
      expectNoYellowAndRedTogether(samples, tag);
      expect.soft(samples.filter((s) => s.state.offline.length > 0 || hasRed(s.state)), `${tag}: 切回来立即连上，4 秒内既无黄条也无红条`).toEqual([]);
      await board.page.context().close();
      finished += 1;
    }
  });
  expect(finished, "中/英两组都跑完").toBe(LOCALES.length);
});

it("#968 第 2 条（手机 390×844 触屏，中英文）：切回可见页面时后台仍连不上，立即重连，头 2 秒不同时出黄条红条，之后断线黄条照常出现且 Tailscale 提示只一次", async () => {
  let finished = 0;
  await withTailscaleBoard(LINES, async (open) => {
    for (const locale of LOCALES) {
      const board = await openWithClock(open, locale);
      await backgroundAndReturn(board, { cut: () => loseHost(board) });
      const samples = await watchAfterReturn(board.page);
      const tag = `${board.tag} 切回来仍连不上`;
      expectNoYellowAndRedTogether(samples, tag);
      const last = samples.at(-1)?.state;
      expect.soft(last?.offline.length, `${tag}: 宽限过后断线黄条照常出现（${JSON.stringify(last)}）`).toBe(1);
      expect.soft(last?.tailscale, `${tag}: 宽限过后页面上 Tailscale 提示只出现一次`).toBe(1);
      await board.page.context().close();
      finished += 1;
    }
  });
  expect(finished, "中/英两组都跑完").toBe(LOCALES.length);
});
