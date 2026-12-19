// 验收测试：#856 AC-2 共用夹具。整页挂看板，claude-coder（m1:t1）有一张待答的提问卡（ask_user，可自由回答）。
// 只碰外面看得到的东西：GET /health（经 #844 夹具打桩的全局 fetch）、提问卡里的输入框（按角色找）、onReload、提示条、
// 服务器收到的回答、两种浏览器存储。不绑工人内部的函数名、prop 名、词典 key。
// /health 不管工人是直接问全局 fetch，还是改走 apiBundle 注入的 fetch，都落到同一个全局假 fetch 上（照 #844 夹具的做法）。
import {
  ListQuestionsOutputSchema,
  Segment5BoardEventSchema,
  parseJson,
  type AskUserQuestionItem,
  type ConversationEvent,
  type PendingQuestion,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, vi, type Mock } from "vitest";
import { z } from "zod";
import { BoardApp, type BoardAppProps } from "../../BoardApp.tsx";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createFakeSeg3Fetch, createMemoryStorage, makeSeg3BoardSnapshot } from "../conversation/board-conversation-test-fixture.ts";

/** 看板页所在的地址（拼出来，免得源码里出现整段本机网址）。 */
const BOARD_ORIGIN = ["http", "://", "127.0.0.1", ":47130"].join("");
const SERVER_TIME = "2026-12-19T10:10:00.000Z";
const CODER_PROJECT_ID = "repo:1111111111111111";

export interface AskServerState {
  questions: PendingQuestion[];
  readonly answers: { readonly questionId: string; readonly body: unknown }[];
}

/** claude-coder（m1:t1）名下一张待答提问卡；items 每项都可以自由回答。 */
export function makeAskQuestion(id: string, items: readonly AskUserQuestionItem[]): PendingQuestion {
  const parsed = ListQuestionsOutputSchema.parse({
    serverTime: SERVER_TIME, totalCount: 1, groups: [],
    questions: [{
      id, questionNumber: 1, source: "hook", answerableOnBoard: true, kind: "ask_user",
      agentId: "m1:t1", agentName: "claude-coder", provider: "claude_code", machineCode: "m1", machineLabel: null,
      projectId: CODER_PROJECT_ID, projectName: "orca-board", isWorkerRole: false, askedAt: "2026-12-19T10:05:00.000Z",
      askUser: { items },
    }],
  });
  const question = parsed.questions[0];
  if (question === undefined) throw new Error("fixture question missing");
  return question;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function listBody(questions: readonly PendingQuestion[]): unknown {
  const first = questions[0];
  const groups = first === undefined ? [] : [{
    projectId: first.projectId, projectName: first.projectName, oldestAskedAt: first.askedAt, questions,
  }];
  return { serverTime: SERVER_TIME, totalCount: questions.length, questions, groups };
}

async function handleAnswer(req: Request, questionId: string, server: AskServerState): Promise<Response> {
  const body = parseJson(await req.text(), z.unknown());
  server.answers.push({ questionId, body });
  server.questions = server.questions.filter((q) => q.id !== questionId);
  return jsonResponse({
    questionId, serverTime: SERVER_TIME,
    answer: { kind: "ask_user", answers: [], answeredAt: SERVER_TIME },
  });
}

function createAskApiFetch(server: AskServerState): typeof globalThis.fetch {
  const seg3 = createFakeSeg3Fetch(
    { sendAttempts: 0, interruptCalls: 0, markReadCalls: 0, uploadedImages: 0 },
    new QueueStream<ConversationEvent>(),
  );
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    // 工人若改走 apiBundle 的 fetch 去拿 /health，也落到同一个全局假 fetch 上。
    if (path === "/health") return globalThis.fetch(input, init);
    if (path === "/api/questions" && req.method === "GET") return jsonResponse(listBody(server.questions));
    const answerMatch = /^\/api\/questions\/([^/]+)\/answer$/u.exec(path);
    if (answerMatch !== null && req.method === "POST") return handleAnswer(req, answerMatch[1] ?? "", server);
    return seg3(input, init);
  };
}

/** seg3 看板快照，只把 claude-coder 改成「等你回答」。 */
function makeCoderWaitingSnapshot(): Segment5BoardEvent {
  const snapshot = makeSeg3BoardSnapshot();
  if (snapshot.kind !== "snapshot") throw new Error("fixture snapshot expected");
  return Segment5BoardEventSchema.parse({
    ...snapshot,
    projects: snapshot.projects.map((project) => ({
      ...project,
      agents: project.agents.map((agent) =>
        agent.id === "m1:t1" ? { ...agent, status: "waiting", waitingKind: "answer", activity: "Ask how to proceed" } : agent),
    })),
  });
}

export interface AskBoard {
  readonly onReload: Mock<() => void>;
  /** 推一条「待答问题有变化」事件（不占序号，跟着快照的 seq），看板随后重新拉问题列表。 */
  readonly pushQuestionsChanged: () => void;
}

/** 已登录看板的整套假环境：网络只经注入给 apiBundle 的假服务器和两个事件流替身。 */
function buildAskBoardProps(
  locale: Locale, server: AskServerState, boardEvents: QueueStream<Segment5BoardEvent>, onReload: () => void,
): BoardAppProps {
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner-856");
  const conversationEvents = new QueueStream<ConversationEvent>();
  return {
    baseUrl: BOARD_ORIGIN, credentialStore, initialLocale: locale, onReload, now: () => Date.now(),
    apiBundle: createBoardApiClient({ baseUrl: BOARD_ORIGIN, getToken: () => credentialStore.read(), fetch: createAskApiFetch(server) }),
    eventStreamAdapter: { subscribeEvents: (...args) => Promise.resolve(boardEvents.toIterable(args[1].signal)) },
    conversationStreamAdapter: { subscribeConversation: (...args) => Promise.resolve(conversationEvents.toIterable(args[1].signal)) },
    locationHistory: { location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } },
  };
}

/** 挂一个已登录的看板（onReload 是替身），问题列表由 server 提供；claude-coder 处在「等你回答」。 */
export function mountAskBoard(locale: Locale, server: AskServerState): AskBoard {
  const boardEvents = new QueueStream<Segment5BoardEvent>();
  const snapshot = makeCoderWaitingSnapshot();
  boardEvents.push(snapshot);
  const onReload = vi.fn<() => void>();
  render(<BoardApp {...buildAskBoardProps(locale, server, boardEvents, onReload)} />);
  const pushQuestionsChanged = (): void => {
    boardEvents.push(Segment5BoardEventSchema.parse({
      kind: "questions_changed", seq: snapshot.seq, serverTime: SERVER_TIME,
      pendingCount: server.questions.length, changeKind: "answered", questionId: null,
    }));
  };
  return { onReload, pushQuestionsChanged };
}

/** 打开 claude-coder 的对话，等提问卡出来。 */
export async function openCoderAskDock(questionId: string): Promise<HTMLElement> {
  const row = await screen.findByTestId(`project-row-${CODER_PROJECT_ID}`);
  const toggle = row.querySelector('[aria-expanded="false"]');
  if (toggle instanceof HTMLElement) fireEvent.click(toggle);
  fireEvent.click(await screen.findByTestId("agent-open-m1:t1"));
  await screen.findByTestId("block-assistant-b-reply");
  return screen.findByTestId(`ask-user-dock-${questionId}`);
}

/** 提问卡里眼下那一题的自由回答框（卡里唯一的文字输入框）。 */
export function getFreeTextBox(questionId: string): HTMLInputElement {
  const box = within(screen.getByTestId(`ask-user-dock-${questionId}`)).getByRole("textbox");
  if (!(box instanceof HTMLInputElement)) throw new Error("free-text box is not an input");
  return box;
}

export function typeFreeText(questionId: string, text: string): void {
  const box = getFreeTextBox(questionId);
  fireEvent.change(box, { target: { value: text } });
  expect(getFreeTextBox(questionId).value).toBe(text);
}

/** 多等一会儿，确认自动刷新确实没发生（不是还没轮到）。 */
export async function expectStillNoReload(onReload: Mock<() => void>): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3_000);
  });
  expect(onReload, "no auto reload while a free-text answer is still unsent").not.toHaveBeenCalled();
}
