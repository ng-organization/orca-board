// @vitest-environment happy-dom
import { AgentIdSchema, ConversationBlockSchema, type ToolCallBlock } from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { ActivityTraceGroup } from "./ActivityTraceGroup.tsx";

afterEach(() => {
  cleanup();
});

function buildTraceTool(
  id: string,
  toolName: string,
  overrides?: {
    readonly status?: ToolCallBlock["status"];
    readonly summary?: string | null;
    readonly inputPreview?: string | null;
    readonly outputPreview?: string | null;
    readonly diffPath?: string;
  },
): ToolCallBlock {
  const block = ConversationBlockSchema.parse({
    id,
    sessionId: "sess-trace",
    timestamp: "2026-12-15T10:00:00.000Z",
    kind: "tool_call",
    toolCallId: `tu-${id}`,
    toolName,
    status: overrides?.status ?? "succeeded",
    summary: overrides?.summary ?? null,
    inputPreview: overrides?.inputPreview ?? null,
    inputTruncated: false,
    inputOutputId: null,
    fileDiff:
      overrides?.diffPath !== undefined
        ? {
            path: overrides.diffPath,
            before: "oldLine\n",
            after: "newLine\n",
            truncated: false,
            outputId: null,
          }
        : null,
    outputPreview: overrides?.outputPreview ?? null,
    outputTruncated: false,
    outputTotalBytes: null,
    outputId: null,
  });
  if (block.kind !== "tool_call") throw new Error("expected tool_call");
  return block;
}

function renderTraceGroup(blocks: readonly ToolCallBlock[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-trace",
    fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  const noop = (): void => undefined;
  return render(
    <QueryClientProvider client={queryClient}>
      <ActivityTraceGroup
        locale="zh-CN"
        apiBundle={apiBundle}
        agentId={AgentIdSchema.parse("m1:t1")}
        blocks={blocks}
        onUnauthorized={noop}
        onVersionMismatch={noop}
      />
    </QueryClientProvider>,
  );
}

it("renders localized action names in expanded rows without exposing Read/Grep/Glob/list_dir/Bash", () => {
  const blocks = [
    buildTraceTool("r1", "Read", {
      summary: "src/u6-read-1.ts",
      inputPreview: JSON.stringify({ file_path: "src/u6-read-1.ts" }),
    }),
    buildTraceTool("g1", "Grep", {
      summary: "src/",
      inputPreview: JSON.stringify({ pattern: "U6_GREP_PATTERN_ALPHA", path: "src/" }),
    }),
    buildTraceTool("f1", "Glob", {
      summary: "src/**/*.u6-glob.ts",
      inputPreview: JSON.stringify({ pattern: "src/**/*.u6-glob.ts" }),
    }),
    buildTraceTool("l1", "list_dir", {
      inputPreview: JSON.stringify({ DirectoryPath: "apps/board/src" }),
    }),
    buildTraceTool("c1", "Bash", { inputPreview: "{}" }),
  ];

  renderTraceGroup(blocks);
  const toggle = screen.getByTestId("tool-toggle-r1");
  expect(toggle.textContent).toContain("跑了 1 条命令、读了 1 个文件、搜了 2 次、列了 1 个目录");

  fireEvent.click(toggle);
  const body = screen.getByTestId("tool-call-body-r1");
  const text = body.textContent;
  expect(text).toContain("读取");
  expect(text).toContain("src/u6-read-1.ts");
  expect(text).toContain("搜索");
  expect(text).toContain("U6_GREP_PATTERN_ALPHA · src/");
  expect(text).toContain("查找");
  expect(text).toContain("src/**/*.u6-glob.ts");
  expect(text).toContain("apps/board/src");
  expect(text).toContain("命令");
  expect(text).not.toMatch(/\b(?:Read|Grep|Glob|list_dir|Bash)\b/u);
});

it("displays failed Edit with fileDiff as an error trace row with target path and error output", () => {
  const failedEdit = buildTraceTool("ef1", "Edit", {
    status: "failed",
    diffPath: "src/broken-target.ts",
    outputPreview: "Error: target snippet did not match file content",
  });

  renderTraceGroup([failedEdit]);
  const toggle = screen.getByTestId("tool-toggle-ef1");
  expect(toggle.textContent).toContain("编辑 · src/broken-target.ts");
  expect(toggle.textContent).not.toContain("修改了");
  expect(toggle.textContent).not.toMatch(/\bEdit\b/u);

  fireEvent.click(toggle);
  const row = screen.getByTestId("trace-item-ef1");
  expect(row.textContent).toContain("编辑");
  expect(row.textContent).toContain("src/broken-target.ts");
  expect(row.textContent).toContain("失败");
  expect(screen.getByTestId("tool-output-ef1").textContent).toContain(
    "Error: target snippet did not match file content",
  );
});
