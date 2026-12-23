// @vitest-environment happy-dom
import {
  ListQuestionsOutputSchema, Segment5BoardEventSchema,
  type ConversationEvent, type PendingQuestion, type Segment5BoardEvent, type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";
import { setViewport } from "../board-alerts/board-alerts-render-test-fixture.tsx";
import { QueueStream, createMemoryStorage } from "../conversation/board-conversation-test-fixture.ts";
import { ReconnectableBoardStream, createFakeSeg5Fetch, type FakeSeg5ServerState } from "../conversation/board-questions-test-fixture.ts";
import {
  SIDEBAR_DESKTOP_WIDTH, SIDEBAR_PHONE_WIDTH, SIDEBAR_TEST_PROJECT_ID, visibleTextOf,
} from "./agent-row-render-test-fixture.tsx";

const SERVER_TIME = "2026-12-23T12:00:00.000Z";
const ASKED_AT = "2026-12-23T11:58:00.000Z";

interface AgentSeed {
  readonly id: string; readonly name: string; readonly status: "waiting" | "working" | "error";
  readonly waitingKind?: "approval" | "answer" | "login" | null; readonly activity: string | null;
}

/** 照 claude-permission-hook.ts + question-service.ts 今日真实产出的字段形状构造待批条目。 */
function makeHookApprovalQuestion(
  id: string, agentId: string, agentName: string, toolName: string, toolInput: Readonly<Record<string, string>>,
): PendingQuestion {
  const nonEmpty = (key: string): string | null => {
    const val = toolInput[key];
    return typeof val === "string" && val.length > 0 ? val : null;
  };
  const command = nonEmpty("command");
  const summary = nonEmpty("description") ?? nonEmpty("file_path") ?? nonEmpty("url") ?? command;
  const previewRaw = Object.keys(toolInput).length > 0 ? JSON.stringify(toolInput) : "";
  const parsed = ListQuestionsOutputSchema.parse({
    serverTime: SERVER_TIME, totalCount: 1, groups: [],
    questions: [{
      id, questionNumber: 1, source: "hook", answerableOnBoard: true, kind: "approval",
      agentId, agentName, provider: "claude_code", machineCode: "m1", machineLabel: null,
      projectId: SIDEBAR_TEST_PROJECT_ID, projectName: "alpha-repo", isWorkerRole: true, askedAt: ASKED_AT,
      approval: { toolName, summary, command, inputPreview: previewRaw.length > 0 ? previewRaw : null, suggestions: [] },
    }],
  });
  const first = parsed.questions[0];
  if (first === undefined) throw new Error("missing parsed question");
  return first;
}

/** 照 question-observed-builder.ts 的 unrecognizedApproval 今日真实产出的兜底形状构造（未挂钩子且读不到对话记录）。 */
function makeUnrecognizedObservedApproval(agentId: string, agentName: string, terminalActivity: string): PendingQuestion {
  const cleaned = agentId.replace(/[^A-Za-z0-9_-]/gu, "_");
  const parsed = ListQuestionsOutputSchema.parse({
    serverTime: SERVER_TIME, totalCount: 1, groups: [],
    questions: [{
      id: `q:obs_${cleaned}`, questionNumber: 10_002, source: "observed", answerableOnBoard: false, kind: "approval",
      agentId, agentName, provider: "claude_code", machineCode: "m1", machineLabel: null,
      projectId: SIDEBAR_TEST_PROJECT_ID, projectName: "alpha-repo", isWorkerRole: false, askedAt: ASKED_AT,
      observedFallbackScreen: terminalActivity,
      approval: { toolName: "permission", summary: terminalActivity, command: null, inputPreview: null, suggestions: [] },
    }],
  });
  const first = parsed.questions[0];
  if (first === undefined) throw new Error("missing observed fallback question");
  return first;
}

function makeSnapshot(agents: readonly AgentSeed[], seq = 1): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "snapshot", seq, serverTime: SERVER_TIME, reason: seq === 1 ? "initial" : "resync",
    projects: [{
      kind: "local", id: SIDEBAR_TEST_PROJECT_ID, machineCode: "m1", name: "alpha-repo", terminals: [],
      agents: agents.map((a) => ({
        id: a.id, terminalId: a.id, machineCode: "m1", machineLabel: null, projectId: SIDEBAR_TEST_PROJECT_ID,
        name: a.name, provider: "claude_code", status: a.status,
        waitingKind: a.status === "waiting" ? (a.waitingKind ?? "approval") : null,
        statusSince: ASKED_AT, lastActivityAt: ASKED_AT, activity: a.activity,
        turnSeq: 2, conversationSeq: 2, parentTerminalId: null, roleLabel: "worker.simple", groupLabel: null,
      })),
    }],
  });
}

function allTitlesIn(root: Element): string {
  return [root, ...root.querySelectorAll("[title]")]
    .map((el) => el.getAttribute("title") ?? "")
    .filter((text) => text.length > 0)
    .join("\n");
}

async function mountBoardWithQuestions(params: {
  readonly width: number; readonly locale?: Locale;
  readonly agents: readonly AgentSeed[]; readonly questions: PendingQuestion[];
}) {
  cleanup();
  globalThis.localStorage.clear();
  setViewport(params.width, 844);
  const state: FakeSeg5ServerState = { questions: [...params.questions], listCalls: 0, answerCalls: [] };
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-board-device");
  const reconnectStream = new ReconnectableBoardStream();
  const convStream = new QueueStream<ConversationEvent>();
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };
  const screenAdapter: TerminalScreenStreamAdapter = { watchScreen: (...args) => Promise.resolve(screenStream.toIterable(args[1].signal)) };
  render(
    <BoardApp
      apiBundle={createBoardApiClient({ baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: createFakeSeg5Fetch(state) })}
      eventStreamAdapter={reconnectStream.createAdapter()} conversationStreamAdapter={convAdapter}
      terminalScreenStreamAdapter={screenAdapter} credentialStore={credentialStore}
      initialLocale={params.locale ?? "zh-CN"} now={() => Date.parse(SERVER_TIME)}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  reconnectStream.streams[0]?.push(makeSnapshot(params.agents));
  const listTestId = params.width >= 1024 ? "sidebar-project-list" : "project-list";
  const list = await screen.findByTestId(listTestId);
  const user = userEvent.setup();
  await waitFor(() => { expect(within(list).getByTestId(`project-row-${SIDEBAR_TEST_PROJECT_ID}`)).toBeTruthy(); });
  for (const toggle of list.querySelectorAll('[data-testid^="project-row-"] [aria-expanded="false"]')) {
    if (toggle instanceof HTMLElement) await user.click(toggle);
  }
  await waitFor(() => { expect(state.listCalls).toBeGreaterThan(0); });
  const getRow = (agentId: string): HTMLElement => within(list).getByTestId(`agent-row-${agentId}`);
  const pushQuestionsChanged = (questionId: string): void => {
    reconnectStream.streams[0]?.push(Segment5BoardEventSchema.parse({
      kind: "questions_changed", seq: 1, serverTime: "2026-12-23T12:01:00.000Z",
      pendingCount: state.questions.length, changeKind: "answered", questionId,
    }));
  };
  return { state, list, getRow, pushQuestionsChanged };
}

afterEach(() => { cleanup(); globalThis.localStorage.clear(); });

describe("验收标准第 4 条（连同第 6 条埋错）：填了说明的待批条目在电脑与手机左栏的展示", () => {
  it.each([
    { viewName: "电脑左栏 1280px", width: SIDEBAR_DESKTOP_WIDTH },
    { viewName: "手机左栏 390px", width: SIDEBAR_PHONE_WIDTH },
  ])("验收标准第 4、6 条（$viewName · 填了中文说明）：显示中文说明，不露命令原文与终端英文原话，悬停提示保留命令原文", async ({ width }) => {
    const rawCommand = "pnpm --filter @orca-board/server test -- src/service/status-calculator.test.ts";
    const description = "运行后台状态计算单元测试，核对改动没有破坏既有逻辑";
    const terminalRaw = `Claude needs your permission to use Bash: ${rawCommand}`;
    const board = await mountBoardWithQuestions({
      width,
      agents: [{ id: "m1:t1", name: "工人：状态核对", status: "waiting", waitingKind: "approval", activity: terminalRaw }],
      questions: [makeHookApprovalQuestion("q:hook_desc_01", "m1:t1", "工人：状态核对", "Bash", { command: rawCommand, description })],
    });
    const row = board.getRow("m1:t1");
    const visible = visibleTextOf(row);
    expect(visible).toContain(description);
    expect(visible).not.toContain("pnpm --filter");
    expect(visible).not.toContain("Claude needs your permission");
    expect(allTitlesIn(row)).toContain(rawCommand);
  });
});

describe("验收标准第 4 条（连同第 6 条埋错）：没填说明的三类待批操作在中文界面的展示", () => {
  it("验收标准第 4、6 条（没填说明的三类 · 中文界面）：分别写「跑命令」「写文件 + 文件名（不带路径）」「打开网址 + 网址」，可见字不露命令原文，有命令的悬停提示带命令原文", async () => {
    const bashCmd = "git worktree list --porcelain && pnpm --filter @orca-board/board build";
    const writePath = "/work/alpha/apps/board/src/agents/tree/AgentRow.tsx";
    const targetUrl = "https://docs.example.test/guide/webhooks";
    const board = await mountBoardWithQuestions({
      width: SIDEBAR_DESKTOP_WIDTH, locale: "zh-CN",
      agents: [
        { id: "m1:t1", name: "工人：甲", status: "waiting", waitingKind: "approval", activity: `Allow Bash(${bashCmd})?` },
        { id: "m1:t2", name: "工人：乙", status: "waiting", waitingKind: "approval", activity: `Allow Write(${writePath})?` },
        { id: "m1:t3", name: "工人：丙", status: "waiting", waitingKind: "approval", activity: `Allow WebFetch(${targetUrl})?` },
      ],
      questions: [
        makeHookApprovalQuestion("q:hook_bash_01", "m1:t1", "工人：甲", "Bash", { command: bashCmd }),
        makeHookApprovalQuestion("q:hook_write_01", "m1:t2", "工人：乙", "Write", { file_path: writePath, content: "export const INTERNAL_DRAFT_TOKEN = 42;\n" }),
        makeHookApprovalQuestion("q:hook_web_01", "m1:t3", "工人：丙", "WebFetch", { url: targetUrl, prompt: "读取回调超时与重试上限章节" }),
      ],
    });

    const bashRow = board.getRow("m1:t1");
    const bashVisible = visibleTextOf(bashRow);
    expect(bashVisible).toContain("跑命令");
    expect(bashVisible).not.toContain("git worktree");
    expect(bashVisible).not.toContain("--porcelain");
    expect(bashVisible).not.toContain("Allow Bash");
    expect(allTitlesIn(bashRow)).toContain(bashCmd);

    const writeVisible = visibleTextOf(board.getRow("m1:t2"));
    expect(writeVisible).toContain("写文件");
    expect(writeVisible).toContain("AgentRow.tsx");
    expect(writeVisible).not.toContain("/work/alpha");
    expect(writeVisible).not.toContain("apps/board/src/agents/tree/");
    expect(writeVisible).not.toContain("INTERNAL_DRAFT_TOKEN");
    expect(writeVisible).not.toContain("Allow Write");

    const webVisible = visibleTextOf(board.getRow("m1:t3"));
    expect(webVisible).toContain("打开网址");
    expect(webVisible).toContain("docs.example.test/guide/webhooks");
    expect(webVisible).not.toContain("读取回调超时与重试上限章节");
    expect(webVisible).not.toContain("Allow WebFetch");
  });
});

describe("验收标准第 4 条（连同第 6 条埋错）：没填说明的三类待批操作在英文界面的展示", () => {
  it("验收标准第 4、6 条（没填说明的三类 · 英文界面）：出英文类别词并带文件名或网址，不含中文、整条路径、命令原文或终端原话", async () => {
    const bashCmd = "git worktree list --porcelain && pnpm --filter @orca-board/board build";
    const writePath = "/work/alpha/apps/board/src/agents/tree/AgentRow.tsx";
    const targetUrl = "https://docs.example.test/guide/webhooks";
    const board = await mountBoardWithQuestions({
      width: SIDEBAR_DESKTOP_WIDTH, locale: "en",
      agents: [
        { id: "m1:t1", name: "Worker：alpha", status: "waiting", waitingKind: "approval", activity: `Claude needs your permission to use Bash: ${bashCmd}` },
        { id: "m1:t2", name: "Worker：beta", status: "waiting", waitingKind: "approval", activity: `Claude needs your permission to use Write: ${writePath}` },
        { id: "m1:t3", name: "Worker：gamma", status: "waiting", waitingKind: "approval", activity: `Claude needs your permission to use WebFetch: ${targetUrl}` },
      ],
      questions: [
        makeHookApprovalQuestion("q:hook_en_1", "m1:t1", "Worker：alpha", "Bash", { command: bashCmd }),
        makeHookApprovalQuestion("q:hook_en_2", "m1:t2", "Worker：beta", "Write", { file_path: writePath, content: "const x = 1;" }),
        makeHookApprovalQuestion("q:hook_en_3", "m1:t3", "Worker：gamma", "WebFetch", { url: targetUrl }),
      ],
    });

    const bashRow = board.getRow("m1:t1");
    const bashRest = visibleTextOf(bashRow).replace("Worker：alpha", "").replace("2m ago", "").trim();
    expect(bashRest.length).toBeGreaterThan(0);
    expect(bashRest).not.toMatch(/[\p{Script=Han}]/u);
    expect(bashRest).not.toContain("git worktree");
    expect(bashRest).not.toContain("Claude needs your permission");
    expect(allTitlesIn(bashRow)).toContain(bashCmd);

    const writeVisible = visibleTextOf(board.getRow("m1:t2"));
    expect(writeVisible).toContain("AgentRow.tsx");
    expect(writeVisible).not.toContain("/work/alpha");
    expect(writeVisible).not.toMatch(/[\p{Script=Han}]/u);
    expect(writeVisible).not.toContain("Claude needs your permission");

    const webVisible = visibleTextOf(board.getRow("m1:t3"));
    expect(webVisible).toContain("docs.example.test/guide/webhooks");
    expect(webVisible).not.toMatch(/[\p{Script=Han}]/u);
    expect(webVisible).not.toContain("Claude needs your permission");
  });
});

describe("验收标准第 4 条（连同第 6 条埋错）：批准掉后即时更新、无记录兜底与其他状态隔离", () => {
  it("验收标准第 4、6 条（批准掉后马上换掉 + 无待批或仅带 observed 兜底时不照搬终端原话 + 其他 AI 与出错 AI 不受影响）", async () => {
    const rawCmd = "pnpm --filter @orca-board/board build";
    const description = "准备打包看板静态资源并核对产物清单";
    const unhookedRaw = "Claude needs your permission to use Bash: rm -rf ./dist-cache";
    const observedRaw = "Allow Bash(git push --force)?";
    const errorRaw = "Claude usage limit reached. Your limit will reset at 5pm.";
    const workingText = "正在核对分页查询与列表排序";
    const answerRaw = "确认是否保留旧字段兼容开关？";

    const board = await mountBoardWithQuestions({
      width: SIDEBAR_DESKTOP_WIDTH,
      agents: [
        { id: "m1:t1", name: "工人：打包核对", status: "waiting", waitingKind: "approval", activity: `Claude needs your permission to use Bash: ${rawCmd}` },
        { id: "m1:t2", name: "工人：列表无条目", status: "waiting", waitingKind: "approval", activity: unhookedRaw },
        { id: "m1:t3", name: "工人：正常干活", status: "working", activity: workingText },
        { id: "m1:t4", name: "工人：等交办人回答", status: "waiting", waitingKind: "answer", activity: answerRaw },
        { id: "m1:t5", name: "工人：额度出错", status: "error", activity: errorRaw },
        { id: "m1:t6", name: "工人：手动无记录兜底", status: "waiting", waitingKind: "approval", activity: observedRaw },
      ],
      questions: [
        makeHookApprovalQuestion("q:hook_live_01", "m1:t1", "工人：打包核对", "Bash", { command: rawCmd, description }),
        makeUnrecognizedObservedApproval("m1:t6", "工人：手动无记录兜底", observedRaw),
      ],
    });

    expect(visibleTextOf(board.getRow("m1:t1"))).toContain(description);

    const unhookedVisible = visibleTextOf(board.getRow("m1:t2"));
    expect(unhookedVisible).not.toContain("Claude needs your permission");
    expect(unhookedVisible).not.toContain("rm -rf ./dist-cache");

    const observedVisible = visibleTextOf(board.getRow("m1:t6"));
    expect(observedVisible).not.toContain("Allow Bash");
    expect(observedVisible).not.toContain("git push --force");

    expect(visibleTextOf(board.getRow("m1:t3"))).toContain(workingText);
    expect(visibleTextOf(board.getRow("m1:t4"))).toContain(answerRaw);
    expect(visibleTextOf(board.getRow("m1:t5"))).toContain(errorRaw);

    const callsBefore = board.state.listCalls;
    board.state.questions = [];
    board.pushQuestionsChanged("q:hook_live_01");
    await waitFor(() => { expect(board.state.listCalls).toBeGreaterThan(callsBefore); });
    await waitFor(() => {
      const afterApprove = visibleTextOf(board.getRow("m1:t1"));
      expect(afterApprove).not.toContain(description);
      expect(afterApprove).not.toContain("Claude needs your permission");
      expect(afterApprove).not.toContain(rawCmd);
    });
  });
});
