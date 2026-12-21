// @vitest-environment happy-dom
import { AgentSummarySchema, type AgentSummary } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { AgentRow } from "./AgentRow.tsx";

// #1125 AC-4（埋错守卫，可单独跑）：左栏一行右侧的时间是「最近一次动静是多久前」（lastActivityAt），不是「在当前状态里待了多久」（statusSince）。
// 真实场景：一直处理中 3 小时（statusSince 在 3 小时前），3 分钟前刚有过动静（lastActivityAt 在 3 分钟前），没有在等什么、没有异常。
// 把行上的时间换回 statusSince 时，行上会出现「3 小时」/「3h」，这里必红。只读渲染出来的行文字。

const NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");
const MIN = 60_000;

function busyAgent(): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t9", terminalId: "m1:t9", machineCode: "m1", machineLabel: null, projectId: "local:m1:aaaaaaaaaaaaaaaa",
    name: "A-正常工人", provider: "claude_code", status: "working", waitingKind: null,
    statusSince: new Date(NOW_MS - 180 * MIN).toISOString(), lastActivityAt: new Date(NOW_MS - 3 * MIN).toISOString(),
    waitingOn: null, anomaly: null, activity: "Running the unit tests", turnSeq: 1, conversationSeq: 1,
    parentTerminalId: null, roleLabel: null, groupLabel: null,
  });
}

afterEach(cleanup);

function rowText(locale: Locale): string {
  render(
    <ul role="tree">
      <AgentRow
        locale={locale} agent={busyAgent()} isSidebar referenceNowMs={NOW_MS} isSelected={false} tabIndex={0}
        onSelectAgent={() => undefined} onMarkReadAgent={() => undefined}
      />
    </ul>,
  );
  return visibleText(screen.getByRole("treeitem"));
}

/** 行上的字：同一元素里的相邻文字直接连，跨元素的加一个空格（「3h」后面紧跟活动说明时也能按整词判）。 */
function visibleText(root: HTMLElement): string {
  const parts: string[] = [];
  let lastParent: Node | null = null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    parts.push(node.parentNode === lastParent ? "" : " ", node.textContent ?? "");
    lastParent = node.parentNode;
  }
  return parts.join("").replace(/\s+/gu, " ").trim();
}

describe("#1125 AC-4 左栏行的最近一次动静", () => {
  it("中文：statusSince 3 小时前、lastActivityAt 3 分钟前的处理中 AI，行上显示「3 分钟前」，不显示「3 小时」「3 小时前」", () => {
    const text = rowText("zh-CN");
    expect(text, "行上显示最近一次动静").toContain("3 分钟前");
    expect(text, "行上不显示状态持续时间").not.toMatch(/3 小时/u);
  });

  it("英文：同一 AI 行上显示「3m ago」，不显示「3h」「3h ago」", () => {
    const text = rowText("en");
    expect(text, "row shows the last activity").toContain("3m ago");
    expect(text, "row does not show the status duration").not.toMatch(/\b3h\b/u);
  });
});
