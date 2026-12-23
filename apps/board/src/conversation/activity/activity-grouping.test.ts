import {
  AgentSummarySchema,
  ConversationBlockSchema,
  type AgentSummary,
  type ConversationBlock,
  type ToolCallBlock,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import {
  formatLiveElapsedDuration,
  groupConversationBlocks,
  resolveLiveActivity,
} from "./activity-grouping.ts";
import {
  classifyToolCategory,
  formatToolActionLabel,
  formatTraceGroupLabel,
  splitToolRowPreview,
  truncateMiddleText,
} from "./tool-preview.ts";

function makeToolBlock(params: {
  readonly id: string;
  readonly toolName: string;
  readonly status?: ToolCallBlock["status"];
  readonly summary?: string | null;
  readonly inputPreview?: string | null;
  readonly outputPreview?: string | null;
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
    outputPreview: params.outputPreview === undefined ? "ok" : params.outputPreview,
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

it("classifies command, read, search, list, and other tools and groups succeeded diffs separately", () => {
  expect([
    classifyToolCategory("Bash"),
    classifyToolCategory("Read"),
    classifyToolCategory("Grep"),
    classifyToolCategory("Glob"),
    classifyToolCategory("LS"),
    classifyToolCategory("mcp__custom__action"),
  ]).toEqual(["command", "read", "search", "search", "list", "other"]);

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
  const grouped = groupConversationBlocks(blocks, { absorbTrailingRunningTools: true });
  expect(grouped.trailingRunningTool?.id).toBe("live");
  expect(grouped.items.map((item) => `${item.kind}:${item.slotId}`)).toEqual([
    "activity_group:c1",
    "single_block:r1",
    "activity_group:r_1",
    "diff_group:d1",
  ]);
});

it("keeps failed and running Edit blocks with fileDiff out of diff_group", () => {
  const failedEdit = makeToolBlock({
    id: "ed-fail", toolName: "Edit", status: "failed",
    withDiffPath: "src/broken.ts", outputPreview: "Error: old_string not found",
  });
  const runningEdit = makeToolBlock({
    id: "ed-wait", toolName: "Edit", status: "running", withDiffPath: "src/pending.ts",
  });
  const succeededEdit = makeToolBlock({
    id: "ed-ok", toolName: "Edit", status: "succeeded", withDiffPath: "src/clean.ts",
  });

  const unabsorbed = groupConversationBlocks([failedEdit, succeededEdit, runningEdit], {
    absorbTrailingRunningTools: false,
  });
  expect(unabsorbed.trailingRunningTool).toBeNull();
  expect(unabsorbed.items.map((item) => `${item.kind}:${item.slotId}`)).toEqual([
    "activity_group:ed-fail",
    "diff_group:ed-ok",
    "activity_group:ed-wait",
  ]);

  const working = groupConversationBlocks([failedEdit, runningEdit], {
    absorbTrailingRunningTools: true,
  });
  expect(working.trailingRunningTool?.id).toBe("ed-wait");
  expect(working.items.map((item) => `${item.kind}:${item.slotId}`)).toEqual([
    "activity_group:ed-fail",
  ]);
});

it("absorbs only the last running tool in a parallel burst and handles out-of-order tail completion", () => {
  const parallel = groupConversationBlocks(
    [
      makeAssistantReply("intro", "Parallel"),
      makeToolBlock({ id: "run-1", toolName: "Read", status: "running", summary: "src/one.ts" }),
      makeToolBlock({ id: "run-2", toolName: "Grep", status: "running", summary: "needle" }),
      makeToolBlock({ id: "run-3", toolName: "Bash", status: "running", summary: "pnpm check" }),
    ],
    { absorbTrailingRunningTools: true },
  );
  expect(parallel.trailingRunningTool?.id).toBe("run-3");
  const retained = parallel.items[1];
  if (retained?.kind !== "activity_group") throw new Error("expected activity_group");
  expect(retained.blocks.map((b) => b.id)).toEqual(["run-1", "run-2"]);

  const outOfOrder = groupConversationBlocks(
    [
      makeAssistantReply("intro-2", "Parallel checks"),
      makeToolBlock({ id: "still-running", toolName: "Bash", status: "running", summary: "pnpm e2e" }),
      makeToolBlock({ id: "finished-fast", toolName: "Read", status: "succeeded", summary: "src/fast.ts" }),
    ],
    { absorbTrailingRunningTools: true },
  );
  expect(outOfOrder.trailingRunningTool?.id).toBe("still-running");
  const finishedGroup = outOfOrder.items[1];
  if (finishedGroup?.kind !== "activity_group") throw new Error("expected activity_group");
  expect(finishedGroup.blocks.map((b) => b.id)).toEqual(["finished-fast"]);

  const crossedReply = groupConversationBlocks(
    [
      makeToolBlock({ id: "stale", toolName: "Bash", status: "running", summary: "pnpm dev" }),
      makeAssistantReply("after", "Done"),
    ],
    { absorbTrailingRunningTools: true },
  );
  expect(crossedReply.trailingRunningTool).toBeNull();
});

it("formats bilingual multi-category trace labels and localizes built-in tool action names", () => {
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

  expect([
    formatToolActionLabel("zh-CN", "Read"),
    formatToolActionLabel("zh-CN", "Grep"),
    formatToolActionLabel("zh-CN", "Glob"),
    formatToolActionLabel("zh-CN", "list_dir"),
    formatToolActionLabel("zh-CN", "Edit"),
    formatToolActionLabel("zh-CN", "Write"),
    formatToolActionLabel("zh-CN", "Bash"),
    formatToolActionLabel("en", "grep_search"),
    formatToolActionLabel("en", "list_dir"),
  ]).toEqual(["读取", "搜索", "查找", "查找", "编辑", "写入", "命令", "Search", "Find"]);

  const editWithoutDiff = makeToolBlock({ id: "b-ed", toolName: "Edit", summary: "Edit src/app.ts" });
  expect(formatTraceGroupLabel("zh-CN", [editWithoutDiff])).toBe("编辑 · src/app.ts");
  expect(formatTraceGroupLabel("en", [editWithoutDiff])).toBe("Edit · src/app.ts");

  const writeTool = makeToolBlock({ id: "b-wr", toolName: "Write", summary: "src/out.ts" });
  expect(formatTraceGroupLabel("zh-CN", [writeTool])).toBe("写入 · src/out.ts");
  const agyWriteFile = makeToolBlock({ id: "b-wf", toolName: "write_file", summary: "src/notes.md" });
  expect(formatTraceGroupLabel("zh-CN", [agyWriteFile])).toBe("写入 · src/notes.md");

  const mcpTool = makeToolBlock({ id: "b-mcp", toolName: "mcp__demo__send", summary: "notify channel" });
  expect(formatTraceGroupLabel("zh-CN", [mcpTool])).toBe("mcp__demo__send · notify channel");
});

it("splits row previews with localized action labels, preserves search tokens, and handles empty commands", () => {
  expect(
    splitToolRowPreview("zh-CN", makeToolBlock({ id: "c1", toolName: "Bash", summary: "pnpm test:layout --width 390" })),
  ).toEqual({ primary: "pnpm", secondary: "test:layout --width 390" });

  const emptyCmd = makeToolBlock({ id: "c2", toolName: "Bash", summary: null, inputPreview: "{}" });
  expect(splitToolRowPreview("zh-CN", emptyCmd)).toEqual({ primary: "命令", secondary: null });
  expect(splitToolRowPreview("en", emptyCmd)).toEqual({ primary: "Command", secondary: null });

  expect(
    splitToolRowPreview("zh-CN", makeToolBlock({
      id: "g1", toolName: "Grep", summary: "src/",
      inputPreview: JSON.stringify({ pattern: "U6_GREP_PATTERN_ALPHA", path: "src/" }),
    })),
  ).toEqual({ primary: "搜索", secondary: "U6_GREP_PATTERN_ALPHA · src/" });

  expect(
    splitToolRowPreview("zh-CN", makeToolBlock({
      id: "g2", toolName: "Glob", summary: "src/**/*.u6-glob.ts",
      inputPreview: JSON.stringify({ pattern: "src/**/*.u6-glob.ts" }),
    })),
  ).toEqual({ primary: "查找", secondary: "src/**/*.u6-glob.ts" });

  expect(
    splitToolRowPreview("zh-CN", makeToolBlock({
      id: "r1", toolName: "Read", summary: "src/u6-read-1.ts",
      inputPreview: JSON.stringify({ file_path: "src/u6-read-1.ts" }),
    })),
  ).toEqual({ primary: "读取", secondary: "src/u6-read-1.ts" });

  expect(
    splitToolRowPreview("zh-CN", makeToolBlock({
      id: "l1", toolName: "list_dir", summary: null,
      inputPreview: JSON.stringify({ DirectoryPath: "apps/board/src/conversation" }),
    })),
  ).toEqual({ primary: "查找", secondary: "apps/board/src/conversation" });
});

it("truncates middle of long commands and resolves live activity descriptors including 处理中 fallback", () => {
  const longCmd = "pnpm --filter @demo/u6-long-cmd run verify:mobile --cache-dir /var/cache/u6/alpha/beta/gamma --u6-end";
  const truncated = truncateMiddleText(longCmd, 48);
  expect(truncated.startsWith("pnpm --filter")).toBe(true);
  expect(truncated.includes("…")).toBe(true);
  expect(truncated.endsWith("--u6-end")).toBe(true);

  const baseMs = Date.parse("2026-12-10T09:00:00.000Z");
  expect(formatLiveElapsedDuration("zh-CN", "2026-12-10T09:00:00.000Z", baseMs + 15_000)).toBe("15 秒");
  expect(formatLiveElapsedDuration("en", "2026-12-10T09:00:00.000Z", baseMs + 15_000)).toBe("15s");
  expect(formatLiveElapsedDuration("zh-CN", "2026-12-10T09:00:00.000Z", baseMs + 185_000)).toBe("3 分钟");

  const runningRead = makeToolBlock({
    id: "live_r", toolName: "Read", status: "running", summary: "src/app.ts", timestamp: "2026-12-10T09:00:00.000Z",
  });
  expect(
    resolveLiveActivity({
      locale: "zh-CN", agent: makeWorkingAgent(), viewingPreviousSession: false,
      trailingRunningTool: runningRead, nowMs: baseMs + 12_000,
    }),
  ).toEqual({ verb: "正在读取文件", detail: "src/app.ts", elapsed: "12 秒" });

  expect(
    resolveLiveActivity({
      locale: "zh-CN", agent: makeWorkingAgent(), viewingPreviousSession: false,
      trailingRunningTool: null, nowMs: baseMs + 8_000,
    }),
  ).toEqual({ verb: "处理中", detail: null, elapsed: "8 秒" });

  expect(
    resolveLiveActivity({
      locale: "zh-CN", agent: makeWorkingAgent({ status: "idle" }), viewingPreviousSession: false,
      trailingRunningTool: runningRead, nowMs: baseMs + 12_000,
    }),
  ).toBeNull();
});
