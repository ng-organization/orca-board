// @vitest-environment happy-dom
// 手机两行的补充：截断的字读屏拿得到全文、转屏时跟着换、名字去掉角色后不能变空。
import { AgentSummarySchema, type AgentSummary } from "@orca-board/contract";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { setViewport } from "../../testing/board-alerts/board-alerts-render-test-fixture.tsx";
import { AgentRow } from "./AgentRow.tsx";

const NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");
const LONG_ACTIVITY = "正在补断网的测试，顺带把三份旧夹具里重复的假命令合成一份，再逐条跑一遍";

afterEach(cleanup);

function agentNamed(name: string, roleLabel: string | null): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t9", terminalId: "m1:t9", machineCode: "m1", machineLabel: null, projectId: "local:m1:aaaaaaaaaaaaaaaa",
    name, provider: "claude_code", status: "working", waitingKind: null, statusSince: "2026-12-21T11:57:00.000Z",
    activity: LONG_ACTIVITY, turnSeq: 1, parentTerminalId: null, roleLabel, groupLabel: null,
  });
}

function renderRow(agent: AgentSummary): HTMLElement {
  render(
    <ul role="tree">
      <AgentRow
        locale="zh-CN" agent={agent} isSidebar={false} referenceNowMs={NOW_MS} isSelected={false} tabIndex={0}
        onSelectAgent={() => undefined} onMarkReadAgent={() => undefined}
      />
    </ul>,
  );
  return screen.getByRole("treeitem");
}

it("读屏：整行和打开按钮都用第二行当说明，在干什么是全文", () => {
  setViewport(390, 844);
  const row = renderRow(agentNamed("工人：挡住真网络", "worker.simple"));
  for (const el of [row, screen.getByTestId("agent-open-m1:t9")]) {
    const described = document.getElementById(el.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toContain(LONG_ACTIVITY);
  }
});

it.each([
  { kind: "名字里带角色", name: "工人：挡住真网络", role: "worker.simple" },
  { kind: "名字里不带角色", name: "挡住真网络", role: "worker.simple" },
  { kind: "没有角色", name: "挡住真网络", role: null },
])("读屏：说明里不重复角色，行的名字里已经有了（$kind）", ({ name, role }) => {
  setViewport(390, 844);
  const row = renderRow(agentNamed(name, role));
  const described = document.getElementById(row.getAttribute("aria-describedby") ?? "")?.textContent ?? "";
  expect(described).toBe(`${LONG_ACTIVITY}3 分钟前`);
  expect((row.getAttribute("aria-label") ?? "").includes("角色：工人")).toBe(role !== null);
  expect(row.textContent.split("工人").length - 1, "屏幕上角色写几次").toBe(role === null ? 0 : 1);
});

it("转屏、拉宽窗口时两种摆法跟着换", () => {
  setViewport(390, 844);
  const row = renderRow(agentNamed("工人：挡住真网络", "worker.simple"));
  expect(row.textContent).not.toContain("工人：");
  act(() => { setViewport(844, 390); });
  expect(row.textContent).toContain("工人：挡住真网络");
  act(() => { setViewport(390, 844); });
  expect(row.textContent).not.toContain("工人：");
});

it.each([["工人：", "worker.simple", "工人："], ["帮手：查日志", "帮手", "查日志"]])("名字「%s」、角色 %s：第一行写「%s」", (name, role, shown) => {
  setViewport(390, 844);
  renderRow(agentNamed(name, role));
  expect(screen.getByText(shown, { exact: true }).getAttribute("title")).toBe(name);
});
