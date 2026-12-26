// @vitest-environment happy-dom
import {
  AgentIdSchema,
  AgentSummarySchema,
  ConversationSessionIdSchema,
  GetConversationOutputSchema,
  ListQuestionsOutputSchema,
  PendingQuestionSchema,
  type AgentSummary,
  type PendingQuestion,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { formatObservedScreenMismatchError } from "../../agents/state/labels.ts";
import { ApprovalDockPanel } from "../../questions/ApprovalDockPanel.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { ConversationMessageList } from "../messages/ConversationMessageList.tsx";
import { ConversationStatusBanners } from "../session/ConversationStatusBanners.tsx";
import { createConversationStore } from "../session/conversation-store.ts";
import { ComposerLockBanner, getComposerLockInfo } from "./ComposerLockBanner.tsx";
import { MessageComposer } from "./MessageComposer.tsx";

const LONG_AGENT_NAME = "修复设备页在手机上按钮错位的问题";
const LONG_MACHINE_NAME = "工作站开发机-长电脑名-01";
const NOOP = (): void => undefined;

afterEach(cleanup);

function makeAgent(overrides: Partial<AgentSummary> = {}): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1",
    terminalId: "m1:t1",
    machineCode: "m1",
    machineLabel: LONG_MACHINE_NAME,
    projectId: "repo:1111111111111111",
    name: LONG_AGENT_NAME,
    parentTerminalId: null,
    roleLabel: null,
    groupLabel: null,
    provider: "claude_code",
    status: "idle",
    waitingKind: null,
    statusSince: "2026-12-25T10:00:00.000Z",
    activity: null,
    turnSeq: 1,
    machineReachable: true,
    ...overrides,
  });
}

function makeLoginQuestion(overrides: {
  readonly scope: "agent" | "machine";
  readonly machineLabel?: string | null;
  readonly reason?: string | null;
}): PendingQuestion {
  const parsed = ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-25T10:10:00.000Z",
    totalCount: 1,
    groups: [],
    questions: [
      {
        id: "q:login_mobile_copy_1",
        questionNumber: 1,
        source: "observed",
        answerableOnBoard: false,
        kind: "login",
        agentId: overrides.scope === "agent" ? "m1:t1" : null,
        agentName: overrides.scope === "agent" ? LONG_AGENT_NAME : null,
        provider: overrides.scope === "agent" ? "claude_code" : null,
        machineCode: "m1",
        machineLabel: overrides.machineLabel === undefined ? LONG_MACHINE_NAME : overrides.machineLabel,
        projectId: "repo:1111111111111111",
        projectName: "orca-board",
        isWorkerRole: false,
        askedAt: "2026-12-25T10:00:00.000Z",
        login: { scope: overrides.scope, reason: overrides.reason === undefined ? "Auth expired" : overrides.reason },
      },
    ],
  });
  const first = parsed.questions[0];
  if (first === undefined) throw new Error("missing login question");
  return first;
}

function renderComposer(params: {
  readonly locale: Locale;
  readonly agent: AgentSummary | null;
  readonly viewingPreviousSession?: boolean;
  readonly postDenyPrompt?: boolean;
  readonly loginQuestion?: PendingQuestion | null;
}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: () =>
      Promise.resolve(
        new Response(JSON.stringify({ supported: true, fetchedAt: "2026-12-25T10:00:00.000Z", commands: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MessageComposer
        locale={params.locale}
        apiBundle={apiBundle}
        agent={params.agent}
        viewingPreviousSession={params.viewingPreviousSession === true}
        postDenyPrompt={params.postDenyPrompt === true}
        loginQuestion={params.loginQuestion ?? null}
        quotes={[]}
        onRemoveQuote={NOOP}
        onQuotesSent={NOOP}
        onBackToCurrentSession={NOOP}
        onOpenTerminalFallback={NOOP}
        onMessageSent={NOOP}
        onUnauthorized={NOOP}
        onVersionMismatch={NOOP}
      />
    </QueryClientProvider>,
  );
}

describe("#1612 第 2 处：发话框占位提示与拒绝后提示（中英文 + 完整读屏标签）", () => {
  it("支持斜杠命令时占位提示去掉 AI 名字，读屏 aria-label 仍念完整 AI 名字", () => {
    renderComposer({ locale: "zh-CN", agent: makeAgent({ provider: "claude_code" }) });
    const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
    expect(textarea.placeholder).toBe("发话，输入 / 选技能…");
    expect(textarea.placeholder).not.toContain(LONG_AGENT_NAME);
    expect(textarea.getAttribute("aria-label")).toContain(LONG_AGENT_NAME);

    cleanup();
    renderComposer({ locale: "en", agent: makeAgent({ provider: "claude_code" }) });
    const enTextarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
    expect(enTextarea.placeholder).not.toContain(LONG_AGENT_NAME);
    expect(enTextarea.placeholder).toContain("/");
    expect(enTextarea.getAttribute("aria-label")).toContain(LONG_AGENT_NAME);
  });

  it("不支持斜杠命令时占位提示只写「发话…」，不包含 AI 名字", () => {
    renderComposer({ locale: "zh-CN", agent: makeAgent({ provider: "codex" }) });
    const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
    expect(textarea.placeholder).toBe("发话…");
    expect(textarea.placeholder).not.toContain(LONG_AGENT_NAME);
    expect(textarea.getAttribute("aria-label")).toContain(LONG_AGENT_NAME);

    cleanup();
    renderComposer({ locale: "en", agent: makeAgent({ provider: "codex" }) });
    const enTextarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
    expect(enTextarea.placeholder).not.toContain(LONG_AGENT_NAME);
    expect(enTextarea.getAttribute("aria-label")).toContain(LONG_AGENT_NAME);
  });

  it("拒绝后占位提示改为「告诉这个 AI 该怎么做…」，中英文都不再用「它」/「it」", () => {
    expect(t("zh-CN", "conversation.composer_after_deny_placeholder")).toBe("告诉这个 AI 该怎么做…");
    expect(t("zh-CN", "conversation.composer_after_deny_placeholder")).not.toContain("它");
    expect(t("en", "conversation.composer_after_deny_placeholder")).not.toMatch(/\bit\b/iu);
    expect(t("en", "conversation.composer_after_deny_placeholder")).toMatch(/this AI|this agent/iu);

    renderComposer({ locale: "zh-CN", agent: makeAgent({ status: "waiting", waitingKind: "approval" }), postDenyPrompt: true });
    expect(screen.getByTestId<HTMLTextAreaElement>("composer-textarea").placeholder).toBe("告诉这个 AI 该怎么做…");
  });
});

describe("#1612 第 3 处：退出、额度用完、旧对话与空对话去重", () => {
  it("退出的 AI 底部只写「这个 AI 已退出」，不再出现「已出错或退出，不能再发话。」", () => {
    const zhLock = getComposerLockInfo("zh-CN", makeAgent({ status: "error" }), false);
    expect(zhLock?.reason).toBe("这个 AI 已退出");
    expect(zhLock?.reason).not.toContain("已出错或退出");

    const enLock = getComposerLockInfo("en", makeAgent({ status: "error" }), false);
    expect(enLock?.reason).toBe(t("en", "conversation.agent_exited_notice"));
    expect(enLock?.reason).not.toMatch(/errored or exited/iu);
  });

  it("额度用完时底部写「额度已满」", () => {
    const quotaAgent = makeAgent({ status: "error", anomaly: { kind: "quota_exhausted", since: "2026-12-25T10:00:00.000Z" } });
    const zhLock = getComposerLockInfo("zh-CN", quotaAgent, false);
    expect(zhLock?.reason).toBe(t("zh-CN", "board.anomaly_quota_exhausted"));
    expect(zhLock?.reason).toBe("额度已满");

    const enLock = getComposerLockInfo("en", quotaAgent, false);
    expect(enLock?.reason).toBe(t("en", "board.anomaly_quota_exhausted"));
  });

  it("顶部状态横幅去掉「这个 AI 已退出」黄条和「历史记录」灰条", () => {
    const prevSession = {
      sessionId: ConversationSessionIdSchema.parse("sess-prev-1"),
      order: 1,
      startedAt: "2026-03-04T09:15:00.000Z",
      lastActivityAt: "2026-03-04T09:30:00.000Z",
      title: "旧对话",
      isCurrent: false,
    };
    render(
      <ConversationStatusBanners
        locale="zh-CN"
        agentExited
        viewingPrevious
        viewedSession={prevSession}
        refreshingCached={false}
        mode="conversation"
        outdatedReason={null}
        errorCode={null}
        errorDetail={null}
      />,
    );
    expect(screen.queryByTestId("agent-exited-notice")).toBeNull();
    expect(screen.queryByTestId("previous-session-banner")).toBeNull();
  });

  it("看旧对话时底部去掉说明文字，只留按钮「回到当前对话」", () => {
    const lockInfo = getComposerLockInfo("zh-CN", makeAgent(), true);
    if (lockInfo === null) throw new Error("expected previous_session lock info");
    render(
      <ComposerLockBanner
        locale="zh-CN"
        lockInfo={lockInfo}
        onBackToCurrentSession={NOOP}
        onOpenTerminalFallback={NOOP}
      />,
    );
    const banner = screen.getByTestId("composer-lock-banner");
    expect(banner.textContent).not.toContain("正在查看之前的对话");
    expect(banner.textContent).not.toContain("只读");
    expect(within(banner).getByTestId("back-to-current-session-button").textContent).toBe("回到当前对话");
  });

  it("空对话写「暂无对话内容」并删除「这个 AI 刚启动还没说过话…」正文", () => {
    const store = createConversationStore();
    store.applyInitialPage(
      GetConversationOutputSchema.parse({
        agentId: "m1:t1",
        serverTime: "2026-12-25T10:10:00.000Z",
        conversationSeq: 1,
        hasPreviousSessions: false,
        mode: "empty",
        emptyReason: "no_messages",
        sessionId: null,
        isCurrentSession: true,
        blocks: [],
        olderCursor: null,
        hasMoreOlder: false,
      }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const apiBundle = createBoardApiClient({
      baseUrl: "http://127.0.0.1:47130",
      getToken: () => "tok-owner",
      fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ConversationMessageList
          locale="zh-CN"
          apiBundle={apiBundle}
          agentId={AgentIdSchema.parse("m1:t1")}
          agent={makeAgent()}
          snapshot={store.getSnapshot()}
          forceScrollBottomNonce={0}
          onLoadOlder={NOOP}
          onOpenSession={NOOP}
          onOpenTerminalFallback={NOOP}
          onUnauthorized={NOOP}
          onVersionMismatch={NOOP}
        />
      </QueryClientProvider>,
    );
    const emptyText = screen.getByTestId("conversation-empty").textContent;
    expect(emptyText).toContain("暂无对话内容");
    expect(emptyText).not.toContain("还没有对话内容");
    expect(emptyText).not.toContain("刚启动还没说过话");
  });
});

describe("#1612 第 4 处：锁住时的说明（定稿短句 + 删掉旧长句与代输密码声明）", () => {
  it("等登录提示缩短为「请在 {电脑名} 的终端登录」及未知电脑名兜底，并移除代输密码声明", () => {
    const known = getComposerLockInfo(
      "zh-CN",
      makeAgent({ status: "waiting", waitingKind: "login", machineLabel: LONG_MACHINE_NAME }),
      false,
      false,
      makeLoginQuestion({ scope: "agent", machineLabel: LONG_MACHINE_NAME }),
    );
    expect(known?.reason).toBe(`请在 ${LONG_MACHINE_NAME} 的终端登录`);
    expect(known?.reason).not.toContain("看板不会代输密码");

    const unknown = getComposerLockInfo(
      "zh-CN",
      makeAgent({ status: "waiting", waitingKind: "login", machineLabel: null }),
      false,
      false,
      makeLoginQuestion({ scope: "agent", machineLabel: null }),
    );
    expect(unknown?.reason).toBe("请在对应电脑的终端登录");
    expect(unknown?.reason).not.toContain("看板不会代输密码");

    expect(t("zh-CN", "questions.login_machine_notice", { machine: LONG_MACHINE_NAME })).not.toContain("看板不会代输密码");
    expect(t("zh-CN", "questions.login_machine_notice_unknown_machine")).not.toContain("看板不会代输密码");
    expect(t("en", "questions.login_agent_notice", { machine: LONG_MACHINE_NAME })).not.toMatch(/never enters passwords/iu);
    expect(t("en", "questions.login_machine_notice", { machine: LONG_MACHINE_NAME })).not.toMatch(/never enters passwords/iu);
  });

  it("等批准、等回答、状态未知、对应电脑连不上均使用定稿短句", () => {
    const waitingApproval = getComposerLockInfo("zh-CN", makeAgent({ status: "waiting", waitingKind: "approval" }), false);
    expect(waitingApproval?.reason).toBe(t("zh-CN", "board.status_waiting_approval"));
    expect(waitingApproval?.reason).toBe("等你 · 要批准");

    const waitingAnswer = getComposerLockInfo("zh-CN", makeAgent({ status: "waiting", waitingKind: "answer" }), false);
    expect(waitingAnswer?.reason).toBe(t("zh-CN", "board.status_waiting_answer"));
    expect(waitingAnswer?.reason).toBe("等你 · 要回答");

    const unreported = getComposerLockInfo("zh-CN", makeAgent({ status: "unreported" }), false);
    expect(unreported?.reason).toBe("状态未知，请在终端发话");
    expect(unreported?.reason).not.toContain("无法判断是否在等你");

    const unreachable = getComposerLockInfo("zh-CN", makeAgent({ id: "m4:t1", terminalId: "m4:t1", machineCode: "m4", machineReachable: false }), false);
    expect(unreachable?.reason).toBe(t("zh-CN", "board.machine_unreachable"));
    expect(unreachable?.reason).toBe("对应电脑连不上");
  });

  it("英文锁住说明同步变短且不保留旧长句", () => {
    const waitingApproval = getComposerLockInfo("en", makeAgent({ status: "waiting", waitingKind: "approval" }), false);
    expect(waitingApproval?.reason).toBe(t("en", "board.status_waiting_approval"));

    const waitingAnswer = getComposerLockInfo("en", makeAgent({ status: "waiting", waitingKind: "answer" }), false);
    expect(waitingAnswer?.reason).toBe(t("en", "board.status_waiting_answer"));

    const unreachable = getComposerLockInfo("en", makeAgent({ id: "m4:t1", terminalId: "m4:t1", machineCode: "m4", machineReachable: false }), false);
    expect(unreachable?.reason).toBe(t("en", "board.machine_unreachable"));

    const unreported = getComposerLockInfo("en", makeAgent({ status: "unreported" }), false);
    expect(unreported?.reason).not.toMatch(/avoid accidental confirmation/iu);
  });
});

describe("#1612 第 5 处与加的一处：批准卡回终端提示及画面不一致提示", () => {
  it("不能在看板批的批准卡显示「请在终端批准或拒绝」，不再写 orca run", () => {
    const question = PendingQuestionSchema.parse({
      id: "q:obs_mobile_copy_1",
      questionNumber: 1,
      source: "observed",
      answerableOnBoard: false,
      kind: "approval",
      agentId: "m1:t1",
      agentName: LONG_AGENT_NAME,
      provider: "claude_code",
      machineCode: "m1",
      machineLabel: LONG_MACHINE_NAME,
      projectId: "repo:1111111111111111",
      projectName: "orca-board",
      isWorkerRole: false,
      askedAt: "2026-12-25T10:00:00.000Z",
      approval: { toolName: "Bash", summary: "检查构建产物", command: "pnpm build", inputPreview: null, suggestions: [] },
    });
    if (question.approval === undefined) throw new Error("missing approval detail");
    render(
      <ApprovalDockPanel
        locale="zh-CN"
        question={question}
        detail={question.approval}
        isSubmitting={false}
        quotes={[]}
        onRemoveQuote={NOOP}
        onSubmitAnswer={NOOP}
        onOpenTerminal={NOOP}
      />,
    );
    const notice = screen.getByTestId("question-observed-notice-q:obs_mobile_copy_1").textContent;
    expect(notice).toBe("请在终端批准或拒绝");
    expect(notice).not.toContain("orca run");
    expect(t("en", "questions.approval_manual_notice")).not.toMatch(/orca run/iu);
  });

  it("questions.mismatch_command 说清未发出且请在终端批准或拒绝，不写死「待批准命令」", () => {
    const zh = t("zh-CN", "questions.mismatch_command");
    expect(zh).toBe("未发送，请在终端批准或拒绝");
    expect(zh).not.toContain("待批准命令");

    const en = t("en", "questions.mismatch_command");
    expect(en).toMatch(/not sent/iu);
    expect(en).toMatch(/approve or deny in terminal/iu);
    expect(en).not.toMatch(/command on the terminal screen/iu);

    expect(
      formatObservedScreenMismatchError("zh-CN", "command_mismatch"),
    ).toBe("未发送，请在终端批准或拒绝");
  });
});

describe("#1612 第 20 处：叫停确认框只问「确认叫停？」", () => {
  it("打开叫停确认框只显示「确认叫停？」且删除第二句说明", async () => {
    const user = userEvent.setup();
    renderComposer({ locale: "zh-CN", agent: makeAgent({ status: "working" }) });
    await user.click(screen.getByTestId("stop-agent-button"));
    const dialog = await screen.findByRole("alertdialog");
    const title = within(dialog).getByText("确认叫停？");
    expect(title).toBeTruthy();
    expect(screen.queryByRole("alertdialog", { name: new RegExp(LONG_AGENT_NAME, "u") }), "读屏念得出要叫停的是哪个 AI").not.toBeNull();
    expect(dialog.textContent).not.toContain(LONG_AGENT_NAME);
    expect(dialog.textContent).not.toContain("这会发送停止按键");
    expect(dialog.textContent).not.toContain("不会杀掉进程");
  });

  it("英文叫停确认框只问「Confirm stop?」且删除第二句说明", async () => {
    const user = userEvent.setup();
    renderComposer({ locale: "en", agent: makeAgent({ status: "working" }) });
    await user.click(screen.getByTestId("stop-agent-button"));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).not.toContain(LONG_AGENT_NAME);
    expect(dialog.textContent).not.toMatch(/without killing the process/iu);
    expect(dialog.textContent).toContain("Confirm stop?");
  });
});
