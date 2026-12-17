import type { Page } from "playwright-core";
import { expect, it } from "vitest";
import { z } from "zod";
import { EdgesSchema, inPage } from "./board-conversation-style-measure-test-fixture.ts";
import { NARROW, WIDE, withConversationBoard, type ConversationBoard } from "./board-conversation-style-test-fixture.ts";

// #400 审查第 1 轮回归测试（适配 #643 U6 操作记录折叠条）：
// 1. 读屏角色名（.sr-only）不跑出滚动区撑大 .conversation-view，scrollIntoView 不把页头滚走；
// 2. 窄屏（390px）长工具名折叠条不横向撑出滚动区，摘要文字收缩加省略号，截断徽标完整放得下。

const LONG_TOOL_NAME = "mcp__claude_ai_Gmail__apply_sensitive_thread_label";
const LONG_TOOL_ID = "toolu_long_mcp_name";
const TRUNCATED_OUTPUT_TEXT = "x".repeat(16_100);

const RoleOverflowSchema = z.object({
  viewScrollHeight: z.number(),
  viewClientHeight: z.number(),
  viewScrollTopBefore: z.number(),
  viewScrollTopAfter: z.number(),
  headerTopBefore: z.number(),
  headerTopAfter: z.number(),
  viewTop: z.number(),
});

it("#400 审查 1 读屏角色名：不撑大对话区，对角色名 scrollIntoView 不把页头滚走", async () => {
  await withConversationBoard({ size: WIDE }, async ({ page }) => {
    const result = await inPage(page, `
      const view = conversation();
      const header = view.querySelector("header");
      if (header === null) throw new Error("no detail header");
      const roles = Array.from(view.querySelectorAll(".sr-only"));
      if (roles.length === 0) throw new Error("no sr-only role labels");
      const viewScrollHeight = view.scrollHeight;
      const viewClientHeight = view.clientHeight;
      const viewScrollTopBefore = view.scrollTop;
      const headerTopBefore = boxOf(header).top;
      const viewTop = boxOf(view).top;
      roles[0].scrollIntoView({ block: "center", behavior: "instant" });
      roles[roles.length - 1].scrollIntoView({ block: "center", behavior: "instant" });
      return {
        viewScrollHeight,
        viewClientHeight,
        viewScrollTopBefore,
        viewScrollTopAfter: view.scrollTop,
        headerTopBefore,
        headerTopAfter: boxOf(header).top,
        viewTop,
      };
    `, RoleOverflowSchema);

    expect(
      result.viewScrollHeight,
      `.conversation-view scrollHeight (${String(result.viewScrollHeight)}px) 不应大于 clientHeight (${String(result.viewClientHeight)}px)`,
    ).toBeLessThanOrEqual(result.viewClientHeight + 1);
    expect(result.viewScrollTopBefore, "初始时 .conversation-view.scrollTop 应为 0").toBe(0);
    expect(result.viewScrollTopAfter, "对 .sr-only scrollIntoView 后 .conversation-view.scrollTop 仍应为 0").toBe(0);
    expect(
      Math.abs(result.headerTopAfter - result.headerTopBefore),
      `页头 top 从 ${String(result.headerTopBefore)}px 滚到了 ${String(result.headerTopAfter)}px`,
    ).toBeLessThanOrEqual(1);
    expect(result.headerTopAfter, "页头仍在 .conversation-view 顶部可见").toBeGreaterThanOrEqual(result.viewTop - 1);
  });
});

const NarrowToolSchema = z.object({
  scrollWidth: z.number(),
  scrollClientWidth: z.number(),
  scrollClient: EdgesSchema,
  toggleBox: EdgesSchema,
  toolNameScrollWidth: z.number(),
  toolNameClientWidth: z.number(),
  toolNameOverflowX: z.string(),
  toolNameTextOverflow: z.string(),
  badges: z.array(z.object({
    className: z.string(),
    box: EdgesSchema,
    scrollWidth: z.number(),
    clientWidth: z.number(),
  })),
});
type NarrowToolMeasure = z.infer<typeof NarrowToolSchema>;

function appendLongToolCall(appendRecord: ConversationBoard["appendRecord"]): void {
  const ts = "2026-12-10T08:05:00.000Z";
  appendRecord({
    type: "assistant",
    timestamp: ts,
    message: {
      content: [{
        type: "tool_use",
        id: LONG_TOOL_ID,
        name: LONG_TOOL_NAME,
        input: { command: "apply label to sensitive thread" },
      }],
    },
  });
  appendRecord({
    type: "user",
    timestamp: ts,
    message: {
      content: [{ type: "tool_result", tool_use_id: LONG_TOOL_ID, content: TRUNCATED_OUTPUT_TEXT }],
    },
  });
}

async function measureToolRow(page: Page, rowMarker: string): Promise<NarrowToolMeasure> {
  return inPage(page, `
    const block = Array.from(blocksOf("tool")).find((b) => b.textContent.includes(${JSON.stringify(rowMarker)}));
    if (block === undefined) throw new Error("missing tool block: " + ${JSON.stringify(rowMarker)});
    block.scrollIntoView({ block: "center", behavior: "instant" });
    const scroll = scrollAreaOf(block);
    const toggle = block.querySelector('[data-testid^="tool-toggle-"]');
    const nameEl = block.querySelector("[data-trace-label]");
    if (toggle === null || nameEl === null) throw new Error("missing tool toggle or trace label");
    const nameStyle = getComputedStyle(nameEl);
    const badgeEls = Array.from(toggle.querySelectorAll("[data-trace-badge]"));
    return {
      scrollWidth: scroll.scrollWidth,
      scrollClientWidth: scroll.clientWidth,
      scrollClient: clientBox(scroll),
      toggleBox: boxOf(toggle),
      toolNameScrollWidth: nameEl.scrollWidth,
      toolNameClientWidth: nameEl.clientWidth,
      toolNameOverflowX: nameStyle.overflowX,
      toolNameTextOverflow: nameStyle.textOverflow,
      badges: badgeEls.map((el) => ({
        className: el.className,
        box: boxOf(el),
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      })),
    };
  `, NarrowToolSchema);
}

function toolRowProblems(
  measured: NarrowToolMeasure,
  options: { readonly expectTruncatedName: boolean; readonly expectedBadges: number },
): string[] {
  const problems: string[] = [];
  if (measured.scrollWidth > measured.scrollClientWidth + 1) {
    problems.push(`滚动区内容宽 ${String(measured.scrollWidth)}px > 可视宽 ${String(measured.scrollClientWidth)}px`);
  }
  if (measured.toggleBox.right > measured.scrollClient.right + 1) {
    problems.push(`折叠条右沿 ${String(measured.toggleBox.right)}px > 滚动区可视右沿 ${String(measured.scrollClient.right)}px`);
  }
  if (measured.toolNameOverflowX !== "hidden" || measured.toolNameTextOverflow !== "ellipsis") {
    problems.push(`[data-trace-label] 溢出样式不对：overflowX=${measured.toolNameOverflowX}, textOverflow=${measured.toolNameTextOverflow}`);
  }
  if (options.expectTruncatedName) {
    if (measured.toolNameScrollWidth <= measured.toolNameClientWidth) {
      problems.push(`[data-trace-label] 未出现省略号截断 (${String(measured.toolNameScrollWidth)} <= ${String(measured.toolNameClientWidth)})`);
    }
  } else if (measured.toolNameScrollWidth > measured.toolNameClientWidth + 1) {
    problems.push(`短操作记录摘要被截断 (${String(measured.toolNameScrollWidth)} > ${String(measured.toolNameClientWidth)})`);
  }
  if (measured.badges.length !== options.expectedBadges) {
    problems.push(`徽标数量 ${String(measured.badges.length)} != ${String(options.expectedBadges)}`);
  }
  for (const badge of measured.badges) {
    if (badge.scrollWidth > badge.clientWidth + 1) {
      problems.push(`${badge.className} 内部文字被截断 (${String(badge.scrollWidth)} > ${String(badge.clientWidth)})`);
    }
    if (badge.box.right > measured.scrollClient.right + 1 || badge.box.left < measured.scrollClient.left - 1) {
      problems.push(`${badge.className} 超出滚动区可视范围`);
    }
  }
  return problems;
}

it("#400 审查 2 窄屏长工具名：折叠条不横向溢出，工具名省略号截断，截断徽标完整放得下", async () => {
  await withConversationBoard({ size: NARROW }, async ({ page, appendRecord }) => {
    appendLongToolCall(appendRecord);
    const toolBlock = page.getByTestId("conversation-view").locator('[data-testid^="block-tool-"]').filter({ hasText: LONG_TOOL_NAME });
    await toolBlock.waitFor({ state: "visible", timeout: 5_000 });
    await toolBlock.locator("[data-trace-badge]").waitFor({ state: "visible", timeout: 5_000 });

    const longProblems = toolRowProblems(await measureToolRow(page, LONG_TOOL_NAME), { expectTruncatedName: true, expectedBadges: 1 });
    const shortProblems = toolRowProblems(await measureToolRow(page, "跑了 1 条命令"), { expectTruncatedName: false, expectedBadges: 0 });
    expect({ longProblems, shortProblems }, "窄屏工具折叠条不应横向溢出且徽标完整可见").toEqual({
      longProblems: [],
      shortProblems: [],
    });
  });
});
