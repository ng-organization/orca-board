import { expect, it } from "vitest";
import {
  measureReadingColumn,
  readAssistantReplies,
  readOwnerBubbles,
  readTokens,
  type OwnerBubbles,
} from "./board-conversation-style-measure-test-fixture.ts";
import { NARROW, WIDE, withConversationBoard } from "./board-conversation-style-test-fixture.ts";

// #400 验收标准第 1–3 条（#641 / #643 UI v2 阅读列最宽 760px）：阅读列、AI 的回复、你的话。量的是真浏览器里画出来的位置、尺寸和算出来的样式。
const READING_COL_MAX_PX = 760;

type Bubble = NonNullable<OwnerBubbles["owners"][number]["bubble"]>;

function bubbleOf(owner: OwnerBubbles["owners"][number]): Bubble {
  if (owner.bubble === null) throw new Error(`${owner.id}：你的话没有气泡（消息文字外面没有任何带底色的元素）`);
  return owner.bubble;
}

it("#400 第 1 条 阅读列：1440×900 时对话内容宽不超过 760px、左右留白相等（差 ≤2px），对话滚动区右沿就是主区右沿", async () => {
  await withConversationBoard({ size: WIDE }, async ({ page }) => {
    const col = await measureReadingColumn(page);
    expect(col.scrollable, "对话比滚动区高，滚动区能滚").toBe(true);
    expect(col.content.width, "对话内容宽（所有消息块合起来的宽）").toBeLessThanOrEqual(READING_COL_MAX_PX + 0.5);
    const leftGap = col.content.left - col.scrollClient.left;
    const rightGap = col.scrollClient.right - col.content.right;
    expect(Math.abs(leftGap - rightGap), `左留白 ${String(leftGap)}px、右留白 ${String(rightGap)}px`).toBeLessThanOrEqual(2);
    expect(Math.abs(col.scrollRight - col.mainInnerRight), `滚动区右沿 ${String(col.scrollRight)}、主区右沿 ${String(col.mainInnerRight)}`).toBeLessThanOrEqual(1);
  });
});

it("#400 第 2 条 AI 的回复：边框宽 0、背景透明", async () => {
  await withConversationBoard({ size: WIDE }, async ({ page }) => {
    const replies = await readAssistantReplies(page);
    expect(replies.length, "会话里的 AI 回复条数").toBe(11);
    expect(replies.filter((r) => r.bordered.length > 0), "AI 回复里带边框的元素").toEqual([]);
    expect(replies.filter((r) => r.painted.length > 0), "AI 回复里带底色的元素").toEqual([]);
  });
});

it("#400 第 3 条 你的话（1440 宽）：无边框、底色 = --color-bg-raised、右沿对齐内容列（≤2px）、右下角 = --radius-sm 其余三角 = --radius-xl、最宽 ≤ 内容列 72%", async () => {
  await withConversationBoard({ size: WIDE }, async ({ page }) => {
    const tokens = await readTokens(page, ["--color-bg-raised"], ["--radius-sm", "--radius-xl"]);
    const xl = tokens["--radius-xl"] ?? "";
    const sm = tokens["--radius-sm"] ?? "";
    expect(xl, "取值表里有 --radius-xl").not.toBe("");
    const { column, owners } = await readOwnerBubbles(page);
    expect(owners.length, "会话里你的话条数").toBe(2);
    expect(owners.filter((o) => o.bordered.length > 0), "你的话里带边框的元素").toEqual([]);
    for (const owner of owners) {
      const bubble = bubbleOf(owner);
      expect(bubble.background, `${owner.id} 气泡底色`).toBe(tokens["--color-bg-raised"]);
      expect(Math.abs(column.right - bubble.box.right), `${owner.id} 气泡右沿 ${String(bubble.box.right)}、内容列右沿 ${String(column.right)}`).toBeLessThanOrEqual(2);
      expect(bubble.radius, `${owner.id} 四角圆角`).toEqual({ topLeft: xl, topRight: xl, bottomRight: sm, bottomLeft: xl });
      expect(bubble.box.width, `${owner.id} 气泡宽（内容列宽 ${String(column.width)}px）`).toBeLessThanOrEqual(column.width * 0.72 + 0.5);
    }
  });
});

it("#400 第 3 条 你的话（390 宽）：最宽 ≤ 内容列 80%", async () => {
  await withConversationBoard({ size: NARROW }, async ({ page }) => {
    const { column, owners } = await readOwnerBubbles(page);
    expect(owners.length, "会话里你的话条数").toBe(2);
    for (const owner of owners) {
      expect(bubbleOf(owner).box.width, `${owner.id} 气泡宽（内容列宽 ${String(column.width)}px）`).toBeLessThanOrEqual(column.width * 0.8 + 0.5);
    }
  });
});
