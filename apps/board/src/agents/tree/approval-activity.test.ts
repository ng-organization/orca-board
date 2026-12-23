import {
  AgentSummarySchema,
  ListQuestionsOutputSchema,
  type AgentSummary,
  type PendingQuestion,
} from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { resolveRowActivity } from "./approval-activity.ts";

const SERVER_TIME = "2026-12-23T12:00:00.000Z";
const PROJECT_ID = "local:m1:aaaaaaaaaaaaaaaa";

function makeApprovalAgent(activity: string | null = "Allow Write(/work/a.ts)?"): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: null,
    projectId: PROJECT_ID,
    name: "工人：甲",
    provider: "claude_code",
    status: "waiting",
    waitingKind: "approval",
    statusSince: SERVER_TIME,
    lastActivityAt: SERVER_TIME,
    activity,
    turnSeq: 1,
    conversationSeq: 1,
    parentTerminalId: null,
    roleLabel: "worker.simple",
    groupLabel: null,
  });
}

function buildHookApproval(
  toolName: string,
  toolInput: Readonly<Record<string, string>>,
): PendingQuestion {
  const readVal = (key: string): string | null => {
    const raw = toolInput[key];
    return typeof raw === "string" && raw.length > 0 ? raw : null;
  };
  const command = readVal("command");
  const summary = readVal("description") ?? readVal("file_path") ?? readVal("url") ?? command;
  const previewRaw = JSON.stringify(toolInput);
  const parsed = ListQuestionsOutputSchema.parse({
    serverTime: SERVER_TIME,
    totalCount: 1,
    groups: [],
    questions: [
      {
        id: "q:hook_edge_01",
        questionNumber: 1,
        source: "hook",
        answerableOnBoard: true,
        kind: "approval",
        agentId: "m1:t1",
        agentName: "工人：甲",
        provider: "claude_code",
        machineCode: "m1",
        machineLabel: null,
        projectId: PROJECT_ID,
        projectName: "alpha-repo",
        isWorkerRole: true,
        askedAt: SERVER_TIME,
        approval: {
          toolName,
          summary: summary !== null ? summary.slice(0, 1000) : null,
          command: command !== null ? command.slice(0, 8000) : null,
          inputPreview: previewRaw.slice(0, 8000),
          suggestions: [],
        },
      },
    ],
  });
  const first = parsed.questions[0];
  if (first === undefined) throw new Error("missing parsed approval question");
  return first;
}

describe("resolveRowActivity edge cases for truncated hook inputs and unknown tools", () => {
  it("keeps category + filename when Write inputPreview is truncated (>8000 chars) and no description was provided", () => {
    const bigBody = "x".repeat(12_000);
    const questionAfterContent = buildHookApproval("Write", {
      content: bigBody,
      file_path: "/work/alpha/apps/board/src/agents/tree/AgentRow.tsx",
    });
    expect(resolveRowActivity("zh-CN", makeApprovalAgent(), questionAfterContent)).toEqual({
      text: "写文件 AgentRow.tsx",
      title: "写文件 AgentRow.tsx",
    });

    const questionBeforeContent = buildHookApproval("Edit", {
      file_path: "/work/alpha/apps/board/src/agents/tree/PhoneAgentRow.tsx",
      old_string: "a",
      new_string: bigBody,
    });
    expect(resolveRowActivity("en", makeApprovalAgent(), questionBeforeContent)).toEqual({
      text: "Write file PhoneAgentRow.tsx",
      title: "Write file PhoneAgentRow.tsx",
    });
  });

  it("preserves explicit description when Write inputPreview is truncated (>8000 chars)", () => {
    const bigBody = "y".repeat(12_000);
    const question = buildHookApproval("Write", {
      content: bigBody,
      file_path: "/work/alpha/apps/board/src/agents/tree/AgentRow.tsx",
      description: "写入左栏行的配色与停住时间去重逻辑",
    });
    expect(resolveRowActivity("zh-CN", makeApprovalAgent(), question)).toEqual({
      text: "写入左栏行的配色与停住时间去重逻辑",
      title: "写入左栏行的配色与停住时间去重逻辑",
    });
  });

  it("does not mistake a >1000-char Bash command truncated in summary for an explicit description", () => {
    const longCommand = `pnpm --filter @orca-board/board test -- ${"apps/board/src/sample.test.ts ".repeat(50).trim()}`;
    expect(longCommand.length).toBeGreaterThan(1000);
    const question = buildHookApproval("Bash", { command: longCommand });
    const resolved = resolveRowActivity("zh-CN", makeApprovalAgent(), question);
    expect(resolved.text).toBe("跑命令");
    expect(resolved.title).toContain(longCommand);
  });

  it("omits activity text for other tools without description while showing description when provided", () => {
    const withoutDesc = buildHookApproval("mcp__custom__deploy", { target: "staging" });
    expect(resolveRowActivity("zh-CN", makeApprovalAgent(), withoutDesc)).toEqual({
      text: null,
      title: null,
    });

    const withDesc = buildHookApproval("mcp__custom__deploy", {
      target: "staging",
      description: "校验预发环境健康检查探针",
    });
    expect(resolveRowActivity("zh-CN", makeApprovalAgent(), withDesc)).toEqual({
      text: "校验预发环境健康检查探针",
      title: "校验预发环境健康检查探针",
    });
  });
});
