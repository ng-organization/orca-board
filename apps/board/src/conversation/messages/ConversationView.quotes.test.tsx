// @vitest-environment happy-dom
// 验收测试：#518（引用回复 #471 3/3：接线）标准 1–4。整页渲染看板，只碰外面看得到的东西：
// 屏幕上的按钮和区域（按角色和词典里的字找）、发给后台的请求体。
// 测不了的：
// - 标准 4 的「互不遮挡」和桌面 / 390px 宽各验一次是像素布局，happy-dom 量不了，判单看工人截图；这里只测两者同时在页面上、都能操作。
// - 标准 5（真机走 verify:real、hc read 读回）、标准 6（截图）要真终端和真浏览器，判单看 PR 里贴的原文和截图清单。
// - 标准 7（pnpm run check 全过）判单时直接跑。
import {
  ListQuestionsOutputSchema,
  Segment5BoardEventSchema,
  parseJson,
  type ConversationEvent,
  type PendingQuestion,
  type Segment5BoardEvent,
} from "@orca-board/contract";
import { t } from "@orca-board/i18n";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { BoardApp } from "../../BoardApp.tsx";
import { createBrowserCredentialStore } from "../../pairing/shell/auth.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { QueueStream, createMemoryStorage } from "../../testing/conversation/board-conversation-test-fixture.ts";
import { createFakeSeg5Fetch, type FakeSeg5ServerState } from "../../testing/conversation/board-questions-test-fixture.ts";
import { createOwnerSendClient } from "../composer/owner-send-client.ts";
import { formatQuotedMessage, type ComposerQuote } from "../composer/composer-quote-format.ts";
import type { ConversationStreamAdapter } from "../session/conversation-stream.ts";
import {
  codeTextNode,
  findTextNode,
  fireMouseSelection,
  pressQuoteButton,
  selectSubstring,
  setSelection,
} from "./quote-selection-test-fixture.tsx";

const A1_FIRST = "Alpha first point.";
const A1_SECOND = "Alpha second point.";
const A1_THIRD = "Alpha third point.";
const A1_TEXT = `${A1_FIRST}\n\n${A1_SECOND}\n\n${A1_THIRD}\n\n\`\`\`ts\nif (ready) {\n  run();\n}\n\`\`\``;
const B1_TEXT = "Beta only reply.";
const QUESTION_ID = "q:alpha111111";
const TS = "2026-12-11T10:10:00.000Z";

const QUOTES_REGION_NAME = t("zh-CN", "conversation.composer_quotes_aria");
const REMOVE_QUOTE_NAME = t("zh-CN", "conversation.composer_remove_quote_aria");
// 回复旁浮出的「引用」按钮（#516 已合入的词条）；发话框里的「移除引用」也带「引用」二字，所以按整名找。
const QUOTE_BUTTON_NAMES: ReadonlySet<string> = new Set([
  t("zh-CN", "conversation.quote_selection"),
  t("zh-CN", "conversation.quote_selection_aria"),
]);

const prose = (text: string): ComposerQuote => ({ text, fromCode: false });

interface FakeServer extends FakeSeg5ServerState {
  readonly sendBodies: Array<{ readonly agentId: string; readonly text: string }>;
  /** 依次决定每次发送的结果；用完后默认成功。 */
  sendOutcomes: Array<"ok" | "fail">;
  /** 设了就让下一次发送挂着，直到它 resolve。 */
  holdNextSend: Promise<void> | null;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function conversationOf(agentId: string): unknown {
  const p = agentId === "m1:t1" ? "a" : "b";
  const base = { sessionId: `sess-${p}`, truncated: false, outputId: null };
  return {
    agentId, serverTime: TS, conversationSeq: 1, hasPreviousSessions: false, mode: "conversation",
    sessionId: `sess-${p}`, isCurrentSession: true, olderCursor: null, hasMoreOlder: false,
    blocks: [
      { ...base, id: `${p}-owner`, timestamp: "2026-12-11T10:00:00.000Z", kind: "owner_message", text: "Owner question", imageCount: 0 },
      { ...base, id: `${p}-r1`, timestamp: "2026-12-11T10:01:00.000Z", kind: "assistant_reply", text: p === "a" ? A1_TEXT : B1_TEXT, isError: false },
    ],
  };
}

async function handleSend(server: FakeServer, agentId: string, req: Request): Promise<Response> {
  const body = parseJson(await req.text(), z.looseObject({ text: z.string() }));
  server.sendBodies.push({ agentId, text: body.text });
  const hold = server.holdNextSend;
  server.holdNextSend = null;
  if (hold !== null) await hold;
  if ((server.sendOutcomes.shift() ?? "ok") === "fail") {
    return jsonRes({
      defined: true, status: 503, code: "TERMINAL_NOT_READY", message: "TERMINAL_NOT_READY",
      data: { params: { agentId }, retryable: true, aiHint: "retry_with_backoff" },
    }, 503);
  }
  return jsonRes({ messageId: "msg:001122334455", agentId, deliveryState: "delivered", sentAt: TS, imageCount: 0 });
}

function createFakeFetch(server: FakeServer): typeof globalThis.fetch {
  const questionsFetch = createFakeSeg5Fetch(server);
  return async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const path = decodeURIComponent(new URL(req.url).pathname);
    const m = /^\/api\/agents\/([^/]+)\/(conversation|read|messages)$/u.exec(path);
    const agentId = m?.[1] ?? "";
    if (m?.[2] === "conversation" && req.method === "GET") return jsonRes(conversationOf(agentId));
    if (m?.[2] === "read") return jsonRes({ agentId, readUpToTurn: 1, status: "idle", changed: true });
    if (m?.[2] === "messages" && req.method === "POST") return handleSend(server, agentId, req);
    return questionsFetch(req);
  };
}

function makeSnapshot(): Segment5BoardEvent {
  const agent = (id: string, name: string) => ({
    id, terminalId: id, machineCode: "m1", machineLabel: null, projectId: "repo:1111111111111111", name,
    parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code", status: "idle",
    waitingKind: null, statusSince: "2026-12-11T10:00:00.000Z", activity: null, turnSeq: 1,
  });
  return Segment5BoardEventSchema.parse({
    kind: "snapshot", seq: 1, serverTime: TS, reason: "initial",
    projects: [{
      kind: "remote_repo", id: "repo:1111111111111111", machineCode: null, name: "alpha-web",
      agents: [agent("m1:t1", "claude-alpha"), agent("m1:t2", "claude-beta")],
    }],
  });
}

function makeAlphaQuestion(): PendingQuestion[] {
  return ListQuestionsOutputSchema.parse({
    serverTime: TS, totalCount: 1, groups: [],
    questions: [{
      id: QUESTION_ID, questionNumber: 1, source: "hook", answerableOnBoard: true,
      kind: "approval", agentId: "m1:t1", agentName: "claude-alpha", provider: "claude_code",
      machineCode: "m1", machineLabel: "workbox", projectId: "repo:1111111111111111",
      projectName: "alpha-web", isWorkerRole: false, askedAt: "2026-12-11T10:00:00.000Z",
      approval: { toolName: "Bash", summary: "Alpha task", command: "pnpm alpha", inputPreview: null, suggestions: [] },
    }],
  }).questions.slice();
}

function setupBoard(questions: PendingQuestion[] = []): FakeServer {
  const server: FakeServer = {
    questions, listCalls: 0, answerCalls: [], sendBodies: [], sendOutcomes: [], holdNextSend: null,
  };
  const credentialStore = createBrowserCredentialStore(createMemoryStorage());
  credentialStore.write("tok-owner");
  const boardStream = new QueueStream<Segment5BoardEvent>();
  const convStream = new QueueStream<ConversationEvent>();
  const base = { baseUrl: "http://127.0.0.1:47130", getToken: () => credentialStore.read(), fetch: createFakeFetch(server) };
  const convAdapter: ConversationStreamAdapter = {
    subscribeConversation: (...args) => Promise.resolve(convStream.toIterable(args[1].signal)),
  };
  render(
    <BoardApp
      apiBundle={createBoardApiClient(base)}
      ownerSendClient={createOwnerSendClient(base)}
      eventStreamAdapter={{ subscribeEvents: (...args) => Promise.resolve(boardStream.toIterable(args[1].signal)) }}
      conversationStreamAdapter={convAdapter}
      credentialStore={credentialStore}
      initialLocale="zh-CN"
      now={() => Date.parse(TS)}
      locationHistory={{ location: { pathname: "/", search: "", hash: "" }, history: { replaceState: () => undefined } }}
    />,
  );
  boardStream.push(makeSnapshot());
  return server;
}

type User = ReturnType<typeof userEvent.setup>;

async function openAgent(user: User, agentId: "m1:t1" | "m1:t2"): Promise<void> {
  const list = await screen.findByTestId("sidebar-project-list");
  const toggle = list.querySelector('[data-testid^="project-row-"] [aria-expanded="false"]');
  if (toggle instanceof HTMLElement) await user.click(toggle);
  await user.click(within(list).getByTestId(`agent-open-${agentId}`));
  const [blockId, replyText] = agentId === "m1:t1" ? ["a-r1", A1_FIRST] : ["b-r1", B1_TEXT];
  await waitFor(() => { expect(screen.getByTestId(`block-assistant-${blockId}`).textContent).toContain(replyText); });
}

function pressQuote(): void {
  pressQuoteButton(screen.getByRole("button", { name: (name) => QUOTE_BUTTON_NAMES.has(name) }));
}

/** 在某条 AI 回复正文里选中一段，点「引用」。 */
function quoteProse(blockId: string, sub: string): void {
  const reply = screen.getByTestId(`block-assistant-${blockId}`);
  selectSubstring(findTextNode(reply, sub), sub);
  fireMouseSelection(reply);
  pressQuote();
}

/** 选中第一条 AI 回复里代码块的全部内容，点「引用」。 */
function quoteCode(): void {
  const node = codeTextNode();
  setSelection(node, 0, node, node.data.length);
  fireMouseSelection(node.parentElement ?? document.body);
  pressQuote();
}

const queryRegion = (): HTMLElement | null => screen.queryByRole("region", { name: QUOTES_REGION_NAME });
const region = (): HTMLElement => screen.getByRole("region", { name: QUOTES_REGION_NAME });
const removeButtons = (): HTMLElement[] => within(region()).getAllByRole("button", { name: REMOVE_QUOTE_NAME });

async function expectQuoteCount(n: number): Promise<void> {
  await waitFor(() => { expect(removeButtons()).toHaveLength(n); });
}

async function typeAndSend(user: User, text: string): Promise<void> {
  await user.type(screen.getByTestId("composer-textarea"), text);
  await user.click(screen.getByTestId("composer-send-button"));
}

let user: User;

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  user = userEvent.setup({ advanceTimers: (ms) => { vi.advanceTimersByTime(ms); } });
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  globalThis.localStorage.removeItem("orca-board.expanded-projects");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("标准1：选中一段→点「引用」出预览；再引用第二段两段按先后排；删掉第一段只剩第二段；补话发出 text 等于 formatQuotedMessage([第二段], 补的话)；成功后预览清空", async () => {
  const server = setupBoard();
  await openAgent(user, "m1:t1");
  expect(queryRegion()).toBeNull();

  quoteProse("a-r1", A1_FIRST);
  await expectQuoteCount(1);
  expect(within(region()).getByText(A1_FIRST)).toBeTruthy();

  quoteCode();
  await expectQuoteCount(2);
  const content = region().textContent;
  expect(content.indexOf(A1_FIRST)).toBeGreaterThanOrEqual(0);
  expect(content.indexOf("if (ready) {")).toBeGreaterThan(content.indexOf(A1_FIRST));

  await user.click(removeButtons()[0] ?? document.body);
  await expectQuoteCount(1);
  expect(region().textContent).not.toContain(A1_FIRST);
  expect(region().textContent).toContain("if (ready) {");

  await typeAndSend(user, "Please explain");
  await waitFor(() => { expect(server.sendBodies).toHaveLength(1); });
  const second: ComposerQuote = { text: "if (ready) {\n  run();\n}", fromCode: true };
  expect(server.sendBodies[0]).toEqual({ agentId: "m1:t1", text: formatQuotedMessage([second], "Please explain") });
  await waitFor(() => { expect(queryRegion()).toBeNull(); });
});

it("标准2：引用跟着当前这个 AI——切到另一个 AI 看不到前一个的引用，切回来没发出去的引用还在", async () => {
  setupBoard();
  await openAgent(user, "m1:t1");
  quoteProse("a-r1", A1_FIRST);
  await expectQuoteCount(1);

  await openAgent(user, "m1:t2");
  expect(queryRegion()).toBeNull();
  quoteProse("b-r1", B1_TEXT);
  await expectQuoteCount(1);
  expect(within(region()).getByText(B1_TEXT)).toBeTruthy();
  expect(region().textContent).not.toContain(A1_FIRST);

  await openAgent(user, "m1:t1");
  await expectQuoteCount(1);
  expect(within(region()).getByText(A1_FIRST)).toBeTruthy();
  expect(region().textContent).not.toContain(B1_TEXT);

  await openAgent(user, "m1:t2");
  await expectQuoteCount(1);
  expect(within(region()).getByText(B1_TEXT)).toBeTruthy();
});

it("标准3：发送失败时引用还在，之后重发成功才清空", async () => {
  const server = setupBoard();
  server.sendOutcomes = ["fail"];
  await openAgent(user, "m1:t1");
  quoteProse("a-r1", A1_FIRST);
  await expectQuoteCount(1);

  await typeAndSend(user, "Why?");
  await waitFor(() => { expect(server.sendBodies).toHaveLength(1); });
  expect(server.sendBodies[0]?.text).toBe(formatQuotedMessage([prose(A1_FIRST)], "Why?"));
  // 失败回来后（发送按钮重新可用），引用还在。
  await waitFor(() => { expect(screen.getByTestId("composer-send-button").hasAttribute("disabled")).toBe(false); });
  expect(removeButtons()).toHaveLength(1);
  expect(within(region()).getByText(A1_FIRST)).toBeTruthy();

  await user.click(screen.getByTestId("composer-send-button"));
  await waitFor(() => { expect(server.sendBodies).toHaveLength(2); });
  expect(server.sendBodies[1]?.text).toBe(formatQuotedMessage([prose(A1_FIRST)], "Why?"));
  await waitFor(() => { expect(queryRegion()).toBeNull(); });
});

it("标准3：发送进行中又引用了新的一段，发送成功后只去掉已发出的那几段，新加的那段还在", async () => {
  const server = setupBoard();
  await openAgent(user, "m1:t1");
  quoteProse("a-r1", A1_FIRST);
  quoteProse("a-r1", A1_SECOND);
  await expectQuoteCount(2);

  let release: () => void = () => undefined;
  server.holdNextSend = new Promise<void>((resolve) => {
    release = resolve;
  });
  await typeAndSend(user, "Both of these");
  await waitFor(() => { expect(server.sendBodies).toHaveLength(1); });
  quoteProse("a-r1", A1_THIRD);
  await waitFor(() => { expect(region().textContent).toContain(A1_THIRD); });

  await act(async () => {
    release();
    await Promise.resolve();
  });
  expect(server.sendBodies[0]?.text).toBe(formatQuotedMessage([prose(A1_FIRST), prose(A1_SECOND)], "Both of these"));
  await waitFor(() => { expect(region().textContent).not.toContain(A1_FIRST); });
  expect(region().textContent).not.toContain(A1_SECOND);
  expect(within(region()).getByText(A1_THIRD)).toBeTruthy();
  expect(removeButtons()).toHaveLength(1);
});

it("标准4：等你回答的问题卡片和引用预览同时在页面上，两边都能操作（遮挡和 390px 宽看截图）", async () => {
  const server = setupBoard(makeAlphaQuestion());
  await openAgent(user, "m1:t1");
  const allow = await screen.findByTestId(`question-allow-once-${QUESTION_ID}`);

  quoteProse("a-r1", A1_FIRST);
  quoteProse("a-r1", A1_SECOND);
  await expectQuoteCount(2);
  expect(screen.getByTestId(`approval-dock-${QUESTION_ID}`)).toBeTruthy();

  // 引用预览能操作：删掉一段，问题卡片还在。
  await user.click(removeButtons()[0] ?? document.body);
  await expectQuoteCount(1);
  expect(screen.getByTestId(`question-allow-once-${QUESTION_ID}`)).toBeTruthy();

  // 问题卡片能操作：回答，引用预览还在。
  expect(allow.hasAttribute("disabled")).toBe(false);
  await user.click(screen.getByTestId(`question-allow-once-${QUESTION_ID}`));
  await waitFor(() => { expect(server.answerCalls.map((call) => call.questionId)).toEqual([QUESTION_ID]); });
  expect(within(region()).getByText(A1_SECOND)).toBeTruthy();
});
