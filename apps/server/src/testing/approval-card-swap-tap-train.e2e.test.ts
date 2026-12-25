import type { Page } from "playwright-core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ResolvedBoardDist } from "../board-browser-test-fixture.ts";
import { settleFrames } from "../board-composer-test-fixture.ts";
import { isAnswerPost } from "../board-observed-question-keys-page-test-fixture.ts";
import { resolveObservedBoardDist } from "../board-observed-question-keys-test-fixture.ts";
import {
  openSwapConversation,
  registerQueuedHookCard,
  withSwapBoardPage,
  withSwapTestBoard,
  type QueuedHookCard,
  type ScreenPoint,
} from "./approval-card-swap-double-tap-test-fixture.ts";
import { HandStartedClaude, bashCall, pullUntil } from "./stale-question-card-test-fixture.ts";

// 永远成立的话：换上来的卡，只有停下来（离上一下至少半秒）重新点的那一下才算数，连着点几下、页面卡不卡都一样；
// 半秒按手指碰到屏幕的时刻算，不按页面忙完了才处理到它的时刻算。

const QUEUED_COMMANDS = ["pnpm run stage:pack", "pnpm run prod:ship", "pnpm run prod:purge"] as const;
/** 比「双击算两下」的半秒略短的节奏：第二下落在保护期里，第三下离第二下也不到半秒。 */
const TAP_RHYTHM_MS = 450;
/** 半秒，留 20 毫秒给浏览器记时的零头。 */
const DELIBERATE_PAUSE_MS = 480;
const PAGE_BUSY_MS = 900;
/** 页面卡住前在控制台说的一声：这时新卡已经换上来，页面自己答不了话。 */
const PAGE_BUSY_SIGNAL = "swap-tap-train: page busy";
/** 第二下落点往旁边挪一点（还在按钮上）：手指两次落点不会一样，浏览器也就不把它记成双击。 */
const SECOND_TAP_SHIFT_PX = 60;

const TapSchema = z.object({ at: z.number(), card: z.string() });
const PageLogSchema = z.object({ taps: z.array(TapSchema), shownAt: z.record(z.string(), z.number()) });
type PageLog = z.infer<typeof PageLogSchema>;

let boardDist: ResolvedBoardDist | null = null;

beforeAll(async () => {
  boardDist = await resolveObservedBoardDist();
});

afterAll(async () => {
  await boardDist?.cleanup();
});

/** 页面里记下每一下点击碰到屏幕的时刻、落在哪张卡上，和每张卡第一次出现的时刻；`busyOn` 那张卡一出现，页面就卡住一阵。 */
async function recordTaps(page: Page, busyOn: string | null): Promise<void> {
  await page.evaluate(`(() => {
    const log = { taps: [], shownAt: {} };
    window.swapTapLog = log;
    const cardIdOf = (el) => (el?.closest('[data-testid^="approval-dock-q:"]')?.dataset.testid ?? "").replace("approval-dock-", "");
    window.addEventListener("click", (event) => { log.taps.push({ at: event.timeStamp, card: cardIdOf(event.target) }); }, true);
    new MutationObserver(() => {
      const id = cardIdOf(document.querySelector('[data-testid^="approval-dock-q:"]'));
      if (id === "" || log.shownAt[id] !== undefined) return;
      log.shownAt[id] = performance.now();
      if (id !== ${JSON.stringify(busyOn)}) return;
      console.info(${JSON.stringify(PAGE_BUSY_SIGNAL)});
      while (performance.now() - log.shownAt[id] < ${String(PAGE_BUSY_MS)});
    }).observe(document.body, { childList: true, subtree: true });
  })()`);
}

async function readPageLog(page: Page): Promise<PageLog> {
  return PageLogSchema.parse(await page.evaluate("window.swapTapLog"));
}

interface QueuedCardsOnPhone {
  readonly page: Page;
  readonly cards: readonly QueuedHookCard[];
  readonly point: ScreenPoint;
}

/** 手机上打开一个排着三张批准卡的 AI，停在第一张上；`point` 是第一张「允许」的正中间。 */
async function withQueuedCardsOnPhone(run: (opened: QueuedCardsOnPhone) => Promise<void>): Promise<void> {
  const ai = new HandStartedClaude(
    { address: "t2", name: "claude-release", pid: 189_601 },
    bashCall("toolu_stage_pack", "pnpm run stage:pack", "在临时目录里打包假构建产物"),
  );
  await withSwapTestBoard([ai.spec], boardDist?.distDir ?? "", async (board) => {
    await pullUntil(board, ai.agentId);
    const cards: QueuedHookCard[] = [];
    for (const command of QUEUED_COMMANDS) {
      cards.push(await registerQueuedHookCard(board, ai.agentId, {
        source: "hook",
        kind: "approval",
        approval: { toolName: "Bash", summary: "排队等批", command, inputPreview: null, suggestions: [] },
      }));
    }
    await withSwapBoardPage(board.server, "phone", async (page) => {
      await openSwapConversation(page, "phone", ai.agentId, ai.spec.name);
      const box = await page.getByTestId(`question-allow-once-${cardAt(cards, 0).id}`).boundingBox();
      if (box === null) throw new Error("the first card has no visible allow button");
      await run({ page, cards, point: { x: box.x + box.width / 2, y: box.y + box.height / 2 } });
    });
  });
}

function cardAt(cards: readonly QueuedHookCard[], index: number): QueuedHookCard {
  const card = cards[index];
  if (card === undefined) throw new Error(`no queued card at ${String(index)}`);
  return card;
}

/** 换上来的卡里已经答掉的，答掉它的那一下离上一下隔了多久。 */
async function pausesBeforeLaterAnswers(cards: readonly QueuedHookCard[], log: PageLog): Promise<readonly number[]> {
  const pauses: number[] = [];
  for (const card of cards.slice(1)) {
    if (await card.isPending()) continue;
    const at = log.taps.findLastIndex((tap) => tap.card === card.id);
    pauses.push(Math.round((log.taps[at]?.at ?? 0) - (log.taps[at - 1]?.at ?? 0)));
  }
  return pauses;
}

it("第 1 条·连着点三下（390×844 手机触屏）：每下隔 0.45 秒不停手，第二下、第三下都不许批到换上来的新卡", async () => {
  await withQueuedCardsOnPhone(async ({ page, cards, point }) => {
    await recordTaps(page, null);
    const firstAnswer = page.waitForResponse(isAnswerPost);
    for (let tap = 0; tap < 3; tap += 1) {
      if (tap > 0) {
        const tapWaitStart = await page.evaluate(() => performance.now());
        await page.waitForFunction(({ start, ms }) => performance.now() - start >= ms, { start: tapWaitStart, ms: TAP_RHYTHM_MS });
      }
      await page.touchscreen.tap(point.x, point.y);
    }
    expect((await firstAnswer).status(), "第一下正常批掉第一张").toBeLessThan(300);
    await settleFrames(page);
    await page.waitForLoadState("networkidle");

    const hasty = (await pausesBeforeLaterAnswers(cards, await readPageLog(page))).filter((pause) => pause < DELIBERATE_PAUSE_MS);
    expect(hasty, "没有一张新卡是被离上一下不到半秒的点击批掉的").toEqual([]);
  });
});

it("第 1 条·换卡时页面正卡着（390×844 手机触屏）：第二下在新卡出来半秒内就碰到屏幕、页面忙完才处理到它，照样不算", async () => {
  await withQueuedCardsOnPhone(async ({ page, cards, point }) => {
    const second = cardAt(cards, 1);
    await recordTaps(page, second.id);
    const pageBusy = page.waitForEvent("console", (message) => message.text() === PAGE_BUSY_SIGNAL);
    await page.touchscreen.tap(point.x, point.y);
    await pageBusy;
    await page.touchscreen.tap(point.x + SECOND_TAP_SHIFT_PX, point.y);
    await settleFrames(page);
    await page.waitForLoadState("networkidle");

    const log = await readPageLog(page);
    const touchedAfter = (log.taps.at(-1)?.at ?? Number.NaN) - (log.shownAt[second.id] ?? Number.NaN);
    expect(log.taps.at(-1)?.card, "前提：第二下落在新卡上").toBe(second.id);
    expect(touchedAfter, "前提：第二下在新卡出来半秒内就碰到屏幕").toBeLessThan(DELIBERATE_PAUSE_MS);
    expect(await second.isPending(), "新卡还没看过，不许批掉").toBe(true);
  });
});

it("第 1 条的反面（390×844 手机触屏）：新卡刚换上来时手指在卡上滑了一下没点成，过后读屏软件点「允许」（不带手指按下）头一次就算", async () => {
  await withQueuedCardsOnPhone(async ({ page, cards, point }) => {
    const second = cardAt(cards, 1);
    await page.touchscreen.tap(point.x, point.y);
    const allowSecond = page.getByTestId(`question-allow-once-${second.id}`);
    await allowSecond.waitFor({ state: "visible" });
    const swappedAtMs = await page.evaluate(() => performance.now());
    const touch = await page.context().newCDPSession(page);
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    for (let step = 1; step <= 6; step += 1) {
      await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: point.x, y: point.y - 15 * step }] });
    }
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await page.waitForFunction((start) => performance.now() - start >= 1_550, swappedAtMs);

    await allowSecond.dispatchEvent("click", { detail: 0 });
    await vi.waitFor(async () => {
      expect(await second.isPending(), "读屏软件点的第一下就批掉第二张卡").toBe(false);
    }, { timeout: 2_000, interval: 50 });
  });
});
