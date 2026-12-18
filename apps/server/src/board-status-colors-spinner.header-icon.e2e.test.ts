import { expect, it } from "vitest";
import { settleFrames } from "./board-composer-test-fixture.ts";
import { U5_DESKTOP, openAgentConversation, withU5Board } from "./board-conversation-u5-test-fixture.ts";
import { readStatus } from "./board-row-styles-measure-test-fixture.ts";

// #698 验收打回测试：对话页头「处理中」旋转圆环在旋转帧采样下，
// #399 既有测量夹具（board-row-styles.status.e2e.test.ts 所用的 readStatus）仍应稳定量到唯一的 12px 状态图标，
// 避免旋转后的外接矩形撑大到 >12.5px 导致 CI 中 board-row-styles.status.e2e.test.ts 失败。

it("#698 验收打回：处理中旋转多帧采样下，对话页头 readStatus 始终量到唯一 12px 图标（不破坏 #399 既有 e2e 与 CI）", async () => {
  await withU5Board(
    {
      terminals: [{ address: "t1", name: "st-working", project: "status-repo", state: "working" }],
    },
    async ({ openPage }) => {
      const page = await openPage({ viewport: U5_DESKTOP, locale: "zh-CN" });
      await openAgentConversation(page, "m1:t1");

      const samples = 12;
      const iconCounts: number[] = [];
      for (let i = 0; i < samples; i += 1) {
        await settleFrames(page);
        const look = await readStatus(page, { kind: "conversation-header" }, "处理中");
        iconCounts.push(look.icons.length);
      }

      expect(
        iconCounts,
        "处理中圆环旋转多帧采样中，对话页头 readStatus 每次都应量到唯一 12px 图标",
      ).toEqual(Array.from({ length: samples }, () => 1));
    },
  );
});
