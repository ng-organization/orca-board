import { expect, it } from "vitest";
import {
  HIDDEN_BOARD_CASES,
  expectNoCrash,
  hidePage,
  sentNewEventStream,
  showPageAndRecord,
  waitForRefusedRetries,
  watchAfterReturn,
  withHiddenBoard,
} from "./board-offline-notice-hidden-test-fixture.ts";

// #970 验收预写（第 1、3 条，对照 iphone-pitfalls.md 第 6 条）：看板已经断线时页面被切走，过几秒切回来。
// 页面时钟不装、不停，全按真实时间走：看板自己的事件流重试一次次被拒（间隔越拉越长），
// 被拒到第 3 次（切走约 3 秒）时网络恢复、页面切回。要求：
// - 切走期间和切回以后，看板都不崩（不抛 Maximum update depth exceeded、不出现「看板未完成加载」、无 pageerror / console.error）；
// - 切回可见页面后 1 秒内立即重连（看板自己的下一次重试还要等约 4 秒），随后连上，输入框恢复可用、断线黄条消失；
// - 回到页面头 2 秒内不同时出黄条红条。
// 手机 390×844 触屏（点按用 tap）和桌面 1280×800，中英文各一组。

const GRACE_MS = 2_000;
const RECONNECT_WITHIN_MS = 1_000;

it.each(HIDDEN_BOARD_CASES)("#970 第 1、3 条（$tag）：断线后切走页面、几秒后切回（网络已恢复）：不崩成「看板未完成加载」，切回立即重连，头 2 秒不同时出黄条红条", async (c) => {
  await withHiddenBoard(c, async (board) => {
    const { page, tag } = board;
    await board.cutNetwork();
    await waitForRefusedRetries(board, 1, "断线后（页面可见）");
    await expect.poll(() => page.getByTestId("composer-textarea").isDisabled(), {
      message: `${tag}: 断线后输入框禁用（看板已进入断线状态）`, timeout: 5_000,
    }).toBe(true);

    await hidePage(board);
    await waitForRefusedRetries(board, 3, "断线后切走期间");
    await expectNoCrash(board, "断线后切走期间");

    await board.restoreNetwork();
    const sentBefore = board.eventsSent();
    await showPageAndRecord(board);
    expect(await sentNewEventStream(board, sentBefore, RECONNECT_WITHIN_MS),
      `${board.tag}: 切回可见页面 1 秒内立即重连（看板自己的下一次重试还要等约 4 秒）`).toBe(true);
    const bothShownMs = await watchAfterReturn(board, GRACE_MS);
    await expectNoCrash(board, "切回可见页面后");
    expect.soft(bothShownMs.filter((ms) => ms < GRACE_MS), `${board.tag}: 回到页面头 2 秒内不同时出黄条红条`).toEqual([]);
    await expect.poll(() => page.getByTestId("composer-textarea").isDisabled(), {
      message: `${tag}: 切回后连上，输入框恢复可用`, timeout: 3_000,
    }).toBe(false);
    expect.soft(await page.getByTestId("offline-notice").count(), `${tag}: 切回后连上，断线黄条消失`).toBe(0);
    await expectNoCrash(board, "切回连上以后");
  });
});
