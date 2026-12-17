// @vitest-environment happy-dom
import { AgentIdSchema, ConversationBlockSchema, type ToolCallBlock } from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { FileDiffGroup } from "./FileDiffGroup.tsx";

afterEach(() => {
  cleanup();
});

function buildDiffTool(params: {
  readonly id: string;
  readonly path: string;
  readonly before: string;
  readonly after: string;
  readonly status?: ToolCallBlock["status"];
}): ToolCallBlock {
  const block = ConversationBlockSchema.parse({
    id: params.id,
    sessionId: "sess-diff",
    timestamp: "2026-12-15T11:00:00.000Z",
    kind: "tool_call",
    toolCallId: `diff-${params.id}`,
    toolName: "Edit",
    status: params.status ?? "succeeded",
    summary: params.path,
    inputPreview: null,
    inputTruncated: false,
    inputOutputId: null,
    fileDiff: {
      path: params.path,
      before: params.before,
      after: params.after,
      truncated: false,
      outputId: null,
    },
    outputPreview: "updated",
    outputTruncated: false,
    outputTotalBytes: 7,
    outputId: null,
  });
  if (block.kind !== "tool_call") throw new Error("expected tool_call");
  return block;
}

function renderDiffGroup(blocks: readonly ToolCallBlock[]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-diff",
    fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  const noop = (): void => undefined;
  return render(
    <QueryClientProvider client={queryClient}>
      <FileDiffGroup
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

it("deduplicates repeated edits on the same file into a single-file header with summed +/- stats", () => {
  const blocks = [
    buildDiffTool({
      id: "d1",
      path: "src/foo.ts",
      before: "const a = 1;\n",
      after: "const a = 2;\nconst b = 3;\n",
    }),
    buildDiffTool({
      id: "d2",
      path: "src/foo.ts",
      before: "export const x = false;\n",
      after: "export const x = true;\nexport const y = 1;\nexport const z = 2;\n",
    }),
  ];

  renderDiffGroup(blocks);
  const toggle = screen.getByTestId("tool-toggle-d1");
  expect(toggle.textContent).toContain("修改了");
  expect(toggle.textContent).toContain("src/foo.ts");
  expect(toggle.textContent).not.toContain("2 个文件");
  expect(toggle.textContent).toContain("+5");
  expect(toggle.textContent).toContain("-2");

  fireEvent.click(toggle);
  expect(screen.getAllByTestId("file-diff-view")).toHaveLength(2);
});

it("counts distinct files across multi-file edits, handles empty diff text, and ignores non-succeeded blocks", () => {
  const multiBlocks = [
    buildDiffTool({ id: "m1", path: "src/a.ts", before: "a1\n", after: "a2\n" }),
    buildDiffTool({ id: "m2", path: "src/a.ts", before: "a2\n", after: "a3\n" }),
    buildDiffTool({ id: "m3", path: "src/b.ts", before: "", after: "" }),
  ];

  const { unmount } = renderDiffGroup(multiBlocks);
  const toggle = screen.getByTestId("tool-toggle-m1");
  expect(toggle.textContent).toContain("修改了 2 个文件");
  expect(toggle.textContent).not.toContain("3 个文件");
  expect(toggle.textContent).toContain("+2");
  expect(toggle.textContent).toContain("-2");

  fireEvent.click(toggle);
  const views = screen.getAllByTestId("file-diff-view");
  expect(views).toHaveLength(3);
  expect(views[2]?.textContent).toContain("src/b.ts+0-0");
  unmount();

  const failedOnly = [
    buildDiffTool({ id: "f1", path: "src/fail.ts", before: "x\n", after: "y\n", status: "failed" }),
    buildDiffTool({ id: "r1", path: "src/run.ts", before: "x\n", after: "y\n", status: "running" }),
  ];
  const emptyRes = renderDiffGroup(failedOnly);
  expect(emptyRes.container.firstChild).toBeNull();
});
