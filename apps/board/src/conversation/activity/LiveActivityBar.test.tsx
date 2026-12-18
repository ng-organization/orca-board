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

function makeAgent(
  status: AgentSummary["status"],
  options?: {
    readonly activity?: string | null;
    readonly statusSince?: string;
    readonly waitingKind?: AgentSummary["waitingKind"];
  },
): AgentSummary {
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
    waitingKind: status === "waiting" ? (options?.waitingKind ?? "approval") : null,
    statusSince: options?.statusSince ?? "2026-12-10T09:00:00.000Z",
    activity: options?.activity ?? null,
    turnSeq: 1,
  });
}

function makeRunningBashTool(command: string, timestamp?: string): ToolCallBlock {
  const parsed = ConversationBlockSchema.parse({
    id: "tc-live",
    sessionId: "sess-1",
    timestamp: timestamp ?? "2026-12-10T09:00:00.000Z",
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
      agent={makeAgent("working", { activity: "pnpm test" })}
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
  const svg = bar.querySelector("svg");
  expect(svg).not.toBeNull();
  expect(svg?.classList.contains("text-status-working-fg")).toBe(true);
  expect(svg?.classList.contains("animate-spin")).toBe(true);
  expect(svg?.classList.contains("motion-reduce:animate-none")).toBe(true);
  expect(svg?.querySelector("path")?.getAttribute("d")).toBe("M6 1.75A4.25 4.25 0 1 1 1.75 6");
  expect(bar.querySelector(".animate-pulse")).toBeNull();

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

it("hides live activity bar while agent is waiting for approval or viewing a previous session", () => {
  const baseMs = Date.parse("2026-12-10T09:00:00.000Z");
  const { rerender } = render(
    <LiveActivityBar
      locale="zh-CN"
      agent={makeAgent("waiting", { waitingKind: "approval" })}
      viewingPreviousSession={false}
      trailingRunningTool={makeRunningBashTool("pnpm deploy")}
      referenceNowMs={baseMs + 10_000}
    />,
  );
  expect(screen.queryByTestId("conversation-live-activity")).toBeNull();

  rerender(
    <LiveActivityBar
      locale="en"
      agent={makeAgent("working", { activity: "pnpm test" })}
      viewingPreviousSession
      trailingRunningTool={makeRunningBashTool("pnpm test")}
      referenceNowMs={baseMs + 25_000}
    />,
  );
  expect(screen.queryByTestId("conversation-live-activity")).toBeNull();
});

it("falls back to 处理中 when working without a trailing running tool and uses real time when referenceNowMs is omitted", () => {
  const sinceIso = new Date(Date.now() - 25_000).toISOString();
  render(
    <LiveActivityBar
      locale="zh-CN"
      agent={makeAgent("working", { statusSince: sinceIso })}
      viewingPreviousSession={false}
      trailingRunningTool={null}
    />,
  );

  const bar = screen.getByTestId("conversation-live-activity");
  expect(bar.textContent).toContain("处理中");
  expect(bar.textContent).not.toContain("正在处理");
  expect(bar.textContent).not.toContain("0 秒");
  expect(bar.textContent).toMatch(/2[0-9] 秒/u);
});
