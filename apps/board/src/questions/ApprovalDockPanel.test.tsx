// @vitest-environment happy-dom
import {
  ListQuestionsOutputSchema,
  PendingQuestionSchema,
  Segment5BoardEventSchema,
  parseJson,
  type ConversationEvent,
  type PendingQuestion,
  type Segment5BoardEvent,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { BoardApp } from "../BoardApp.tsx";
import type { ConversationStreamAdapter } from "../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore } from "../pairing/shell/auth.ts";
import { createBoardApiClient } from "../shared/api/api-client.ts";
import type { TerminalScreenStreamAdapter } from "../terminals/screen/terminal-screen-stream.ts";
import {
  QueueStream,
  createMemoryStorage,
  encodeUtf8Base64,
} from "../testing/conversation/board-conversation-test-fixture.ts";
import {
  ReconnectableBoardStream,
  createFakeSeg5Fetch,
  type FakeSeg5ServerState,
} from "../testing/conversation/board-questions-test-fixture.ts";
import { ApprovalDockPanel } from "./ApprovalDockPanel.tsx";

interface U8HarnessState extends FakeSeg5ServerState {
  readonly sentMessages: Array<{ readonly agentId: string; readonly text: string }>;
  failQuestionsList: boolean;
}

function makeSnapshot(t1Status: "waiting" | "working" = "waiting", seq = 1): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "snapshot",
    seq,
    serverTime: "2026-12-10T10:10:00.000Z",
    reason: seq === 1 ? "initial" : "resync",
    projects: [
      {
        kind: "remote_repo",
        id: "repo:1111111111111111",
        machineCode: null,
        name: "orca-board",
        agents: [
          {
            id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: null,
            projectId: "repo:1111111111111111", name: "样式工人", parentTerminalId: null,
            roleLabel: "工人", groupLabel: null, provider: "claude_code", status: t1Status,
            waitingKind: t1Status === "waiting" ? "approval" : null,
            statusSince: "2026-12-10T10:00:00.000Z", activity: "Run pnpm test", turnSeq: 1,
          },
          {
            id: "m1:t2", terminalId: "m1:t2", machineCode: "m1", machineLabel: null,
            projectId: "repo:1111111111111111", name: "手动助手", parentTerminalId: null,
            roleLabel: null, groupLabel: null, provider: "agy", status: "waiting",
            waitingKind: "approval", statusSince: "2026-12-10T10:01:00.000Z", activity: "Manual step", turnSeq: 1,
          },
        ],
      },
    ],
  });
}

function makeApprovalQuestions(): PendingQuestion[] {
  return ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-10T10:10:00.000Z",
    totalCount: 2,
    questions: [
      {
        id: "q:hook_t1_01", questionNumber: 1, source: "hook", answerableOnBoard: true,
        kind: "approval", agentId: "m1:t1", agentName: "样式工人", provider: "claude_code",
        machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111",
        projectName: "orca-board", isWorkerRole: false, askedAt: "2026-12-10T10:00:00.000Z",
        approval: { toolName: "Bash", summary: "准备运行测试套件。", command: "pnpm test", inputPreview: null, suggestions: [] },
      },
      {
        id: "q:obs_t2_01", questionNumber: 2, source: "observed", answerableOnBoard: false,
        kind: "approval", agentId: "m1:t2", agentName: "手动助手", provider: "agy",
        machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111",
        projectName: "orca-board", isWorkerRole: false, askedAt: "2026-12-10T10:01:00.000Z",
        approval: {
          toolName: "Bash", summary: null, command: "pnpm run release:dry-run", inputPreview: null,
          suggestions: [{
            index: 0, label: "以后都允许发布演练", destination: "session",
            payload: { type: "addRules", rules: [{ toolName: "Bash", ruleContent: "pnpm run release:dry-run" }], behavior: "allow", destination: "session" },
          }],
        },
      },
    ],
    groups: [],
  }).questions.slice();
}

function createU8Fetch(state: U8HarnessState): typeof globalThis.fetch {
  const seg5Fetch = createFakeSeg5Fetch(state);
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    if (req.method === "GET" && path === "/api/questions" && state.failQuestionsList) {
      return new Response(
        JSON.stringify({ defined: false, status: 500, code: "INTERNAL_SERVER_ERROR", message: "boom" }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    }
    const msgMatch = /^\/api\/agents\/([^/]+)\/messages$/u.exec(path);
    if (req.method === "POST" && msgMatch !== null) {
      const agentId = msgMatch[1] ?? "";
      const body = parseJson(await req.text(), z.looseObject({ text: z.string() }));
      state.sentMessages.push({ agentId, text: body.text });
      return new Response(
        JSON.stringify({ messageId: "msg:001122334455", agentId, deliveryState: "delivered", sentAt: "2026-12-10T10:11:00.000Z", imageCount: 0 }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return seg5Fetch(req);
  };
}

function renderU8Board(state: U8HarnessState) {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-board-device");
  const reconnectStream = new ReconnectableBoardStream();
  const convStream = new QueueStream<ConversationEvent>();
  const screenStream = new QueueStream<TerminalScreenStreamEvent>();
  const base = { baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: createU8Fetch(state) };
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  const screenAdapter: TerminalScreenStreamAdapter = {
    watchScreen: (...args) => Promise.resolve(screenStream.toIterable(args[1].signal)),
  };
  render(
    <BoardApp
      apiBundle={createBoardApiClient(base)}
      eventStreamAdapter={reconnectStream.createAdapter()}
      conversationStreamAdapter={convAdapter}
      terminalScreenStreamAdapter={screenAdapter}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      now={() => Date.parse("2026-12-10T10:10:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  reconnectStream.streams[0]?.push(makeSnapshot());
  return { reconnectStream, screenStream };
}

async function openProjectAndAgent(user: ReturnType<typeof userEvent.setup>, agentId: string): Promise<void> {
  const sidebar = await screen.findByTestId("sidebar-project-list");
  const toggle = (await within(sidebar).findByTestId("project-row-repo:1111111111111111")).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await user.click(within(sidebar).getByTestId(`agent-open-${agentId}`));
}

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

it("unlocks composer immediately after deny even while agent status is still waiting/approval and resets placeholder on send", async () => {
  const user = userEvent.setup();
  const state: U8HarnessState = {
    questions: makeApprovalQuestions(), listCalls: 0, answerCalls: [], sentMessages: [], failQuestionsList: false,
  };
  const { reconnectStream } = renderU8Board(state);

  await openProjectAndAgent(user, "m1:t1");
  await screen.findByTestId("approval-dock-q:hook_t1_01");
  expect(screen.queryByTestId("composer-textarea")).toBeNull();
  expect(screen.queryByTestId("composer-lock-banner")).toBeNull();

  await user.click(screen.getByTestId("question-deny-q:hook_t1_01"));
  const textarea = await screen.findByTestId("composer-textarea");
  expect(textarea.hasAttribute("disabled")).toBe(false);
  expect(screen.queryByTestId("composer-lock-banner")).toBeNull();
  expect(textarea.getAttribute("placeholder")).toBe("告诉它该怎么做…");
  expect(screen.getByTestId("approval-decision-q:hook_t1_01").textContent).toContain("已拒绝：");
  expect(screen.getByTestId("approval-decision-q:hook_t1_01").textContent).toContain("pnpm test");

  await user.type(textarea, "改跑单测文件");
  await user.click(screen.getByTestId("composer-send-button"));
  await waitFor(() => {
    expect(state.sentMessages).toEqual([{ agentId: "m1:t1", text: "改跑单测文件" }]);
  });
  expect(screen.getByTestId("composer-lock-banner")).toBeTruthy();
  expect(screen.queryByTestId("composer-textarea")).toBeNull();

  reconnectStream.streams[0]?.push(makeSnapshot("working", 2));
  expect((await screen.findByTestId("composer-textarea")).getAttribute("placeholder")).toMatch(/^给 样式工人 发话/u);
});

it("resets post-deny placeholder when switching to another AI and opens terminal screen from manual AI approval dock", async () => {
  const user = userEvent.setup();
  const state: U8HarnessState = {
    questions: makeApprovalQuestions(), listCalls: 0, answerCalls: [], sentMessages: [], failQuestionsList: false,
  };
  const { reconnectStream, screenStream } = renderU8Board(state);

  await openProjectAndAgent(user, "m1:t1");
  await user.click(await screen.findByTestId("question-deny-q:hook_t1_01"));
  expect((await screen.findByTestId("composer-textarea")).getAttribute("placeholder")).toBe("告诉它该怎么做…");

  await openProjectAndAgent(user, "m1:t2");
  const manualDock = await screen.findByTestId("approval-dock-q:obs_t2_01");
  expect(within(manualDock).getByText("这个 AI 不是用 orca run 起的，请回终端答")).toBeTruthy();
  expect(within(manualDock).getByText("pnpm run release:dry-run")).toBeTruthy();
  expect(within(manualDock).getByText(/以后都允许发布演练/u)).toBeTruthy();
  expect(within(manualDock).queryByTestId("question-allow-once-q:obs_t2_01")).toBeNull();
  expect(within(manualDock).queryByTestId("question-deny-q:obs_t2_01")).toBeNull();

  await user.click(within(manualDock).getByTestId("approval-view-terminal-button"));
  screenStream.push({ kind: "init", cols: 80, rows: 24 });
  screenStream.push({ kind: "output", data: encodeUtf8Base64("MANUAL_LIVE_OUTPUT\r\n") });
  await waitFor(() => {
    expect(screen.getByTestId("terminal-live-screen").textContent).toContain("MANUAL_LIVE_OUTPUT");
  });

  await openProjectAndAgent(user, "m1:t1");
  expect(await screen.findByTestId("composer-lock-banner")).toBeTruthy();
  expect(screen.queryByTestId("composer-textarea")).toBeNull();
  reconnectStream.streams[0]?.push(makeSnapshot("working", 2));
  const backTextarea = await screen.findByTestId("composer-textarea");
  expect(backTextarea.getAttribute("placeholder")).not.toBe("告诉它该怎么做…");
  expect(screen.getByTestId("approval-decision-q:hook_t1_01").textContent).toContain("已拒绝：");
});

it("lets owner dismiss questions-error-banner via 知道了 button", async () => {
  const user = userEvent.setup();
  const state: U8HarnessState = {
    questions: [], listCalls: 0, answerCalls: [], sentMessages: [], failQuestionsList: true,
  };
  renderU8Board(state);

  await openProjectAndAgent(user, "m1:t1");
  await screen.findByTestId("questions-error-banner");
  await user.click(screen.getByTestId("questions-error-dismiss"));
  expect(screen.queryByTestId("questions-error-banner")).toBeNull();
});

it("#764: renders clickable allow/deny buttons + terminal fallback button for answerable observed approval and displays mismatch reason on failure", async () => {
  const user = userEvent.setup();
  const questions = makeApprovalQuestions().map((q) =>
    q.id === "q:obs_t2_01" ? { ...q, answerableOnBoard: true } : q,
  );
  const state: U8HarnessState = {
    questions,
    listCalls: 0,
    answerCalls: [],
    sentMessages: [],
    failQuestionsList: false,
    nextAnswerError: {
      status: 409,
      code: "OBSERVED_SCREEN_MISMATCH",
      data: {
        params: { questionId: "q:obs_t2_01", reason: "command_mismatch" },
        retryable: false,
        aiHint: "answer_in_terminal",
      },
    },
  };
  renderU8Board(state);

  await openProjectAndAgent(user, "m1:t2");
  const manualDock = await screen.findByTestId("approval-dock-q:obs_t2_01");
  expect(within(manualDock).queryByText("这个 AI 不是用 orca run 起的，请回终端答")).toBeNull();
  const allowBtn = within(manualDock).getByTestId("question-allow-once-q:obs_t2_01");
  expect(within(manualDock).getByTestId("question-deny-q:obs_t2_01")).toBeTruthy();
  expect(within(manualDock).getByTestId("approval-view-terminal-button")).toBeTruthy();

  await user.click(allowBtn);
  const alertBanner = await screen.findByRole("alert");
  expect(alertBanner.textContent).toContain("终端画面上的待批准命令与当前卡片不一致");
  expect(screen.getByTestId("approval-dock-q:obs_t2_01")).toBeTruthy();
  expect(within(manualDock).getByTestId("approval-view-terminal-button")).toBeTruthy();
});

const ZH_MANUAL_NOTICE = "这个 AI 不是用 orca run 起的，请回终端答";
const EN_MANUAL_NOTICE = "This AI was not started with orca run. Answer in its terminal.";
const READONLY_REASON_CASES = [
  { code: "status", zh: "认不出终端上的批准框，请回终端批", manual: false },
  { code: "mismatch", zh: "认不出终端上的批准框，请回终端批", manual: false },
  { code: "subagent", zh: "认不出终端上的批准框，请回终端批", manual: false },
  { code: "unreadable", zh: "内容太长，看板读不全，请回终端批", manual: false },
  { code: "too-long", zh: "内容太长，看板读不全，请回终端批", manual: false },
  { code: "pending", zh: "另有改动或命令在等，请回终端批", manual: false },
  { code: "home-path", zh: "框里有主目录路径，请回终端批", manual: false },
  { code: "screen-unavailable", zh: ZH_MANUAL_NOTICE, manual: true },
  { code: "unreachable", zh: ZH_MANUAL_NOTICE, manual: true },
  { code: "record-unavailable", zh: ZH_MANUAL_NOTICE, manual: true },
] as const;

function renderReadonlyApprovalCard(
  locale: Locale,
  spec: { readonly summary: string | null; readonly toolName?: string; readonly source?: "hook" | "observed"; readonly answerable?: boolean },
) {
  cleanup();
  const source = spec.source ?? "observed";
  const question = PendingQuestionSchema.parse({
    id: "q:obs_readonly_01", questionNumber: 3, source, answerableOnBoard: spec.answerable ?? false,
    kind: "approval", agentId: "m1:t2", agentName: "手动助手", provider: "claude_code",
    machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111", projectName: "orca-board",
    isWorkerRole: false, askedAt: "2026-12-10T10:01:00.000Z",
    approval: { toolName: spec.toolName ?? "Bash", summary: spec.summary, command: null, inputPreview: null, suggestions: [] },
  });
  if (question.approval === undefined) throw new Error("missing approval detail");
  render(
    <ApprovalDockPanel
      locale={locale} question={question} detail={question.approval} isSubmitting={false} quotes={[]}
      onRemoveQuote={() => undefined} onSubmitAnswer={() => undefined} onOpenTerminal={() => undefined}
    />,
  );
  const panel = screen.getByTestId("approval-dock-q:obs_readonly_01");
  const paragraphs = Array.from(panel.querySelectorAll("p"), (el) => el.textContent.trim()).filter((s) => s.length > 0);
  return { panel, text: panel.textContent, paragraphs };
}

it("只读批准卡的 10 个原因代号在中英文下都不外露，显示对应原因话，permission 不露工具词且不重复，正常 summary 照旧", () => {
  const enSentences = new Map<string, string>();
  for (const { code, zh, manual } of READONLY_REASON_CASES) {
    const zhCard = renderReadonlyApprovalCard("zh-CN", { summary: code, toolName: "Bash" });
    expect(zhCard.text, `zh:${code}`).not.toContain(code);
    expect(zhCard.paragraphs, `zh:${code}`).toEqual(["等你批准执行 Bash", zh]);
    expect(zhCard.text.includes(ZH_MANUAL_NOTICE), `zh:${code}`).toBe(manual);
    expect(within(zhCard.panel).getByTestId("approval-view-terminal-button").textContent).toContain("查看终端画面");

    const enCard = renderReadonlyApprovalCard("en", { summary: code, toolName: "Bash" });
    expect(enCard.text, `en:${code}`).not.toContain(code);
    expect(enCard.paragraphs).toHaveLength(2);
    expect(enCard.paragraphs[0], `en:${code}`).toBe("Waiting for your approval to run Bash");
    const enReason = enCard.paragraphs[1] ?? "";
    expect(enReason.length).toBeGreaterThan(10);
    expect(enReason).not.toMatch(/[\u4e00-\u9fff]/u);
    expect(enReason === EN_MANUAL_NOTICE, `en:${code}`).toBe(manual);
    expect(within(enCard.panel).getByTestId("approval-view-terminal-button").textContent).toContain("View terminal screen");
    enSentences.set(code, enReason);
  }
  expect(enSentences.get("mismatch")).toBe(enSentences.get("status"));
  expect(enSentences.get("subagent")).toBe(enSentences.get("status"));
  expect(enSentences.get("too-long")).toBe(enSentences.get("unreadable"));
  expect(new Set([enSentences.get("status"), enSentences.get("unreadable"), enSentences.get("pending"), enSentences.get("home-path"), enSentences.get("unreachable")]).size).toBe(5);

  const permZh = renderReadonlyApprovalCard("zh-CN", { summary: "status", toolName: "permission" });
  expect(permZh.text).not.toContain("status");
  expect(permZh.text.toLowerCase()).not.toContain("permission");
  expect(permZh.paragraphs).toEqual(["认不出终端上的批准框，请回终端批"]);
  expect(permZh.text.split("认不出终端上的批准框，请回终端批")).toHaveLength(2);

  const permEn = renderReadonlyApprovalCard("en", { summary: "status", toolName: "permission" });
  const expectedEnStatus = enSentences.get("status") ?? "";
  expect(permEn.text).not.toContain("status");
  expect(permEn.text.toLowerCase()).not.toContain("permission");
  expect(permEn.paragraphs).toEqual([expectedEnStatus]);
  expect(permEn.text.split(expectedEnStatus)).toHaveLength(2);

  expect(renderReadonlyApprovalCard("zh-CN", { summary: "读取发布清单并核对构建产物" }).paragraphs).toEqual(["读取发布清单并核对构建产物", ZH_MANUAL_NOTICE]);
  expect(renderReadonlyApprovalCard("en", { summary: "Inspect release manifest" }).paragraphs).toEqual(["Inspect release manifest", EN_MANUAL_NOTICE]);
  expect(renderReadonlyApprovalCard("zh-CN", { summary: "pending", source: "hook", answerable: true }).paragraphs[0]).toBe("pending");
});
