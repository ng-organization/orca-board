import {
  AgentSummarySchema,
  ConversationBlockSchema,
  type AgentSummary,
  type ConversationBlock,
  type ToolCallBlock,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  classifyToolCategory,
  formatLiveElapsedDuration,
  formatTraceGroupLabel,
  groupConversationBlocks,
  resolveLiveActivity,
  splitToolRowPreview,
  truncateMiddleText,
} from "./activity-grouping.ts";

function makeToolBlock(params: {
  readonly id: string;
  readonly toolName: string;
  readonly status?: ToolCallBlock["status"];
  readonly summary?: string | null;
  readonly inputPreview?: string | null;
  readonly timestamp?: string | null;
  readonly withDiffPath?: string;
}): ToolCallBlock {
  const parsed = ConversationBlockSchema.parse({
    id: params.id,
    sessionId: "sess-1",
    timestamp: params.timestamp ?? "2026-12-10T09:00:00.000Z",
    kind: "tool_call",
    toolCallId: `call-${params.id}`,
    toolName: params.toolName,
    status: params.status ?? "succeeded",
    summary: params.summary === undefined ? null : params.summary,
    inputPreview: params.inputPreview ?? null,
    inputTruncated: false,
    inputOutputId: null,
    fileDiff:
      params.withDiffPath !== undefined
        ? {
            path: params.withDiffPath,
            before: "const a = 1;\n",
            after: "const a = 2;\n",
            truncated: false,
            outputId: null,
          }
        : null,
    outputPreview: "ok",
    outputTruncated: false,
    outputTotalBytes: 2,
    outputId: null,
  });
  if (parsed.kind !== "tool_call") throw new Error("expected tool_call");
  return parsed;
}

function makeAssistantReply(id: string, text: string): ConversationBlock {
  return ConversationBlockSchema.parse({
    id,
    sessionId: "sess-1",
    timestamp: "2026-12-10T09:00:10.000Z",
    kind: "assistant_reply",
    text,
    isError: false,
    truncated: false,
    outputId: null,
  });
}

function makeWorkingAgent(overrides?: {
  readonly status?: AgentSummary["status"];
  readonly activity?: string | null;
  readonly statusSince?: string;
}): AgentSummary {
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
    status: overrides?.status ?? "working",
    waitingKind: null,
    statusSince: overrides?.statusSince ?? "2026-12-10T09:00:00.000Z",
    activity: overrides?.activity === undefined ? null : overrides.activity,
    turnSeq: 1,
  });
}

it("classifies command, read, search, list, and other tools case-insensitively", () => {
  expect(classifyToolCategory("Bash")).toBe("command");
  expect(classifyToolCategory("Read")).toBe("read");
  expect(classifyToolCategory("Grep")).toBe("search");
  expect(classifyToolCategory("Glob")).toBe("search");
  expect(classifyToolCategory("LS")).toBe("list");
  expect(classifyToolCategory("mcp__custom__action")).toBe("other");
});

it("merges consecutive trace tools, splits across assistant replies, and isolates file-diff runs", () => {
  const blocks: readonly ConversationBlock[] = [
    makeToolBlock({ id: "c1", toolName: "Bash", summary: "pnpm lint" }),
    makeToolBlock({ id: "c2", toolName: "Bash", summary: "pnpm test" }),
    makeAssistantReply("r1", "Intermediate reply"),
    makeToolBlock({ id: "r_1", toolName: "Read", summary: "src/a.ts" }),
    makeToolBlock({ id: "s_1", toolName: "Grep", summary: "pattern" }),
    makeToolBlock({ id: "d1", toolName: "Edit", withDiffPath: "src/a.ts" }),
    makeToolBlock({ id: "d2", toolName: "Edit", withDiffPath: "src/b.ts" }),
    makeToolBlock({ id: "live", toolName: "Bash", status: "running", summary: "pnpm build" }),
  ];

  const grouped = groupConversationBlocks(blocks, {
    absorbTrailingRunningTools: true,
  });
  expect(grouped.trailingRunningTool?.id).toBe("live");
  expect(grouped.items.map((item) => `${item.kind}:${item.slotId}`)).toEqual([
    "activity_group:c1",
    "single_block:r1",
    "activity_group:r_1",
    "diff_group:d1",
  ]);
});

it("formats bilingual multi-category collapsed trace labels without zero-count categories", () => {
  const cmdBlocks = [0, 1, 2, 3, 4, 5, 6, 7].map((idx) =>
    makeToolBlock({ id: `cmd_${String(idx)}`, toolName: "Bash", summary: "pnpm test" }),
  );
  expect(formatTraceGroupLabel("zh-CN", cmdBlocks)).toBe("跑了 8 条命令");
  expect(formatTraceGroupLabel("en", cmdBlocks)).toBe("Ran 8 commands");

  const readSearchBlocks = [
    ...[0, 1, 2, 3, 4].map((idx) =>
      makeToolBlock({ id: `rd_${String(idx)}`, toolName: "Read", summary: "src/a.ts" }),
    ),
    makeToolBlock({ id: "g1", toolName: "Grep", summary: "foo" }),
    makeToolBlock({ id: "g2", toolName: "Glob", summary: "src/**/*.ts" }),
  ];
  expect(formatTraceGroupLabel("zh-CN", readSearchBlocks)).toBe("读了 5 个文件、搜了 2 次");
  expect(formatTraceGroupLabel("en", readSearchBlocks)).toBe("Read 5 files, Searched 2 times");
});

it("preserves single uncategorized tool summary text and splits command executable from args", () => {
  const editWithoutDiff = makeToolBlock({
    id: "b-tool",
    toolName: "Edit",
    summary: "Edit src/app.ts",
  });
  expect(formatTraceGroupLabel("zh-CN", [editWithoutDiff])).toBe("Edit src/app.ts");

  const mcpTool = makeToolBlock({
    id: "b-mcp",
    toolName: "mcp__demo__send",
    summary: "notify channel",
  });
  expect(formatTraceGroupLabel("zh-CN", [mcpTool])).toBe("mcp__demo__send · notify channel");

  const cmd = makeToolBlock({
    id: "b-cmd",
    toolName: "Bash",
    summary: "pnpm test:layout --width 390",
  });
  expect(splitToolRowPreview(cmd)).toEqual({
    primary: "pnpm",
    secondary: "test:layout --width 390",
  });
});

it("shows search pattern alongside path when summary only captured path and extracts structured read/list details", () => {
  const grepWithPath = makeToolBlock({
    id: "b-grep",
    toolName: "Grep",
    summary: "src/",
    inputPreview: JSON.stringify({ pattern: "U6_GREP_PATTERN_ALPHA", path: "src/" }),
  });
  expect(splitToolRowPreview(grepWithPath)).toEqual({
    primary: "Grep",
    secondary: "U6_GREP_PATTERN_ALPHA · src/",
  });

  const globPatternOnly = makeToolBlock({
    id: "b-glob",
    toolName: "Glob",
    summary: "src/**/*.u6-glob.ts",
    inputPreview: JSON.stringify({ pattern: "src/**/*.u6-glob.ts" }),
  });
  expect(splitToolRowPreview(globPatternOnly)).toEqual({
    primary: "Glob",
    secondary: "src/**/*.u6-glob.ts",
  });

  const grepSearchAgy = makeToolBlock({
    id: "b-grep-agy",
    toolName: "grep_search",
    summary: null,
    inputPreview: JSON.stringify({ Query: "SafeMarkdown", SearchPath: "apps/board/src" }),
  });
  expect(splitToolRowPreview(grepSearchAgy)).toEqual({
    primary: "grep_search",
    secondary: "SafeMarkdown · apps/board/src",
  });

  const readFile = makeToolBlock({
    id: "b-read",
    toolName: "Read",
    summary: "src/u6-read-1.ts",
    inputPreview: JSON.stringify({ file_path: "src/u6-read-1.ts" }),
  });
  expect(splitToolRowPreview(readFile)).toEqual({
    primary: "Read",
    secondary: "src/u6-read-1.ts",
  });

  const listDir = makeToolBlock({
    id: "b-list",
    toolName: "list_dir",
    summary: null,
    inputPreview: JSON.stringify({ DirectoryPath: "apps/board/src/conversation" }),
  });
  expect(splitToolRowPreview(listDir)).toEqual({
    primary: "list_dir",
    secondary: "apps/board/src/conversation",
  });
});

it("truncates middle of long commands and formats second/minute live activity descriptors", () => {
  const longCmd =
    "pnpm --filter @demo/u6-long-cmd run verify:mobile --cache-dir /var/cache/u6/alpha/beta/gamma --u6-end";
  const truncated = truncateMiddleText(longCmd, 48);
  expect(truncated.startsWith("pnpm --filter")).toBe(true);
  expect(truncated.includes("…")).toBe(true);
  expect(truncated.endsWith("--u6-end")).toBe(true);
  expect(truncated.length).toBeLessThan(longCmd.length);

  const baseMs = Date.parse("2026-12-10T09:00:00.000Z");
  expect(formatLiveElapsedDuration("zh-CN", "2026-12-10T09:00:00.000Z", baseMs + 15_000)).toBe(
    "15 秒",
  );
  expect(formatLiveElapsedDuration("en", "2026-12-10T09:00:00.000Z", baseMs + 15_000)).toBe(
    "15s",
  );
  expect(formatLiveElapsedDuration("zh-CN", "2026-12-10T09:00:00.000Z", baseMs + 185_000)).toBe(
    "3 分钟",
  );

  const runningRead = makeToolBlock({
    id: "live_r",
    toolName: "Read",
    status: "running",
    summary: "src/app.ts",
    timestamp: "2026-12-10T09:00:00.000Z",
  });
  const live = resolveLiveActivity({
    locale: "zh-CN",
    agent: makeWorkingAgent(),
    viewingPreviousSession: false,
    trailingRunningTool: runningRead,
    nowMs: baseMs + 12_000,
  });
  expect(live).toEqual({
    verb: "正在读取文件",
    detail: "src/app.ts",
    elapsed: "12 秒",
  });

  expect(
    resolveLiveActivity({
      locale: "zh-CN",
      agent: makeWorkingAgent({ status: "idle" }),
      viewingPreviousSession: false,
      trailingRunningTool: runningRead,
      nowMs: baseMs + 12_000,
    }),
  ).toBeNull();
});
