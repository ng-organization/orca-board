// @vitest-environment happy-dom
// 「已截断」小标签用灰的：收起时标题上一个，展开后输出旁边一个，两处都是。琥珀色只留给「等你」（决定第 85 条）。
import { AgentIdSchema, ConversationBlockSchema } from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { ActivityTraceGroup } from "./ActivityTraceGroup.tsx";

afterEach(cleanup);

/** 管颜色的类名（字号 text-caption 之类不算）。 */
function colorClasses(el: HTMLElement): readonly string[] {
  return [...el.classList].filter((name) => /^(?:bg|text|border)-/u.test(name) && name !== "text-caption");
}

it("「已截断」两处都是灰底灰字，不用「等你」的颜色", () => {
  const block = ConversationBlockSchema.parse({
    id: "cut1", sessionId: "sess-cut", timestamp: "2026-12-15T10:00:00.000Z", kind: "tool_call", toolCallId: "tu-cut1",
    toolName: "Bash", status: "succeeded", summary: "pnpm test", inputPreview: null, inputTruncated: false, inputOutputId: null,
    fileDiff: null, outputPreview: "line 1", outputTruncated: true, outputTotalBytes: 4096, outputId: "out:cut1",
  });
  if (block.kind !== "tool_call") throw new Error("expected tool_call");
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-cut", fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ActivityTraceGroup
        locale="zh-CN" apiBundle={apiBundle} agentId={AgentIdSchema.parse("m1:t1")} blocks={[block]}
        onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
      />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByTestId("tool-toggle-cut1"));

  const badges = screen.getAllByText("已截断");
  expect(badges).toHaveLength(2);
  for (const badge of badges) {
    const colors = colorClasses(badge);
    expect(colors.some((name) => name.startsWith("text-text-")), "字是灰的").toBe(true);
    expect(colors.filter((name) => !/^(?:text-text|bg-bg|border-border)-/u.test(name)), "只许用灰色那几档").toEqual([]);
  }
});
