import {
  AgentSummarySchema,
  ListQuestionsOutputSchema,
  type AgentSummary,
  type PendingQuestion,
} from "@orca-board/contract";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { parseToolInputObject } from "../../conversation/activity/tool-preview.ts";
import {
  PendingApprovalsContext,
  resolveRowActivity,
  usePendingApprovalForAgent,
  usePendingApprovalsByAgent,
} from "./approval-activity.ts";

const SERVER_TIME = "2026-12-23T12:00:00.000Z";
const PROJECT_ID = "local:m1:aaaaaaaaaaaaaaaa";
const REMOTE_PROJECT_ID = "local:m2:bbbbbbbbbbbbbbbb";
const OBSERVED_SUMMARY_KEYS = [
  "command", "CommandLine", "file_path", "Path", "TargetFile", "path",
  "pattern", "query", "description", "toolSummary", "url",
] as const;

function makeApprovalAgent(overrides: Partial<AgentSummary> = {}): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null, projectId: PROJECT_ID,
    name: "工人：甲", provider: "claude_code", status: "waiting", waitingKind: "approval",
    statusSince: SERVER_TIME, lastActivityAt: SERVER_TIME, activity: "Allow Write(/work/a.ts)?",
    turnSeq: 1, conversationSeq: 1, parentTerminalId: null, roleLabel: "worker.simple", groupLabel: null,
    ...overrides,
  });
}

function readTopLevelStr(input: Readonly<Record<string, unknown>>, key: string): string | null {
  const raw = input[key];
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

function buildHookApproval(
  toolName: string,
  toolInput: Readonly<Record<string, unknown>>,
  meta: { readonly id?: string; readonly agentId?: string; readonly questionNumber?: number; readonly askedAt?: string } = {},
): PendingQuestion {
  const command = readTopLevelStr(toolInput, "command");
  const summary =
    readTopLevelStr(toolInput, "description") ??
    readTopLevelStr(toolInput, "file_path") ??
    readTopLevelStr(toolInput, "url") ??
    command;
  const previewRaw = Object.keys(toolInput).length > 0 ? JSON.stringify(toolInput) : "";
  const parsed = ListQuestionsOutputSchema.parse({
    serverTime: SERVER_TIME, totalCount: 1, groups: [],
    questions: [{
      id: meta.id ?? "q:hook_edge_01", questionNumber: meta.questionNumber ?? 1,
      source: "hook", answerableOnBoard: true, kind: "approval",
      agentId: meta.agentId ?? "m1:t1", agentName: "工人：甲", provider: "claude_code",
      machineCode: "m1", machineLabel: null, projectId: PROJECT_ID, projectName: "alpha-repo",
      isWorkerRole: true, askedAt: meta.askedAt ?? SERVER_TIME,
      approval: {
        toolName,
        summary: summary !== null ? summary.slice(0, 1000) : null,
        command: command !== null ? command.slice(0, 8000) : null,
        inputPreview: previewRaw.length > 0 ? previewRaw.slice(0, 8000) : null,
        suggestions: [],
      },
    }],
  });
  const first = parsed.questions[0];
  if (first === undefined) throw new Error("missing parsed approval question");
  return first;
}

/** 照 block-sanitizer.ts + observed-question-extractor.ts 真实字段顺序与截断规则构造远端/观测待批。 */
function buildObservedToolApproval(
  toolName: string,
  toolInput: Readonly<Record<string, unknown>>,
): PendingQuestion {
  let blockSummary: string | null = null;
  for (const key of OBSERVED_SUMMARY_KEYS) {
    const val = readTopLevelStr(toolInput, key);
    if (val !== null && val.trim().length > 0) {
      blockSummary = val.replaceAll("/work/home/dev", "~").replace(/\s+/gu, " ").trim().slice(0, 500);
      break;
    }
  }
  const rawJson = Object.keys(toolInput).length > 0 ? JSON.stringify(toolInput) : "";
  const scrubbedJson = rawJson.replaceAll("/work/home/dev", "~");
  const rawCmd = readTopLevelStr(toolInput, "command") ?? readTopLevelStr(toolInput, "CommandLine");
  const extractedCmd =
    rawCmd !== null && rawCmd.length <= 8000 && scrubbedJson.length <= 8000
      ? rawCmd.replaceAll("/work/home/dev", "~")
      : null;
  const parsed = ListQuestionsOutputSchema.parse({
    serverTime: SERVER_TIME, totalCount: 1, groups: [],
    questions: [{
      id: "q:obs_tool_01", questionNumber: 10_001, source: "observed", answerableOnBoard: false,
      kind: "approval", agentId: "m2:t1", agentName: "远端工人", provider: "claude_code",
      machineCode: "m2", machineLabel: "build-node", projectId: REMOTE_PROJECT_ID, projectName: "remote-repo",
      isWorkerRole: false, askedAt: SERVER_TIME,
      approval: {
        toolName, summary: blockSummary, command: extractedCmd,
        inputPreview: scrubbedJson.length > 0 ? scrubbedJson.slice(0, 8000) : null,
        suggestions: [],
      },
    }],
  });
  const first = parsed.questions[0];
  if (first === undefined) throw new Error("missing parsed observed approval");
  return first;
}

function ApprovalContextChild(props: { readonly agent: AgentSummary }): ReactElement {
  const pending = usePendingApprovalForAgent(props.agent.id);
  const activity = resolveRowActivity("zh-CN", props.agent, pending);
  return createElement("span", null, activity.text ?? "EMPTY");
}

function ApprovalContextProbe(props: {
  readonly agent: AgentSummary;
  readonly questions: readonly PendingQuestion[];
}): ReactElement {
  const map = usePendingApprovalsByAgent(props.questions);
  return createElement(PendingApprovalsContext, { value: map }, createElement(ApprovalContextChild, { agent: props.agent }));
}

it("handles >8000-char Bash truncation both without description and with description pushed past 8000 chars", () => {
  const hugeCommand = `pnpm --filter @orca-board/board test -- ${"apps/board/src/agents/tree/sample-case.test.tsx ".repeat(200).trim()}`;
  expect(hugeCommand.length).toBeGreaterThan(9000);

  const withoutDesc = buildHookApproval("Bash", { command: hugeCommand });
  expect(withoutDesc.approval?.inputPreview?.length).toBe(8000);
  expect(parseToolInputObject(withoutDesc.approval?.inputPreview ?? null)).toBeNull();
  const fallback = resolveRowActivity("zh-CN", makeApprovalAgent(), withoutDesc);
  expect(fallback.text).toBe("跑命令");
  expect(fallback.title).toContain(hugeCommand.slice(0, 8000));

  const withPushedDesc = buildHookApproval("Bash", {
    command: hugeCommand,
    description: "批量运行左栏树组件回归单测",
  });
  expect(parseToolInputObject(withPushedDesc.approval?.inputPreview ?? null)).toBeNull();
  const described = resolveRowActivity("zh-CN", makeApprovalAgent(), withPushedDesc);
  expect(described.text).toBe("批量运行左栏树组件回归单测");
  expect(described.title).toContain(hugeCommand.slice(0, 8000));
});

it("extracts spaced or extensionless filenames from prefix and falls back to bare category when pushed past 8000 chars", () => {
  const bigBody = "x".repeat(12_000);
  const spacedInPrefix = buildHookApproval("Write", { file_path: "apps/my dir/AgentRow.tsx", content: bigBody });
  expect(resolveRowActivity("zh-CN", makeApprovalAgent(), spacedInPrefix)).toEqual({
    text: "写文件 AgentRow.tsx", title: "写文件 AgentRow.tsx",
  });

  const extensionlessInPrefix = buildHookApproval("Edit", {
    file_path: "/work/alpha/Dockerfile", old_string: "FROM node:22", new_string: bigBody,
  });
  expect(resolveRowActivity("zh-CN", makeApprovalAgent(), extensionlessInPrefix)).toEqual({
    text: "写文件 Dockerfile", title: "写文件 Dockerfile",
  });

  const spacedPushedOut = buildHookApproval("Write", { content: bigBody, file_path: "apps/my dir/AgentRow.tsx" });
  expect(resolveRowActivity("zh-CN", makeApprovalAgent(), spacedPushedOut)).toEqual({
    text: "写文件", title: "写文件",
  });

  const dockerfilePushedOut = buildHookApproval("Write", { content: bigBody, file_path: "Dockerfile" });
  expect(resolveRowActivity("en", makeApprovalAgent(), dockerfilePushedOut)).toEqual({
    text: "Write file", title: "Write file",
  });
});

it("never mangles slash-containing Chinese descriptions into fake filenames under >8000-char truncation", () => {
  const bigBody = "y".repeat(12_000);
  const inlineSlashDesc = buildHookApproval("Write", {
    description: "统一左栏/页头配色", file_path: "/work/alpha/AgentRow.tsx", content: bigBody,
  });
  expect(resolveRowActivity("zh-CN", makeApprovalAgent(), inlineSlashDesc)).toEqual({
    text: "统一左栏/页头配色", title: "统一左栏/页头配色",
  });

  const leadingSlashDesc = buildHookApproval("Edit", {
    description: "/questions 待批说明", file_path: "/work/alpha/PhoneAgentRow.tsx", new_string: bigBody,
  });
  expect(resolveRowActivity("zh-CN", makeApprovalAgent(), leadingSlashDesc)).toEqual({
    text: "/questions 待批说明", title: "/questions 待批说明",
  });

  const pushedSlashDesc = buildHookApproval("Write", {
    content: bigBody, file_path: "/work/alpha/AgentRow.tsx", description: "统一左栏/页头配色",
  });
  expect(resolveRowActivity("zh-CN", makeApprovalAgent(), pushedSlashDesc)).toEqual({
    text: "写文件", title: "写文件",
  });
});

it("reads lowercase path for edit tools without leaking editor subcommand into hover title", () => {
  const fullEdit = buildHookApproval("str_replace_editor", {
    command: "str_replace", path: "/work/alpha/apps/board/src/agents/tree/PhoneAgentRow.tsx",
    old_str: "old", new_str: "new",
  });
  expect(resolveRowActivity("zh-CN", makeApprovalAgent(), fullEdit)).toEqual({
    text: "写文件 PhoneAgentRow.tsx", title: "写文件 PhoneAgentRow.tsx",
  });

  const truncatedEdit = buildHookApproval("edit_file", {
    command: "str_replace", path: "/work/alpha/Makefile", new_str: "z".repeat(10_000),
  });
  expect(resolveRowActivity("zh-CN", makeApprovalAgent(), truncatedEdit)).toEqual({
    text: "写文件 Makefile", title: "写文件 Makefile",
  });
});

it("ignores nested JSON fields and never leaks summary path or URL on truncated other or open_url tools", () => {
  const bigPayload = "p".repeat(12_000);
  const otherWithPushedPath = buildHookApproval("mcp__custom__sync", {
    meta: { description: "嵌套子对象里的假说明", path: "/nested/Fake.tsx" },
    items: [{ description: "数组元素里的假说明" }],
    payload: bigPayload, file_path: "/work/secret/internal-config.json",
  });
  expect(resolveRowActivity("zh-CN", makeApprovalAgent(), otherWithPushedPath)).toEqual({ text: null, title: null });

  const otherWithPushedUrl = buildHookApproval("mcp__custom__webhook", {
    payload: bigPayload, url: "https://internal.example.test/hooks/secret",
  });
  expect(resolveRowActivity("zh-CN", makeApprovalAgent(), otherWithPushedUrl)).toEqual({ text: null, title: null });

  const writeWithNestedDesc = buildHookApproval("Write", {
    meta: { description: "嵌套假说明", file_path: "/nested/Wrong.tsx" },
    content: bigPayload, file_path: "/work/alpha/RealTarget.tsx",
  });
  expect(resolveRowActivity("zh-CN", makeApprovalAgent(), writeWithNestedDesc)).toEqual({
    text: "写文件", title: "写文件",
  });

  const webFetchPushedUrl = buildHookApproval("WebFetch", {
    prompt: bigPayload, url: "https://docs.example.test/api",
  });
  expect(resolveRowActivity("zh-CN", makeApprovalAgent(), webFetchPushedUrl)).toEqual({
    text: "打开网址", title: "打开网址",
  });
});

it("resolves remote observed tool approvals despite block.summary putting command or path ahead of description", () => {
  const remoteAgent = makeApprovalAgent({
    id: "m2:t1", terminalId: "m2:t1", machineCode: "m2", machineLabel: "build-node", projectId: REMOTE_PROJECT_ID,
    activity: "Claude needs your permission to use Bash",
  });

  const remoteBashWithDesc = buildObservedToolApproval("Bash", {
    command: "pnpm --filter @orca-board/board test", description: "在远端构建机验证看板单测",
  });
  expect(remoteBashWithDesc.approval?.summary).toBe("pnpm --filter @orca-board/board test");
  expect(resolveRowActivity("zh-CN", remoteAgent, remoteBashWithDesc)).toEqual({
    text: "在远端构建机验证看板单测",
    title: "在远端构建机验证看板单测\npnpm --filter @orca-board/board test",
  });

  const hugeObservedCmd = `/work/home/dev/run.sh ${"--flag=alpha ".repeat(800).trim()}`;
  expect(hugeObservedCmd.length).toBeGreaterThan(9000);
  const remoteTruncatedBash = buildObservedToolApproval("Bash", { command: hugeObservedCmd });
  expect(remoteTruncatedBash.approval?.command).toBeNull();
  expect(resolveRowActivity("zh-CN", remoteAgent, remoteTruncatedBash)).toEqual({
    text: "跑命令", title: "跑命令",
  });

  const remoteObservedEdit = buildObservedToolApproval("str_replace_editor", {
    command: "str_replace", path: "/work/home/dev/repo/apps/board/src/AgentRow.tsx", old_str: "a", new_str: "b",
  });
  expect(resolveRowActivity("zh-CN", remoteAgent, remoteObservedEdit)).toEqual({
    text: "写文件 AgentRow.tsx", title: "写文件 AgentRow.tsx",
  });
});

it("picks the earliest pending approval per agent and switches when earlier items are resolved", () => {
  const agent = makeApprovalAgent({ id: "m1:t1" });
  const later = buildHookApproval(
    "Write", { file_path: "/work/alpha/SecondStep.tsx", content: "export const b = 2;" },
    { id: "q:second_01", agentId: "m1:t1", questionNumber: 2, askedAt: "2026-12-23T11:59:00.000Z" },
  );
  const earlier = buildHookApproval(
    "Bash", { command: "pnpm test", description: "先跑第一条待批检查" },
    { id: "q:first_001", agentId: "m1:t1", questionNumber: 1, askedAt: "2026-12-23T11:57:00.000Z" },
  );
  const other = buildHookApproval(
    "Bash", { command: "echo other", description: "别的 AI 的待批" },
    { id: "q:other_001", agentId: "m1:t9", questionNumber: 1, askedAt: "2026-12-23T11:50:00.000Z" },
  );

  expect(renderToStaticMarkup(createElement(ApprovalContextProbe, { agent, questions: [later, other, earlier] }))).toBe(
    "<span>先跑第一条待批检查</span>",
  );
  expect(renderToStaticMarkup(createElement(ApprovalContextProbe, { agent, questions: [later, other] }))).toBe(
    "<span>写文件 SecondStep.tsx</span>",
  );
  expect(renderToStaticMarkup(createElement(ApprovalContextProbe, { agent, questions: [other] }))).toBe(
    "<span>EMPTY</span>",
  );
});

// 工具名和入参照 Antigravity 真实对话记录：写文件叫 write_file / edit_file，每个字符串值外面还包着一层引号。
it.each(["write_file", "edit_file"])("#1487 criterion 4: names only the file for an Antigravity %s approval, without path or quotes", (toolName) => {
  const agent = makeApprovalAgent({ provider: "agy" });
  const pending = buildObservedToolApproval(toolName, { Path: '"/work/alpha/notes.md"', Content: '"hello"' });
  expect(resolveRowActivity("zh-CN", agent, pending).text).toBe("写文件 notes.md");
});

it("strips only one paired outer quote layer on filename, url, and description while keeping inner quotes intact", () => {
  const agent = makeApprovalAgent({ provider: "agy" });
  const quotedUrl = buildObservedToolApproval("web_fetch", { url: '"https://docs.example.test/hooks?q=\'1\'"' });
  expect(resolveRowActivity("zh-CN", agent, quotedUrl).text).toBe("打开网址 https://docs.example.test/hooks?q='1'");

  const quotedDescWithInner = buildObservedToolApproval("run_command", {
    CommandLine: '"pnpm test"',
    description: '"更新 "停住" 标记灰字"',
  });
  expect(resolveRowActivity("zh-CN", agent, quotedDescWithInner).text).toBe('更新 "停住" 标记灰字');

  const doubleWrappedDesc = buildObservedToolApproval("write_file", {
    Path: '"/work/alpha/notes.md"',
    description: '""保留内层引号""',
  });
  expect(resolveRowActivity("zh-CN", agent, doubleWrappedDesc).text).toBe('"保留内层引号"');

  const truncatedQuotedFile = buildObservedToolApproval("write_file", {
    Path: '"/work/alpha/draft \'v2\'.md"',
    Content: `"${"x".repeat(10_000)}"`,
  });
  expect(resolveRowActivity("zh-CN", agent, truncatedQuotedFile).text).toBe("写文件 draft 'v2'.md");
});

it("#1487 criterion 4: keeps a Claude description's own leading and trailing quotes", () => {
  const description = '"停住" 改成 "灰字"';
  const pending = buildHookApproval("Bash", { command: "pnpm test", description });
  expect(resolveRowActivity("zh-CN", makeApprovalAgent(), pending).text).toBe(description);
});
