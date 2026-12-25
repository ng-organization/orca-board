// 验收测试：#868 共用夹具。整页挂看板，三个 AI：claude-coder（m1:t1，主角）、claude-helper（m1:t2，另一个 AI）、
// claude-remote（m2:t5，在另一台机器上，用来切「不可达」）。
// 只碰外面看得到的东西：对话页输入框（composer-textarea）里的字、答题卡 / 审批卡的按钮、锁定横幅、onReload、
// 服务器收到的回答。AI「弹出卡片」= 问题进服务器队列 + AI 状态改成等你回答 / 等你批准 + 推一条「待答问题有变化」事件，
// 跟真服务器一样；不绑工人内部的函数名、prop 名、词典 key。
import {
  ListQuestionsOutputSchema,
  Segment5BoardEventSchema,
  type AgentId,
  type AgentSummary,
  type ConversationEvent,
  type PendingQuestion,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, vi, type Mock } from "vitest";
import { BoardApp } from "../../BoardApp.tsx";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { build, installHealthStub, resetBrowserState } from "../board-shell/foreground-version-update-test-fixture.tsx";
import { QueueStream, createFakeSeg3Fetch, createMemoryStorage, makeSeg3BoardSnapshot } from "./board-conversation-test-fixture.ts";
import { createFakeSeg5Fetch, resetDockCardSwapGuardClock, type FakeSeg5ServerState } from "./board-questions-test-fixture.ts";

/** 看板页所在的地址（拼出来，免得源码里出现整段本机网址）。 */
const BOARD_ORIGIN = ["http", "://", "127.0.0.1", ":47130"].join("");
const SERVER_TIME = "2026-12-20T10:10:00.000Z";
const PROJECT = { kind: "remote_repo", id: "repo:1111111111111111", machineCode: null, name: "orca-board" } as const;

export const CODER_ID = "m1:t1";
export const HELPER_ID = "m1:t2";
export const REMOTE_ID = "m2:t5";

interface Viewport {
  readonly name: "phone" | "desktop";
  readonly width: number;
  readonly height: number;
}

export const VIEWPORTS: readonly Viewport[] = [
  { name: "phone", width: 390, height: 844 },
  { name: "desktop", width: 1280, height: 800 },
];

export function setViewport(viewport: Pick<Viewport, "width" | "height">): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const set: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof set !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(set, api, [{ width: viewport.width, height: viewport.height }]);
}

/** 真计时器的测试文件共用：每个测试前清浏览器存储、给 /health 打桩（不走真网络），测试后卸载、还原视口。 */
export function registerDraftBoardHooks(): void {
  beforeEach(() => {
    resetBrowserState();
    installHealthStub(build("b1"));
  });
  afterEach(() => {
    cleanup();
    resetDockCardSwapGuardClock();
    resetBrowserState();
    vi.unstubAllGlobals();
    setViewport({ width: 1024, height: 768 });
  });
}

function parseOneQuestion(raw: Record<string, unknown>): PendingQuestion {
  const parsed = ListQuestionsOutputSchema.parse({ serverTime: SERVER_TIME, totalCount: 1, groups: [], questions: [raw] });
  const question = parsed.questions[0];
  if (question === undefined) throw new Error("fixture question missing");
  return question;
}

const CODER_QUESTION_BASE = {
  questionNumber: 1, source: "hook", answerableOnBoard: true, agentId: CODER_ID, agentName: "claude-coder",
  provider: "claude_code", machineCode: "m1", machineLabel: null, projectId: PROJECT.id, projectName: PROJECT.name, isWorkerRole: false,
} as const;

/** claude-coder 名下一张 ask_user 答题卡（一道题，两个选项，可自由回答）。 */
export function makeAskCard(id: string, multiSelect: boolean, askedAt = "2026-12-20T10:05:00.000Z"): PendingQuestion {
  return parseOneQuestion({
    ...CODER_QUESTION_BASE, id, kind: "ask_user", askedAt,
    askUser: {
      items: [{
        header: "Plan", question: multiSelect ? "Which parts should change?" : "Ship this change now?", multiSelect, allowFreeText: true,
        options: multiSelect ? [{ label: "Board" }, { label: "Server" }] : [{ label: "Now", recommended: true }, { label: "Later" }],
      }],
    },
  });
}

/** claude-coder 名下一张 approval 审批卡。 */
export function makeApprovalCard(id: string, askedAt = "2026-12-20T10:05:00.000Z"): PendingQuestion {
  return parseOneQuestion({
    ...CODER_QUESTION_BASE, id, kind: "approval", askedAt,
    approval: { toolName: "Bash", summary: "Run the test suite", command: "pnpm test", inputPreview: null, suggestions: [] },
  });
}

/** seg3 快照：claude-coder 有新回复（能发消息），m1:t2 改成空闲的 claude-helper，另加 m2 上空闲的 claude-remote。 */
function makeDraftBoardAgents(): AgentSummary[] {
  const snapshot = makeSeg3BoardSnapshot();
  if (snapshot.kind !== "snapshot") throw new Error("fixture snapshot expected");
  const agents = (snapshot.projects[0]?.agents ?? []).map((agent): AgentSummary =>
    agent.id === HELPER_ID ? { ...agent, name: "claude-helper", provider: "claude_code", status: "idle", waitingKind: null, activity: null } : agent);
  const remote = Segment5BoardEventSchema.parse({
    kind: "agent_upserted", seq: 1, serverTime: SERVER_TIME, project: PROJECT,
    agent: {
      id: REMOTE_ID, terminalId: REMOTE_ID, machineCode: "m2", machineLabel: "gpu-box", machineReachable: true, projectId: PROJECT.id,
      name: "claude-remote", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
      status: "idle", waitingKind: null, statusSince: "2026-12-20T10:00:00.000Z", activity: null, turnSeq: 1,
    },
  });
  if (remote.kind !== "agent_upserted") throw new Error("fixture agent expected");
  return [...agents, remote.agent];
}

/** /api/questions 和 m2 上的对话走 seg5 假服务器；其余对话接口走 seg3；/health 交给测试打桩的全局 fetch。 */
function createDraftApiFetch(server: FakeSeg5ServerState): typeof globalThis.fetch {
  const seg3 = createFakeSeg3Fetch({ sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 }, new QueueStream<ConversationEvent>());
  const seg5 = createFakeSeg5Fetch(server);
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    if (path === "/health") return globalThis.fetch(input, init);
    if (path.startsWith("/api/questions") || path.startsWith(`/api/agents/${REMOTE_ID}/`)) return seg5(req);
    return seg3(req);
  };
}

export interface DraftBoard {
  readonly server: FakeSeg5ServerState;
  readonly onReload: Mock<() => void>;
  /** AI 弹出一张（或几张）卡：进服务器队列，AI 状态改成等你回答 / 等你批准，推「待答问题有变化」。 */
  readonly popCards: (...questions: PendingQuestion[]) => void;
  /** 卡从队列消失（AI 撤回、或在终端里答掉了）：出队，推「待答问题有变化」。 */
  readonly dropCard: (questionId: string) => void;
  /** AI 接着干活：状态改回 working（卡都答完以后真服务器会这么推）。 */
  readonly resumeAgent: (agentId: AgentId) => void;
  /** 切换某个 AI 所在机器的可达性（只用于 m2 上的 claude-remote）。 */
  readonly setReachable: (agentId: AgentId, reachable: boolean) => void;
  /** 改某个 AI 的状态（只用于能收消息的几种状态）。 */
  readonly setStatus: (agentId: AgentId, status: "idle" | "working" | "new_reply") => void;
  /** AI 走了：终端关掉，从列表里消失。 */
  readonly removeAgent: (agentId: AgentId) => void;
  /** 走了以后，同一个终端里又起了一个 AI，编号跟原来一样，空闲：回到列表，假后台也认得它、收得下消息。 */
  readonly returnAgent: (agentId: AgentId) => void;
  /** 推一条「待答问题有变化」，看板随后重新拉问题列表。 */
  readonly pushQuestionsChanged: () => void;
}

/** 假后台此刻认的 AI 名单（状态随事件变），给包在外面的假接口核对用。 */
export type AgentRoster = readonly AgentSummary[];
export type WrapDraftFetch = (base: typeof globalThis.fetch, roster: AgentRoster) => typeof globalThis.fetch;

function createBoardEvents(server: FakeSeg5ServerState, agents: AgentSummary[]) {
  let stream = new QueueStream<Segment5BoardEvent>();
  let seq = 1;
  /** 每次连上都是一条新的流，先给一份此刻的快照（退出再登录会连第二次）。 */
  const subscribe = (signal: AbortSignal): AsyncIterable<Segment5BoardEvent> => {
    stream = new QueueStream<Segment5BoardEvent>();
    stream.push(Segment5BoardEventSchema.parse({ kind: "snapshot", seq, serverTime: SERVER_TIME, reason: "initial", projects: [{ ...PROJECT, agents }] }));
    return stream.toIterable(signal);
  };
  const upsert = (agentId: AgentId, patch: Record<string, unknown>): void => {
    const index = agents.findIndex((a) => a.id === agentId);
    const current = agents[index];
    if (current === undefined) throw new Error(`fixture agent ${agentId} missing`);
    seq += 1;
    const event = Segment5BoardEventSchema.parse({ kind: "agent_upserted", seq, serverTime: SERVER_TIME, project: PROJECT, agent: { ...current, ...patch } });
    if (event.kind === "agent_upserted") agents[index] = event.agent;
    stream.push(event);
  };
  const remove = (agentId: AgentId): void => {
    agents.splice(agents.findIndex((a) => a.id === agentId), 1);
    seq += 1;
    stream.push(Segment5BoardEventSchema.parse({ kind: "agent_removed", seq, serverTime: SERVER_TIME, projectId: PROJECT.id, agentId }));
  };
  const questionsChanged = (changeKind: "registered" | "cancelled"): void => {
    stream.push(Segment5BoardEventSchema.parse({
      kind: "questions_changed", seq, serverTime: SERVER_TIME, pendingCount: server.questions.length, changeKind, questionId: null,
    }));
  };
  return { subscribe, upsert, remove, questionsChanged };
}

/** 挂一个已登录的看板（onReload 是替身）；一开始没有待答问题。wrapFetch 可以在假接口外面再包一层。 */
export function mountDraftBoard(wrapFetch: WrapDraftFetch = (base) => base): DraftBoard {
  const server: FakeSeg5ServerState = { questions: [], listCalls: 0, answerCalls: [] };
  const agents = makeDraftBoardAgents();
  const events = createBoardEvents(server, agents);
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner-868");
  const onReload = vi.fn<() => void>();
  render(
    <BoardApp
      baseUrl={BOARD_ORIGIN} credentialStore={credentialStore} initialLocale="zh-CN" onReload={onReload} now={() => Date.now()}
      apiBundle={createBoardApiClient({ baseUrl: BOARD_ORIGIN, getToken: () => credentialStore.read(), fetch: wrapFetch(createDraftApiFetch(server), agents) })}
      eventStreamAdapter={{ subscribeEvents: (...args) => Promise.resolve(events.subscribe(args[1].signal)) }}
      conversationStreamAdapter={{ subscribeConversation: (...args) => Promise.resolve(new QueueStream<ConversationEvent>().toIterable(args[1].signal)) }}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  return {
    server, onReload,
    popCards: (...questions) => {
      server.questions = [...server.questions, ...questions];
      const first = questions[0];
      if (first?.agentId !== undefined && first.agentId !== null) {
        events.upsert(first.agentId, { status: "waiting", waitingKind: first.kind === "approval" ? "approval" : "answer", activity: "Waiting for owner" });
      }
      events.questionsChanged("registered");
    },
    dropCard: (questionId) => {
      server.questions = server.questions.filter((q) => q.id !== questionId);
      events.questionsChanged("cancelled");
    },
    resumeAgent: (agentId) => { events.upsert(agentId, { status: "working", waitingKind: null, activity: "Continuing" }); },
    setReachable: (agentId, reachable) => { events.upsert(agentId, { machineReachable: reachable }); },
    setStatus: (agentId, status) => { events.upsert(agentId, { status, waitingKind: null }); },
    removeAgent: events.remove,
    returnAgent: (agentId) => {
      if (agents.some((a) => a.id === agentId)) throw new Error(`fixture agent ${agentId} has not left`);
      agents.push(...makeDraftBoardAgents().filter((a) => a.id === agentId));
      events.upsert(agentId, { status: "idle", waitingKind: null, activity: null });
    },
    pushQuestionsChanged: () => { events.questionsChanged("cancelled"); },
  };
}

type Press = (el: HTMLElement) => void;
const clickWithMouse: Press = (el) => { fireEvent.click(el); };

async function findAgentList(press: Press): Promise<HTMLElement> {
  const drawerTrigger = screen.queryByTestId("mobile-drawer-trigger");
  if (drawerTrigger === null) return screen.findByTestId(/^(sidebar-)?project-list$/u);
  press(drawerTrigger);
  return within(await screen.findByRole("dialog")).findByTestId(/^(sidebar-)?project-list$/u);
}

/** 打开某个 AI 的对话。手机宽度下若已在对话页，先点左上角打开抽屉再从列表里选。press 是怎么点（默认鼠标）。 */
export async function openAgent(agentId: AgentId, press: Press = clickWithMouse): Promise<void> {
  const list = await findAgentList(press);
  const row = await within(list).findByTestId(`project-row-${PROJECT.id}`);
  const toggle = row.querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) press(toggle);
  press(await within(list).findByTestId(`agent-open-${agentId}`));
  await waitFor(() => { expect(screen.queryByRole("dialog")).toBeNull(); });
  await screen.findByTestId("conversation-view");
}

function queryComposerTextarea(): HTMLTextAreaElement | null {
  const el = screen.queryByTestId("composer-textarea");
  return el instanceof HTMLTextAreaElement ? el : null;
}

/** 等输入框出现（可输入），返回它。 */
export async function findComposerTextarea(): Promise<HTMLTextAreaElement> {
  return waitFor(() => {
    const el = queryComposerTextarea();
    if (el === null) throw new Error("composer textarea not shown");
    expect(el.disabled).toBe(false);
    return el;
  });
}

/** 等卡片都消失、输入框重新出现（可输入），返回输入框里此刻的字。 */
export async function readComposerAfterCards(): Promise<string> {
  await waitFor(() => {
    expect(screen.queryByTestId("ask-user-dock")).toBeNull();
    expect(screen.queryByTestId("approval-dock")).toBeNull();
  });
  return (await findComposerTextarea()).value;
}
