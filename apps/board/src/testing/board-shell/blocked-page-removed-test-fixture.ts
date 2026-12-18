// #349 验收测试（第 1、2 条）共用的假后台、假实时事件流和翻页、查字样的办法。
// 只从外面看：看板（测试里经公开入口 ../index.ts 渲染）显示出的整页文字，看板经全局 fetch 发出去的每个请求，
// 以及看板向事件流重新订阅了几次。
// 不注入任何请求客户端，看板用它默认的请求层，全局 fetch 换成记账的假后台。
import {
  ListQuestionsOutputSchema,
  Segment5BoardEventSchema,
  type ConversationEvent,
  type Segment5BoardEvent,
  type TerminalScreenStreamEvent,
} from "@orca-board/contract";
import { screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { vi } from "vitest";
import type { BoardAppProps } from "../../BoardApp.tsx";
import type { EventStreamAdapter } from "../../agents/state/event-stream.ts";
import type { ConversationStreamAdapter } from "../../conversation/session/conversation-stream.ts";
import { createBrowserCredentialStore, type StorageLike } from "../../pairing/shell/auth.ts";
import type { TerminalScreenStreamAdapter } from "../../terminals/screen/terminal-screen-stream.ts";

const BASE_URL = "http://127.0.0.1:47130";
const SERVER_TIME = "2026-12-09T10:00:00.000Z";
const REPO_ID = "repo:3493493493493493";

// 字样取自 #349 开工前已删拦下页词典（blocked.*）：顶栏按钮、横条与拦下页的中英文文案。
const FORBIDDEN_WORDING: readonly RegExp[] = [
  /拦下/u,
  /放行/u,
  /去查看/u,
  /待处理的外发请求/u,
  /\bblocked\b/iu,
  /front[- ]?gate/iu,
  /pending action/iu,
  /outbound requests?/iu,
];

const AGENTS = [
  { id: "m1:t1", name: "waiting-claude", provider: "claude_code", status: "waiting", waitingKind: "approval", activity: "Approve npm install" },
  { id: "m1:t2", name: "busy-agy", provider: "agy", status: "working", waitingKind: null, activity: "Refactor tests" },
] as const;
const TERMINAL = {
  id: "m1:t9", machineCode: "m1", machineLabel: null, projectId: REPO_ID, name: "dev-shell",
  parentTerminalId: null, roleLabel: null, groupLabel: null,
  title: "zsh", command: "htop", startedAt: "2026-12-09T09:40:00.000Z",
} as const;
const PROJECT_SUMMARY = { kind: "remote_repo", id: REPO_ID, machineCode: null, name: "gate-free" } as const;

type AgentFixture = (typeof AGENTS)[number];

function agentSummary(agent: AgentFixture) {
  return {
    ...agent, terminalId: agent.id, machineCode: "m1", machineLabel: null, projectId: REPO_ID,
    parentTerminalId: null, roleLabel: null, groupLabel: null,
    statusSince: "2026-12-09T09:50:00.000Z", turnSeq: 1,
  };
}

function makeSnapshot(seq: number, withProjects: boolean): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "snapshot",
    seq,
    serverTime: SERVER_TIME,
    reason: seq === 1 ? "initial" : "resync",
    projects: withProjects
      ? [{ ...PROJECT_SUMMARY, agents: AGENTS.map(agentSummary), terminals: [TERMINAL] }]
      : [],
  });
}

export function questionsChanged(seq: number, pendingCount: number): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({
    kind: "questions_changed", seq, serverTime: SERVER_TIME, pendingCount, changeKind: "registered", questionId: null,
  });
}

function agentActivity(seq: number, agentId: string, activity: string): Segment5BoardEvent {
  return Segment5BoardEventSchema.parse({ kind: "agent_activity", seq, serverTime: SERVER_TIME, agentId, activity });
}

const PENDING_QUESTION = {
  id: "q:approval_m1_t1", questionNumber: 1, source: "hook", answerableOnBoard: true,
  kind: "approval", agentId: AGENTS[0].id, agentName: AGENTS[0].name, provider: AGENTS[0].provider,
  machineCode: "m1", machineLabel: null, projectId: REPO_ID, projectName: PROJECT_SUMMARY.name,
  isWorkerRole: false, askedAt: "2026-12-09T09:55:00.000Z",
  approval: { toolName: "Bash", summary: "Approve npm install", command: "npm install", inputPreview: null, suggestions: [] },
} as const;

const QUESTIONS_RESPONSE = ListQuestionsOutputSchema.parse({
  serverTime: SERVER_TIME,
  totalCount: 1,
  questions: [PENDING_QUESTION],
  groups: [{ projectId: REPO_ID, projectName: PROJECT_SUMMARY.name, oldestAskedAt: PENDING_QUESTION.askedAt, questions: [PENDING_QUESTION] }],
});

export class EventFeed<T> {
  private readonly queue: T[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  constructor(signal: AbortSignal) {
    signal.addEventListener("abort", () => {
      this.close();
    });
  }

  push(item: T): void {
    this.queue.push(item);
    this.notify();
  }

  close(): void {
    this.closed = true;
    this.notify();
  }

  async *items(): AsyncGenerator<T> {
    while (!this.closed || this.queue.length > 0) {
      const next = this.queue.shift();
      if (next !== undefined) {
        yield next;
      } else if (!this.closed) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
      }
    }
  }

  private notify(): void { const wake = this.wake; this.wake = null; wake?.(); }
}

interface RecordedRequest { readonly method: string; readonly path: string }

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function answer(method: string, path: string): Response {
  if (method === "GET" && path === "/api/questions") return jsonResponse(QUESTIONS_RESPONSE);
  const conversation = /^\/api\/agents\/([^/]+)\/conversation$/u.exec(path);
  if (method === "GET" && conversation !== null) {
    return jsonResponse({
      agentId: conversation[1] ?? "", blocks: [], conversationSeq: 0, hasMoreOlder: false, hasPreviousSessions: false,
      isCurrentSession: true, mode: "empty", olderCursor: null, serverTime: SERVER_TIME, sessionId: null,
    });
  }
  if (method === "GET" && path === `/api/terminals/${TERMINAL.id}/screen`) {
    return jsonResponse({
      terminalId: TERMINAL.id, serverTime: SERVER_TIME, cols: 120, rows: 40,
      content: "PID USER COMMAND\n101 dev htop", incomplete: false, incompleteReason: null,
    });
  }
  return new Response("Not Found", { status: 404 });
}

function stubBackend(): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  const fakeFetch: typeof globalThis.fetch = (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(request.url).pathname);
    requests.push({ method: request.method, path });
    return Promise.resolve(answer(request.method, path));
  };
  vi.stubGlobal("fetch", fakeFetch);
  return requests;
}

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
    removeItem: (key) => void map.delete(key),
  };
}

export interface BoardHarness {
  readonly props: BoardAppProps;
  readonly requests: readonly RecordedRequest[];
  readonly feeds: ReadonlyArray<EventFeed<Segment5BoardEvent>>;
}

// 换上假时钟（照常走，也能快进）和假后台，备好看板的入参；渲染由测试自己做。
// 每次（重新）订阅实时事件流都先收到一份快照，快照序号 = 第几次订阅。
export function createBoardHarness(options: { readonly withProjects: boolean }): BoardHarness {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const requests = stubBackend();
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-board-device");
  const feeds: Array<EventFeed<Segment5BoardEvent>> = [];
  const eventStreamAdapter: EventStreamAdapter = {
    subscribeEvents: (...args) => {
      const feed = new EventFeed<Segment5BoardEvent>(args[1].signal);
      feeds.push(feed);
      feed.push(makeSnapshot(feeds.length, options.withProjects));
      return Promise.resolve(feed.items());
    },
  };
  const conversationStreamAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) =>
      Promise.resolve(new EventFeed<ConversationEvent>(args[1].signal).items()),
  };
  const terminalScreenStreamAdapter: TerminalScreenStreamAdapter = {
    watchScreen: (...args) => {
      const feed = new EventFeed<TerminalScreenStreamEvent>(args[1].signal);
      feed.push({ kind: "init", cols: 120, rows: 40 });
      feed.push({ kind: "output", data: globalThis.btoa("PID USER COMMAND\r\n101 dev htop") });
      return Promise.resolve(feed.items());
    },
  };
  const props: BoardAppProps = {
    baseUrl: BASE_URL, credentialStore, eventStreamAdapter, conversationStreamAdapter,
    terminalScreenStreamAdapter,
    initialLocale: "zh-CN", now: () => Date.parse(SERVER_TIME),
    locationHistory: { location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } },
  };
  return { props, requests, feeds };
}

export function firstFeed(board: BoardHarness): EventFeed<Segment5BoardEvent> {
  const feed = board.feeds[0];
  if (feed === undefined) throw new Error("the board never subscribed to the live event stream");
  return feed;
}

export async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(100);
}

const TEXT_ATTRIBUTES = ["title", "aria-label", "aria-description", "placeholder", "alt"] as const;

// 整页能看到的字（正文、悬停提示和读屏文字、页面标题）里撞上的拦下字样，每条带前后文。
export function forbiddenWordingOnPage(where: string): string[] {
  const parts = [document.title, document.body.textContent];
  for (const element of document.body.querySelectorAll("*")) {
    for (const attribute of TEXT_ATTRIBUTES) {
      const value = element.getAttribute(attribute);
      if (value !== null) parts.push(value);
    }
  }
  const text = parts.join("\n");
  return FORBIDDEN_WORDING.flatMap((pattern) => {
    const match = pattern.exec(text);
    if (match === null) return [];
    const start = Math.max(0, match.index - 20);
    return [`${where}: ${String(pattern)} …${text.slice(start, match.index + match[0].length + 20).replace(/\s+/gu, " ")}…`];
  });
}

async function expandSidebarRepoRow(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const sidebarList = screen.getByTestId("sidebar-project-list");
  const toggle = within(sidebarList)
    .getByTestId(`project-row-${REPO_ID}`)
    .querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
}

function setViewportWidth(width: number): void {
  const api: unknown = Reflect.get(window, "happyDOM");
  const setViewport: unknown = typeof api === "object" && api !== null ? Reflect.get(api, "setViewport") : undefined;
  if (typeof setViewport !== "function") throw new Error("happy-dom viewport API missing");
  Reflect.apply(setViewport, api, [{ width, height: 800 }]);
}

// 等看板把开头的数据都拿到：绑在 AI 上的待答问题已在对话里真显示出来，并用一条普通活动事件确认实时流生效。
export async function loadWithPendingQuestions(board: BoardHarness): Promise<void> {
  const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
  const sidebar = await screen.findByTestId("sidebar-project-list");
  await expandSidebarRepoRow(user);
  await within(sidebar).findByTestId(`agent-row-${AGENTS[0].id}`);
  await user.click(within(sidebar).getByTestId(`agent-open-${AGENTS[0].id}`));
  await screen.findByTestId(`approval-dock-${PENDING_QUESTION.id}`);
  firstFeed(board).push(agentActivity(1, AGENTS[0].id, "Marker after initial load"));
  await waitFor(() => {
    if (!within(sidebar).getByTestId(`agent-row-${AGENTS[0].id}`).textContent.includes("Marker after initial load")) {
      throw new Error("the activity event has not been applied yet");
    }
  });
  await settle();
}

async function openTerminalPage(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  const sidebar = screen.getByTestId("sidebar-project-list");
  const toggle = within(sidebar).getByTestId(`plain-terminals-toggle-${REPO_ID}`);
  if (toggle.getAttribute("aria-expanded") !== "true") await user.click(toggle);
  const plainRow = within(sidebar).getByTestId(`plain-terminal-row-${TERMINAL.id}`);
  const openBtn = plainRow.querySelector("button.plain-terminal-row");
  if (!(openBtn instanceof HTMLElement)) {
    throw new Error("plain terminal open button missing");
  }
  await user.click(openBtn);
  await waitFor(() => {
    if (!screen.getByTestId("terminal-live-screen").textContent.includes("101 dev htop")) {
      throw new Error("terminal screen not shown yet");
    }
  });
}

// 依次打开 AI 列表页、每个 AI 的对话页、普通终端画面页及手机抽屉列表；
// 每到一页记下撞上的拦下字样（前面加 prefix），全部返回。
export async function forbiddenWordingOnEveryPage(prefix: string): Promise<string[]> {
  const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
  const findings: string[] = [];
  await screen.findByTestId("sidebar-project-list");
  await expandSidebarRepoRow(user);
  await within(screen.getByTestId("sidebar-project-list")).findByTestId(`agent-row-${AGENTS[0].id}`);
  findings.push(...forbiddenWordingOnPage(`${prefix} agent list page`));

  for (const agent of AGENTS) {
    await user.click(within(screen.getByTestId("sidebar-project-list")).getByTestId(`agent-open-${agent.id}`));
    await screen.findByTestId("conversation-view");
    if (agent.id === PENDING_QUESTION.agentId) {
      await screen.findByTestId(`approval-dock-${PENDING_QUESTION.id}`);
    }
    findings.push(...forbiddenWordingOnPage(`${prefix} conversation page of ${agent.name}`));
  }

  await openTerminalPage(user);
  findings.push(...forbiddenWordingOnPage(`${prefix} plain terminal screen page`));

  setViewportWidth(390);
  try {
    await user.click(await screen.findByTestId("mobile-drawer-trigger"));
    await screen.findByTestId("project-list");
    findings.push(...forbiddenWordingOnPage(`${prefix} mobile drawer list`));
    await user.keyboard("{Escape}");
  } finally {
    setViewportWidth(1024);
  }
  await screen.findByTestId("sidebar-project-list");
  return findings;
}

export async function switchToEnglish(): Promise<void> {
  const user = userEvent.setup({ advanceTimers: (ms) => vi.advanceTimersByTime(ms) });
  await user.click(screen.getByTestId("locale-toggle"));
  await waitFor(() => {
    if (document.documentElement.lang !== "en") throw new Error("locale has not switched to English yet");
  });
}

export function blockedRequests(requests: readonly RecordedRequest[]): string[] {
  return requests
    .filter((r) => r.path.includes("/blocked"))
    .map((r) => `${r.method} ${r.path}`);
}
