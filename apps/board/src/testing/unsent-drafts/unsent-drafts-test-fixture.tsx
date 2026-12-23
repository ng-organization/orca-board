// 验收测试共用夹具：没发出去的东西（输入框里的字和图、答题卡填了一半的、正在重试的消息）跟着谁走。
// 整页看板和三个 AI 用 composer-draft-test-fixture；这里加：两种视图（电脑鼠标点，手机手指点）、会断线 / 会压住不回的发消息接口、
// 传图接口、401 退出和再登录、翻历史会话。只碰页面上看得到的东西和服务器收到的请求。
import {
  parseJson,
  type AgentId,
  type AskUserQuestionItem,
  type PendingQuestion,
} from "@orca-board/contract";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { expect, vi } from "vitest";
import { z } from "zod";
import { tapWithFinger } from "../board-shell/foreground-version-update-test-fixture.tsx";
import {
  CODER_ID,
  VIEWPORTS,
  findComposerTextarea,
  makeAskCard,
  mountDraftBoard,
  openAgent,
  setViewport,
  type AgentRoster,
  type DraftBoard,
} from "../conversation/composer-draft-test-fixture.tsx";

type View = (typeof VIEWPORTS)[number];
const originalMatchMedia: unknown = Reflect.get(window, "matchMedia");
/** 手机上成立的媒体查询。只设触屏、不设宽度，量到的还是电脑画法。 */
const PHONE_QUERIES: ReadonlySet<string> = new Set(["(pointer: coarse)", "(hover: none)", "(max-width: 767px)"]);
const SENT_AT = "2026-12-20T10:12:00.000Z";
const SEND_BODY = z.object({ text: z.string(), messageId: z.string(), expectedStatus: z.string(), imageIds: z.array(z.string()).optional() });

interface SentMessage {
  readonly agentId: string;
  readonly messageId: string;
  readonly text: string;
  readonly imageIds: readonly string[];
}

/** 发消息接口此刻怎么回：up 收下；down 回「终端没准备好」（看板会重试）；gone 回「这个 AI 不在了」（重试也没用）。 */
type SendLink = "up" | "down" | "gone";

interface SendServer {
  link: SendLink;
  /** 看板发来的每一次请求。 */
  readonly attempts: SentMessage[];
  /** 真正送到 AI 手里的；同一个 messageId 再来不会重复送，跟真后台一样。 */
  readonly delivered: SentMessage[];
  /** 从现在起的请求先压住不回，直到调用返回的函数。 */
  readonly hold: () => () => void;
  /** 从现在起待答问题接口回 401。 */
  signedOut: boolean;
}

export interface UnsentBoard extends DraftBoard {
  readonly sends: SendServer;
  readonly press: (el: HTMLElement) => void;
  readonly open: (agentId: AgentId) => Promise<void>;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function errorBody(status: number, code: string, data: Record<string, unknown>): Response {
  return json({ defined: true, status, code, message: code, data }, status);
}

/** 真的 fetch 被取消时会立刻报错，不等服务器回；服务器那边照样干完。 */
async function rejectOnAbort(signal: AbortSignal): Promise<never> {
  if (!signal.aborted) await new Promise((resolve) => { signal.addEventListener("abort", resolve, { once: true }); });
  throw new DOMException("aborted", "AbortError");
}

function createSendServer() {
  let gate: Promise<void> = Promise.resolve();
  const sends: SendServer = {
    link: "up", attempts: [], delivered: [], signedOut: false,
    hold: () => {
      let open = (): void => undefined;
      gate = new Promise((resolve) => { open = resolve; });
      return () => { open(); };
    },
  };
  /** 跟真后台一样核对 expectedStatus：看板以为的状态跟此刻的对不上就不收。 */
  const receive = async (req: Request, agentId: string, roster: AgentRoster): Promise<Response> => {
    const body = parseJson(await req.text(), SEND_BODY);
    const message: SentMessage = { agentId, messageId: body.messageId, text: body.text, imageIds: body.imageIds ?? [] };
    sends.attempts.push(message);
    await gate;
    if (sends.link === "down") return errorBody(503, "TERMINAL_NOT_READY", { params: { agentId }, retryable: true, aiHint: "retry_with_backoff" });
    const status = roster.find((agent) => agent.id === agentId)?.status;
    if (sends.link === "gone" || status === undefined) return errorBody(404, "AGENT_NOT_FOUND", { params: { agentId }, retryable: false, aiHint: "verify_agent_id" });
    if (status !== body.expectedStatus) {
      return errorBody(409, "AGENT_STATUS_NOT_SENDABLE", {
        params: { agentId, currentStatus: status, expectedStatus: body.expectedStatus }, retryable: false, aiHint: "wait_for_sendable_status",
      });
    }
    if (!sends.delivered.some((item) => item.messageId === message.messageId)) sends.delivered.push(message);
    return json({ messageId: message.messageId, agentId, deliveryState: "delivered", deliveryTracking: "tracked", sentAt: SENT_AT, imageCount: message.imageIds.length });
  };
  return { sends, receive };
}

/** 对话接口：已经送到的消息排在原来的内容后面，跟真后台从对话记录里读出来的一样。 */
async function appendDelivered(base: Promise<Response>, agentId: string, delivered: readonly SentMessage[]): Promise<Response> {
  const page = parseJson(await (await base).text(), z.looseObject({ blocks: z.array(z.unknown()), sessionId: z.string().nullable() }));
  const own = delivered.filter((message) => message.agentId === agentId).map((message, index) => ({
    id: `owner-${String(index)}`, sessionId: page.sessionId, timestamp: SENT_AT, kind: "owner_message", text: message.text,
    imageCount: message.imageIds.length, truncated: false, outputId: null, deliveryState: "delivered", outboundMessageId: message.messageId,
  }));
  return json({ ...page, blocks: [...page.blocks, ...own] });
}

const TOKEN_REPLY = {
  token: "tok-owner-again", tokenType: "Bearer", identity: { kind: "owner" }, expiresAt: null,
  device: { id: "dev:0194b8c2a1f04e7b", name: "Board", pairedAt: SENT_AT, lastUsedAt: SENT_AT },
};

function wrapWithSends(server: ReturnType<typeof createSendServer>, base: typeof globalThis.fetch, roster: AgentRoster): typeof globalThis.fetch {
  const { sends, receive } = server;
  return (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    const [, agentId = "", action = ""] = /^\/api\/agents\/([^/]+)\/(messages|conversation)$/u.exec(path) ?? [];
    if (action === "messages") return Promise.race([receive(req, agentId, roster), rejectOnAbort(init?.signal ?? req.signal)]);
    if (action === "conversation" && agentId === CODER_ID && !url.search.includes("sessionId")) return appendDelivered(base(req), agentId, sends.delivered);
    if (path === "/api/pairing/exchange") { sends.signedOut = false; return Promise.resolve(json(TOKEN_REPLY)); }
    if (path === "/api/questions" && sends.signedOut) return Promise.resolve(errorBody(401, "UNAUTHORIZED", { params: {}, retryable: false, aiHint: "reauthenticate" }));
    return base(req, init);
  };
}

function matchPhoneMedia(query: string): MediaQueryList {
  return Object.assign(new EventTarget(), {
    matches: PHONE_QUERIES.has(query), media: query, onchange: null, addListener: () => undefined, removeListener: () => undefined,
  });
}

/** 换成这种视图：电脑只改窗口大小；手机把宽度、触屏、媒体查询都换成手机的。 */
export function enterView(view: View): void {
  setViewport(view);
  if (view.name === "phone") Object.defineProperty(window, "matchMedia", { configurable: true, value: matchPhoneMedia });
}

export function leaveView(): void {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
}

/** 挂看板，不打开任何 AI。 */
export function mountUnsentBoard(view: View): UnsentBoard {
  const server = createSendServer();
  const board = mountDraftBoard((base, roster) => wrapWithSends(server, base, roster));
  const press = view.name === "phone" ? tapWithFinger : (el: HTMLElement): void => { fireEvent.click(el); };
  return { ...board, sends: server.sends, press, open: (agentId) => openAgent(agentId, press) };
}

export async function typeInComposer(text: string): Promise<void> {
  const box = await findComposerTextarea();
  fireEvent.change(box, { target: { value: text } });
  expect(box.value).toBe(text);
}

export async function readComposer(): Promise<string> {
  return (await findComposerTextarea()).value;
}

/** 选一张图，等它传完（小条上从「上传中」换成文件名）。 */
export async function attachImage(name: string): Promise<void> {
  const file = new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });
  fireEvent.change(await screen.findByTestId("composer-image-input"), { target: { files: [file] } });
  await waitFor(() => { expect(screen.getByTestId("composer-image-strip").textContent).toContain(name); });
}

export async function pressSend(board: UnsentBoard): Promise<void> {
  const send = await screen.findByTestId("composer-send-button");
  await waitFor(() => { expect(send.hasAttribute("disabled")).toBe(false); });
  board.press(send);
}

/** 让看板的重试计时往前走这么久（测试文件要先换成假计时器）。 */
export async function letRetriesRun(ms: number): Promise<void> {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

/** 两道题的答题卡：第一题单选，第二题多选，都能自由回答。 */
export function makeTwoStepCard(id: string, askedAt?: string): PendingQuestion {
  const items: AskUserQuestionItem[] = [
    { header: "Plan", question: "Ship this change now?", multiSelect: false, allowFreeText: true, options: [{ label: "Now" }, { label: "Later" }] },
    { header: "Parts", question: "Which parts should change?", multiSelect: true, allowFreeText: true, options: [{ label: "Board" }, { label: "Server" }] },
  ];
  return { ...makeAskCard(id, false, askedAt), askUser: { items } };
}

/** 同一个题号、别的都不变，只换第一题的题面。 */
export function withFirstQuestion(card: PendingQuestion, question: string): PendingQuestion {
  const items = (card.askUser?.items ?? []).map((item, index) => (index === 0 ? { ...item, question } : item));
  return { ...card, askUser: { items } };
}

/** 某道题的卡此刻填成什么样：翻到第几题、勾着哪几项、自由回答里的字。 */
export interface AskCardState {
  readonly step: string;
  readonly picked: readonly string[];
  readonly freeText: string;
}

export function getAskCard(questionId: string): AskCardState {
  const card = within(screen.getByTestId(`ask-user-dock-${questionId}`));
  const box = card.queryByRole("textbox");
  const options = card.getAllByTestId(new RegExp(`^ask-option-${questionId}-`, "u"));
  return {
    step: /^\D*(\d+)/u.exec(screen.getByTestId(`ask-user-dock-${questionId}`).textContent)?.[1] ?? "",
    picked: options.filter((option) => option.dataset["selected"] === "true").map((option) => option.textContent),
    freeText: box instanceof HTMLInputElement ? box.value : "",
  };
}

/** 等这道题的卡露出来，再读它填成什么样。 */
export async function readAskCard(questionId: string): Promise<AskCardState> {
  await screen.findByTestId(`ask-user-dock-${questionId}`);
  return getAskCard(questionId);
}

export function typeInAskCard(questionId: string, text: string): void {
  fireEvent.change(within(screen.getByTestId(`ask-user-dock-${questionId}`)).getByRole("textbox"), { target: { value: text } });
}

/** 从右上角菜单打开历史会话列表，点进上一段会话，等它出来。 */
export async function openPreviousSession(board: UnsentBoard): Promise<void> {
  fireEvent.click(await screen.findByTestId("conversation-menu-trigger"));
  fireEvent.click(await screen.findByTestId("conversation-menu-sessions"));
  board.press(await screen.findByTestId("session-item-sess-old"));
  await screen.findByTestId("block-assistant-old-1");
}

export async function backToCurrentSession(board: UnsentBoard): Promise<void> {
  board.press(await screen.findByTestId("back-to-current-session-button"));
  await screen.findByTestId("block-assistant-b-reply");
}

/** 登录失效：下一次拉待答问题回 401，看板退到配对页。 */
export async function signOut(board: UnsentBoard): Promise<void> {
  board.sends.signedOut = true;
  act(() => { board.pushQuestionsChanged(); });
  await screen.findByTestId("auth-required");
}

/** 用短码重新登录，点「进入看板」，等列表出来。 */
export async function signInAgain(board: UnsentBoard): Promise<void> {
  const codeBox = within(screen.getByTestId("auth-required")).getAllByRole("textbox")[0];
  if (codeBox === undefined) throw new Error("short code box missing");
  fireEvent.change(codeBox, { target: { value: "W4HS-9K2M" } });
  const form = codeBox.closest("form");
  if (form === null) throw new Error("pairing form missing");
  fireEvent.submit(form);
  board.press(await screen.findByTestId("auth-pair-enter-board"));
  await screen.findByTestId(/^(sidebar-)?project-list$/u);
}

