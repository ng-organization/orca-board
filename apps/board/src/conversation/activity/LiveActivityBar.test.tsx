// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  ConversationBlockSchema,
  type AgentSummary,
  type ToolCallBlock,
} from "@orca-board/contract";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { LiveActivityBar } from "./LiveActivityBar.tsx";

afterEach(() => {
  cleanup();
});

function makeAgent(status: AgentSummary["status"], activity: string | null = null): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: "dev-box",
    projectId: "repo:1111111111111111",
    name: "bot",
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status,
    waitingKind: null,
    statusSince: "2026-12-10T09:00:00.000Z",
    activity,
    turnSeq: 1,
  });
}

function makeRunningBashTool(command: string): ToolCallBlock {
  const parsed = ConversationBlockSchema.parse({
    id: "tc-live",
    sessionId: "sess-1",
    timestamp: "2026-12-10T09:00:00.000Z",
    kind: "tool_call",
    toolCallId: "toolu_live",
    toolName: "Bash",
    status: "running",
    summary: command,
    inputPreview: null,
    inputTruncated: false,
    inputOutputId: null,
    fileDiff: null,
    outputPreview: null,
    outputTruncated: false,
    outputTotalBytes: null,
    outputId: null,
  });
  if (parsed.kind !== "tool_call") throw new Error("expected tool_call");
  return parsed;
}

it("renders running command verb, detail, and elapsed duration while working and disappears when idle", () => {
  const baseMs = Date.parse("2026-12-10T09:00:00.000Z");
  const { rerender } = render(
    <LiveActivityBar
      locale="zh-CN"
      agent={makeAgent("working", "pnpm test")}
      viewingPreviousSession={false}
      trailingRunningTool={makeRunningBashTool("pnpm test")}
      referenceNowMs={baseMs + 185_000}
    />,
  );

  const bar = screen.getByTestId("conversation-live-activity");
  expect(bar.getAttribute("role")).toBe("status");
  expect(bar.textContent).toContain("正在运行命令");
  expect(bar.textContent).toContain("pnpm test");
  expect(bar.textContent).toContain("3 分钟");

  rerender(
    <LiveActivityBar
      locale="zh-CN"
      agent={makeAgent("idle")}
      viewingPreviousSession={false}
      trailingRunningTool={null}
      referenceNowMs={baseMs + 190_000}
    />,
  );
  expect(screen.queryByTestId("conversation-live-activity")).toBeNull();
});

it("hides live activity bar while viewing a previous read-only session", () => {
  const baseMs = Date.parse("2026-12-10T09:00:00.000Z");
  render(
    <LiveActivityBar
      locale="en"
      agent={makeAgent("working", "pnpm test")}
      viewingPreviousSession
      trailingRunningTool={makeRunningBashTool("pnpm test")}
      referenceNowMs={baseMs + 25_000}
    />,
  );
  expect(screen.queryByTestId("conversation-live-activity")).toBeNull();
});
