// @vitest-environment happy-dom
// 手机两行的补充：截断的字读屏拿得到全文、转屏时跟着换、名字去掉角色后不能变空、带 waitingOn=owner 时优先展示待批说明。
import {
  AgentSummarySchema,
  ListQuestionsOutputSchema,
  type AgentSummary,
  type PendingQuestion,
} from "@orca-board/contract";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, expect, it } from "vitest";
import { setViewport } from "../../testing/board-alerts/board-alerts-render-test-fixture.tsx";
import { tapWithFinger } from "../../testing/board-shell/foreground-version-update-test-fixture.tsx";
import { AgentRow } from "./AgentRow.tsx";
import { PendingApprovalsContext, usePendingApprovalsByAgent } from "./approval-activity.ts";

const NOW_MS = Date.parse("2026-12-21T12:00:00.000Z");
const ASKED_AT = "2026-12-21T11:57:00.000Z";
const PROJECT_ID = "local:m1:aaaaaaaaaaaaaaaa";
const LONG_ACTIVITY = "正在补断网的测试，顺带把三份旧夹具里重复的假命令合成一份，再逐条跑一遍";

afterEach(cleanup);

function agentNamed(name: string, roleLabel: string | null): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t9", terminalId: "m1:t9", machineCode: "m1", machineLabel: null, projectId: PROJECT_ID,
    name, provider: "claude_code", status: "working", waitingKind: null, statusSince: ASKED_AT,
    activity: LONG_ACTIVITY, turnSeq: 1, parentTerminalId: null, roleLabel, groupLabel: null,
  });
}

function waitingApprovalAgent(terminalRawActivity: string): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t9",
    terminalId: "m1:t9",
    machineCode: "m1",
    machineLabel: null,
    projectId: PROJECT_ID,
    name: "工人：状态核对",
    provider: "claude_code",
    status: "waiting",
    waitingKind: "approval",
    waitingOn: { kind: "owner", since: ASKED_AT },
    statusSince: ASKED_AT,
    lastActivityAt: ASKED_AT,
    activity: terminalRawActivity,
    turnSeq: 2,
    conversationSeq: 2,
    parentTerminalId: null,
    roleLabel: "worker.simple",
    groupLabel: null,
  });
}

function makePhonePendingApproval(params: {
  readonly id: string;
  readonly questionNumber: number;
  readonly askedAt: string;
  readonly source: "hook" | "observed";
  readonly toolName: string;
  readonly summary: string | null;
  readonly command: string | null;
  readonly inputPreview: string | null;
}): PendingQuestion {
  const parsed = ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-21T12:00:00.000Z",
    totalCount: 1,
    groups: [],
    questions: [{
      id: params.id,
      questionNumber: params.questionNumber,
      source: params.source,
      answerableOnBoard: params.source === "hook",
      kind: "approval",
      agentId: "m1:t9",
      agentName: "工人：状态核对",
      provider: "claude_code",
      machineCode: "m1",
      machineLabel: null,
      projectId: PROJECT_ID,
      projectName: "alpha-repo",
      isWorkerRole: true,
      askedAt: params.askedAt,
      approval: {
        toolName: params.toolName,
        summary: params.summary,
        command: params.command,
        inputPreview: params.inputPreview,
        suggestions: [],
      },
    }],
  });
  const first = parsed.questions[0];
  if (first === undefined) throw new Error("missing phone test approval");
  return first;
}

function PhoneApprovalHarness(props: {
  readonly agent: AgentSummary;
  readonly questions: readonly PendingQuestion[];
  readonly onSelect?: (agent: AgentSummary) => void;
}): ReactElement {
  const approvals = usePendingApprovalsByAgent(props.questions);
  return (
    <PendingApprovalsContext value={approvals}>
      <ul role="tree">
        <AgentRow
          locale="zh-CN"
          agent={props.agent}
          isSidebar={false}
          referenceNowMs={NOW_MS}
          isSelected={false}
          tabIndex={0}
          onSelectAgent={props.onSelect ?? (() => undefined)}
          onMarkReadAgent={() => undefined}
        />
      </ul>
    </PendingApprovalsContext>
  );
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

it("手机行带真实 waitingOn=owner 时：优先展示当前最早待批说明或类别词，切换及清空后回退「等你」且不露终端原话", () => {
  setViewport(390, 844);
  const rawCmd = "rm -rf ./dist-cache";
  const terminalRaw = `Claude needs your permission to use Bash: ${rawCmd}`;
  const agent = waitingApprovalAgent(terminalRaw);
  const firstQ = makePhonePendingApproval({
    id: "q:phone_001",
    questionNumber: 1,
    askedAt: "2026-12-21T11:57:00.000Z",
    source: "hook",
    toolName: "Bash",
    summary: "清理本地构建缓存目录",
    command: rawCmd,
    inputPreview: JSON.stringify({ command: rawCmd, description: "清理本地构建缓存目录" }),
  });
  const secondQ = makePhonePendingApproval({
    id: "q:phone_002",
    questionNumber: 2,
    askedAt: "2026-12-21T11:58:30.000Z",
    source: "hook",
    toolName: "Write",
    summary: "/work/alpha/apps/board/src/AgentRow.tsx",
    command: null,
    inputPreview: JSON.stringify({ file_path: "/work/alpha/apps/board/src/AgentRow.tsx", content: "const x = 1;" }),
  });
  const fallbackObs = makePhonePendingApproval({
    id: "q:obs_m1_t9",
    questionNumber: 10_001,
    askedAt: ASKED_AT,
    source: "observed",
    toolName: "permission",
    summary: terminalRaw,
    command: null,
    inputPreview: null,
  });

  const selected: string[] = [];
  const view = render(
    <PhoneApprovalHarness agent={agent} questions={[secondQ, firstQ]} onSelect={(a) => { selected.push(a.id); }} />,
  );
  const row = screen.getByRole("treeitem");
  const readLine2 = (): string => document.getElementById(row.getAttribute("aria-describedby") ?? "")?.textContent ?? "";

  expect(readLine2()).toBe("清理本地构建缓存目录3 分钟前");
  expect(readLine2()).not.toContain("Claude needs your permission");
  expect(readLine2()).not.toContain(rawCmd);
  const titles = [...row.querySelectorAll("[title]")].map((el) => el.getAttribute("title") ?? "").join("\n");
  expect(titles).toContain(rawCmd);

  tapWithFinger(screen.getByTestId("agent-open-m1:t9"));
  expect(selected).toEqual(["m1:t9"]);

  view.rerender(<PhoneApprovalHarness agent={agent} questions={[secondQ]} />);
  expect(readLine2()).toBe("写文件 AgentRow.tsx3 分钟前");
  expect(readLine2()).not.toContain("/work/alpha");

  view.rerender(<PhoneApprovalHarness agent={agent} questions={[fallbackObs]} />);
  expect(readLine2()).toBe("等你回应3 分钟前");
  expect(readLine2()).not.toContain("Claude needs your permission");
  expect(readLine2()).not.toContain(rawCmd);
});
