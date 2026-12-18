// @vitest-environment happy-dom
import {
  AgentSummarySchema,
  ListQuestionsOutputSchema,
  Segment5BoardEventSchema,
  type AgentSummary,
  type ConversationEvent,
  type PendingQuestion,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createMemoryStorage } from "../../testing/conversation/board-conversation-test-fixture.ts";
import { ReconnectableBoardStream, createFakeSeg5Fetch, type FakeSeg5ServerState } from "../../testing/conversation/board-questions-test-fixture.ts";
import type { ConversationStreamAdapter } from "../session/conversation-stream.ts";
import { ComposerLockBanner, getComposerLockInfo } from "./ComposerLockBanner.tsx";
import { MessageComposer } from "./MessageComposer.tsx";
import { createOwnerSendClient } from "./owner-send-client.ts";

afterEach(() => {
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
});

function buildAgent(overrides: Partial<AgentSummary> = {}): AgentSummary {
  return AgentSummarySchema.parse({
    id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: "dev-mac",
    projectId: "repo:1111111111111111", name: "claude-a", parentTerminalId: null,
    roleLabel: null, groupLabel: null, provider: "claude_code", status: "idle",
    waitingKind: null, statusSince: "2026-12-10T10:00:00.000Z", activity: null,
    turnSeq: 1, machineReachable: true,
    ...overrides,
  });
}

function buildLoginQuestion(params: {
  readonly id: string;
  readonly scope: "agent" | "machine";
  readonly agentId: string | null;
  readonly machineCode?: string;
  readonly machineLabel?: string | null;
  readonly reason?: string | null;
}): PendingQuestion {
  const parsed = ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-10T10:10:00.000Z", totalCount: 1, groups: [],
    questions: [{
      id: params.id, questionNumber: 1, source: "observed", answerableOnBoard: false,
      kind: "login", agentId: params.agentId, agentName: params.agentId === null ? null : "claude-a",
      provider: params.agentId === null ? null : "claude_code",
      machineCode: params.machineCode ?? "m1", machineLabel: params.machineLabel ?? "dev-mac",
      projectId: "repo:1111111111111111", projectName: "orca-board", isWorkerRole: false,
      askedAt: "2026-12-10T10:00:00.000Z",
      login: { scope: params.scope, reason: params.reason === undefined ? "Token expired" : params.reason },
    }],
  });
  const first = parsed.questions[0];
  if (first === undefined) throw new Error("missing login question");
  return first;
}

it("covers all 5 U18 lock kinds, waiting fallbacks, post-deny unlock, priority ordering, and login detail scrubbing", () => {
  const idleAgent = buildAgent();
  expect(getComposerLockInfo("zh-CN", idleAgent, false)).toBeNull();
  expect(getComposerLockInfo("zh-CN", buildAgent({ status: "working" }), false)).toBeNull();

  const prev = getComposerLockInfo("zh-CN", null, true);
  expect(prev?.kind).toBe("previous_session");
  expect(prev?.showCurrentSessionShortcut).toBe(true);
  expect(prev?.showTerminalShortcut).toBe(false);

  expect(getComposerLockInfo("zh-CN", null, false)?.kind).toBe("error");
  const offlineBase = { id: "m4:t1" as const, terminalId: "m4:t1" as const, machineCode: "m4", machineReachable: false };
  expect(getComposerLockInfo("zh-CN", buildAgent({ ...offlineBase, status: "error" }), false)?.kind).toBe("error");

  const machineLogin = buildLoginQuestion({ id: "q:login_m1_all", scope: "machine", agentId: null, reason: "Re-auth ssh" });
  const unreach = getComposerLockInfo("zh-CN", buildAgent(offlineBase), false, false, machineLogin);
  expect(unreach?.kind).toBe("unreachable");
  expect(unreach?.showTerminalShortcut).toBe(false);

  const machineLock = getComposerLockInfo("zh-CN", idleAgent, false, false, machineLogin);
  expect(machineLock?.kind).toBe("login");
  expect(machineLock?.reason).toContain("电脑 dev-mac 需要重新登录");
  expect(machineLock?.detail).toBe("Re-auth ssh");
  expect(machineLock?.showTerminalShortcut).toBe(true);

  const baseAgentLogin = buildLoginQuestion({ id: "q:login_unsafe", scope: "agent", agentId: "m1:t1", reason: "code=secret123" });
  const waitingLoginAgent = buildAgent({ status: "waiting", waitingKind: "login", activity: "OAuth session expired" });
  const scrubbedLock = getComposerLockInfo("en", waitingLoginAgent, false, false, baseAgentLogin);
  expect(scrubbedLock?.kind).toBe("login");
  expect(scrubbedLock?.reason).toContain("waiting for login");
  expect(scrubbedLock?.detail).toBe("OAuth session expired");

  const urlReasonLogin: PendingQuestion = { ...baseAgentLogin, login: { scope: "agent", reason: "https://auth.example.test/login" } };
  expect(getComposerLockInfo("en", buildAgent({ activity: null }), false, false, urlReasonLogin)?.detail).toBeNull();

  const selfReportedLogin = getComposerLockInfo("zh-CN", buildAgent({ status: "waiting", waitingKind: "login", activity: "token=abc123" }), false);
  expect(selfReportedLogin?.kind).toBe("login");
  expect(selfReportedLogin?.detail).toBeNull();

  const waitingApproval = buildAgent({ status: "waiting", waitingKind: "approval", activity: "rm -rf build" });
  expect(getComposerLockInfo("zh-CN", waitingApproval, false, false)?.kind).toBe("waiting");
  expect(getComposerLockInfo("zh-CN", waitingApproval, false, true)).toBeNull();
  const waitingAnswer = buildAgent({ status: "waiting", waitingKind: "answer", activity: "Pick target" });
  expect(getComposerLockInfo("zh-CN", waitingAnswer, false, true)?.kind).toBe("waiting");

  const unreported = getComposerLockInfo("zh-CN", buildAgent({ status: "unreported" }), false);
  expect(unreported?.kind).toBe("unreported");
  expect(unreported?.showTerminalShortcut).toBe(false);
  expect(unreported?.showCurrentSessionShortcut).toBe(false);
});

it("does not leak agent.activity for machine login or non-login agents, and scrubs underscore-prefixed credential keys", () => {
  const machineNoReason = buildLoginQuestion({ id: "q:login_m1_null", scope: "machine", agentId: null, reason: null });
  const workingAgent = buildAgent({ status: "working", activity: "Running tests" });
  expect(getComposerLockInfo("zh-CN", workingAgent, false, false, machineNoReason)?.detail).toBeNull();
  const waitingLogin = buildAgent({ status: "waiting", waitingKind: "login", activity: "CLI login required" });
  expect(getComposerLockInfo("zh-CN", waitingLogin, false, false, machineNoReason)?.detail).toBeNull();

  const agentNoReason = buildLoginQuestion({ id: "q:login_a1_null", scope: "agent", agentId: "m1:t1", reason: null });
  expect(getComposerLockInfo("zh-CN", buildAgent({ status: "idle", activity: "Last task summary" }), false, false, agentNoReason)?.detail).toBeNull();
  expect(getComposerLockInfo("zh-CN", buildAgent({ status: "waiting", waitingKind: "approval", activity: "pnpm deploy" }), false, false, agentNoReason)?.detail).toBeNull();
  expect(getComposerLockInfo("zh-CN", waitingLogin, false)?.detail).toBe("CLI login required");
  expect(getComposerLockInfo("zh-CN", waitingLogin, false, false, agentNoReason)?.detail).toBe("CLI login required");

  for (const [idx, unsafe] of ["access_token=abc", "refresh_token=xyz", "id_token=jwt", "client_secret=s3cr3t", "auth_code=999"].entries()) {
    const q = buildLoginQuestion({ id: `q:login_unsafe_${String(idx)}`, scope: "agent", agentId: "m1:t1", reason: `Auth failed: ${unsafe}` });
    expect(getComposerLockInfo("en", buildAgent(), false, false, q)?.detail, unsafe).toBeNull();
  }
  for (const [idx, safe] of ["Token expired on office-mac", "OAuth refresh failed in CLI"].entries()) {
    const q = buildLoginQuestion({ id: `q:login_safe_case_${String(idx)}`, scope: "agent", agentId: "m1:t1", reason: safe });
    expect(getComposerLockInfo("en", buildAgent(), false, false, q)?.detail, safe).toBe(safe);
  }
});

it("wires ComposerLockBanner actions and preserves disabled textarea on site-wide disconnect", async () => {
  const user = userEvent.setup();
  const onBack = vi.fn<() => void>();
  const onTerminal = vi.fn<() => void>();
  const loginInfo = getComposerLockInfo("zh-CN", buildAgent({ status: "waiting", waitingKind: "login", activity: "Auth expired" }), false);
  if (loginInfo === null) throw new Error("expected login lock info");

  const { rerender } = render(
    <ComposerLockBanner locale="zh-CN" lockInfo={loginInfo} onBackToCurrentSession={onBack} onOpenTerminalFallback={onTerminal} />,
  );
  await user.click(screen.getByRole("button", { name: "看终端画面" }));
  expect(onTerminal).toHaveBeenCalledTimes(1);

  const prevInfo = getComposerLockInfo("zh-CN", buildAgent(), true);
  if (prevInfo === null) throw new Error("expected previous_session lock info");
  rerender(<ComposerLockBanner locale="zh-CN" lockInfo={prevInfo} onBackToCurrentSession={onBack} onOpenTerminalFallback={onTerminal} />);
  await user.click(screen.getByTestId("back-to-current-session-button"));
  expect(onBack).toHaveBeenCalledTimes(1);
  cleanup();

  const base = { baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-owner", fetch: () => new Promise<Response>(() => undefined) };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MessageComposer
        locale="zh-CN" apiBundle={createBoardApiClient(base)} ownerSendClient={createOwnerSendClient(base)}
        agent={buildAgent()} viewingPreviousSession={false} isDisconnected
        quotes={[]} onRemoveQuote={() => undefined} onQuotesSent={() => undefined}
        onBackToCurrentSession={() => undefined} onOpenTerminalFallback={() => undefined}
        onMessageSent={() => undefined} onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
      />
    </QueryClientProvider>,
  );
  expect(screen.queryByTestId("composer-lock-banner")).toBeNull();
  const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
  expect(textarea.disabled).toBe(true);
  expect(textarea.closest(".composer-capsule")?.classList.contains("opacity-60")).toBe(true);
});

function makeUnreachableDockSnapshot(): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "snapshot", seq: 1, serverTime: "2026-12-10T10:10:00.000Z", reason: "initial",
    projects: [{
      kind: "remote_repo", id: "repo:1111111111111111", machineCode: null, name: "orca-board",
      agents: [
        buildAgent({ id: "m4:t1", terminalId: "m4:t1", machineCode: "m4", machineLabel: "remote-4", name: "unreach-approve", status: "waiting", waitingKind: "approval", machineReachable: false }),
        buildAgent({ id: "m4:t2", terminalId: "m4:t2", machineCode: "m4", machineLabel: "remote-4", name: "unreach-ask", status: "waiting", waitingKind: "answer", machineReachable: false }),
        buildAgent({ id: "m2:t1", terminalId: "m2:t1", machineCode: "m2", machineLabel: "gpu-box", name: "m2-idle", status: "idle" }),
        buildAgent({ id: "m3:t1", terminalId: "m3:t1", machineCode: "m3", machineLabel: "cloud-3", name: "m3-idle", status: "idle" }),
      ],
    }],
  });
}

function makeMixedQuestions(): PendingQuestion[] {
  return ListQuestionsOutputSchema.parse({
    serverTime: "2026-12-10T10:10:00.000Z", totalCount: 3, groups: [],
    questions: [
      {
        id: "q:app_unreach", questionNumber: 1, source: "hook", answerableOnBoard: true, kind: "approval",
        agentId: "m4:t1", agentName: "unreach-approve", provider: "claude_code", machineCode: "m4", machineLabel: "remote-4",
        projectId: "repo:1111111111111111", projectName: "orca-board", isWorkerRole: false, askedAt: "2026-12-10T10:00:00.000Z",
        approval: { toolName: "Bash", summary: "Deploy", command: "pnpm deploy", inputPreview: null, suggestions: [] },
      },
      {
        id: "q:ask_unreach", questionNumber: 2, source: "hook", answerableOnBoard: true, kind: "ask_user",
        agentId: "m4:t2", agentName: "unreach-ask", provider: "claude_code", machineCode: "m4", machineLabel: "remote-4",
        projectId: "repo:1111111111111111", projectName: "orca-board", isWorkerRole: false, askedAt: "2026-12-10T10:01:00.000Z",
        askUser: { items: [{ question: "Target?", multiSelect: false, allowFreeText: false, options: [{ label: "Prod" }] }] },
      },
      {
        id: "q:login_m2", questionNumber: 3, source: "observed", answerableOnBoard: false, kind: "login",
        agentId: null, agentName: null, provider: null, machineCode: "m2", machineLabel: "gpu-box",
        projectId: null, projectName: null, isWorkerRole: false, askedAt: "2026-12-10T10:02:00.000Z",
        login: { scope: "machine", reason: "Machine key expired" },
      },
    ],
  }).questions.slice();
}

it("overrides approval/ask_user docks when machine is unreachable and locks only matching machine on machine-login", async () => {
  const user = userEvent.setup();
  const state: FakeSeg5ServerState = { questions: makeMixedQuestions(), listCalls: 0, answerCalls: [] };
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-board-device");
  const reconnectStream = new ReconnectableBoardStream();
  const convStream = new QueueStream<ConversationEvent>();
  const base = { baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: createFakeSeg5Fetch(state) };
  const convAdapter: ConversationStreamAdapter = { subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)) };

  render(
    <BoardApp
      apiBundle={createBoardApiClient(base)} ownerSendClient={createOwnerSendClient(base)}
      eventStreamAdapter={reconnectStream.createAdapter()} conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore} initialLocale="zh-CN" now={() => Date.parse("2026-12-10T10:10:00.000Z")}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  reconnectStream.streams[0]?.push(makeUnreachableDockSnapshot());

  const sidebar = await screen.findByTestId("sidebar-project-list");
  const toggle = (await within(sidebar).findByTestId("project-row-repo:1111111111111111")).querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);

  await user.click(within(sidebar).getByTestId("agent-open-m4:t1"));
  expect((await screen.findByTestId("composer-lock-banner")).textContent).toContain("所在的电脑当前连不上");
  expect(screen.queryByTestId("approval-dock-q:app_unreach")).toBeNull();
  expect(screen.queryByTestId("composer-textarea")).toBeNull();

  await user.click(within(sidebar).getByTestId("agent-open-m4:t2"));
  expect((await screen.findByTestId("composer-lock-banner")).textContent).toContain("所在的电脑当前连不上");
  expect(screen.queryByTestId("ask-user-dock-q:ask_unreach")).toBeNull();
  expect(screen.queryByTestId("composer-textarea")).toBeNull();

  await user.click(within(sidebar).getByTestId("agent-open-m2:t1"));
  expect((await screen.findByTestId("composer-lock-banner")).textContent).toContain("电脑 gpu-box 需要重新登录");
  expect(screen.queryByTestId("conversation-questions")).toBeNull();
  expect(screen.queryByTestId("composer-textarea")).toBeNull();

  await user.click(within(sidebar).getByTestId("agent-open-m3:t1"));
  const textarea = await screen.findByTestId("composer-textarea");
  expect(textarea.hasAttribute("disabled")).toBe(false);
  expect(screen.queryByTestId("composer-lock-banner")).toBeNull();
});
