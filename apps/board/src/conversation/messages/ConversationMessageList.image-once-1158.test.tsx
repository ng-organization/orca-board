// @vitest-environment happy-dom
import {
  AgentIdSchema,
  AgentSummarySchema,
  ConversationEventSchema,
  GetConversationOutputSchema,
  OutboundMessageIdSchema,
} from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createConversationStore, type ConversationStore } from "../session/conversation-store.ts";
import { ConversationMessageList } from "./ConversationMessageList.tsx";

// #1158 验收测试（页面端：真对话 store + 真消息列表组件）：带图片的消息在对话页只显示一条。
// 看板发出一条话后先留一个本地「已送达」气泡，等对话记录里认出同一条再合并掉。
// 记录块按现在服务端读出的样子喂：服务端没认出来，所以块上没有发送编号，页面端得自己认。
// - Claude Code：记录里的文字多了 `[Image #N]` 占位（编号在一个会话里累加，第二条带两张图是 #2、#3），块上 imageCount 是真实图片数。
// - agy：记录正文只剩文字（图片放在单独的 media 字段、去外层标签后看不到路径），块上 imageCount 是 0。
// - 两种到达顺序都要对：AI 那边写记录比看板拿到发送结果还早（发送还没返回，记录块已推到页面），或者反过来。
// 标准 2：对不上时（记录晚到 / 格式变了），已送达的本地气泡也按发送时间排在之后那条 AI 回复前面，不能沉到 AI 回复后面。
// 只数对话区里含这句话的 <article> 气泡，不认气泡来自哪份数据，也不看内部 testid。

afterEach(cleanup);

type Provider = "claude_code" | "agy";
type Arrival = "record_before_send_result" | "send_result_before_record";

const AGENT_ID = "m1:t1";
const SESSION_ID = "sess-1158";
const BASE_MS = Date.parse("2026-12-21T08:00:00.000Z");

const iso = (ms: number): string => new Date(ms).toISOString();

function makeAgent(provider: Provider) {
  return AgentSummarySchema.parse({
    id: AGENT_ID, terminalId: AGENT_ID, machineCode: "m1", machineLabel: null,
    projectId: "repo:1111111111111111", name: "image-1158", parentTerminalId: null,
    roleLabel: null, groupLabel: null, provider, status: "idle",
    waitingKind: null, statusSince: iso(BASE_MS), activity: null, turnSeq: 1,
  });
}

function ownerBlock(id: string, text: string, imageCount: number, tsMs: number) {
  return {
    id, sessionId: SESSION_ID, timestamp: iso(tsMs), kind: "owner_message" as const,
    text, imageCount, truncated: false, outputId: null,
  };
}

function replyBlock(id: string, text: string, tsMs: number) {
  return {
    id, sessionId: SESSION_ID, timestamp: iso(tsMs), kind: "assistant_reply" as const,
    text, isError: false, truncated: false, outputId: null,
  };
}

const INITIAL_REPLY = "AI 初始任务已就绪";

function startConversation(): ConversationStore {
  const store = createConversationStore();
  store.applyInitialPage(GetConversationOutputSchema.parse({
    agentId: AGENT_ID, serverTime: iso(BASE_MS + 2_000), conversationSeq: 1, hasPreviousSessions: false,
    mode: "conversation", sessionId: SESSION_ID, isCurrentSession: true,
    blocks: [ownerBlock("u0", "初始任务说明", 0, BASE_MS), replyBlock("a0", INITIAL_REPLY, BASE_MS + 1_000)],
    olderCursor: null, hasMoreOlder: false, queuedMessages: [],
  }));
  return store;
}

let seq = 1;
function appendBlocks(store: ConversationStore, blocks: readonly unknown[]): void {
  seq += 1;
  const status = store.applyEvent(ConversationEventSchema.parse({
    kind: "conversation_blocks_appended", seq, serverTime: iso(BASE_MS + seq * 1_000),
    agentId: AGENT_ID, sessionId: SESSION_ID, blocks,
  }));
  expect(status, "推送事件按顺序应用").toBe("applied");
}

function freshStore(): ConversationStore {
  seq = 1;
  return startConversation();
}

/** 各家 AI 程序把「文字 + N 张图」写进记录后，服务端读出来的那条记录块的文字和图片数。 */
function recordedOwner(provider: Provider, text: string, firstImageNo: number, images: number): { readonly text: string; readonly imageCount: number } {
  if (provider === "agy") return { text, imageCount: 0 };
  const tags = [...Array(images).keys()].map((i) => `[Image #${String(firstImageNo + i)}]`);
  return { text: `${tags.join(" ")} ${text}`, imageCount: images };
}

interface SentImageMessage {
  readonly messageId: string;
  readonly text: string;
  readonly images: number;
  readonly firstImageNo: number;
  readonly reply: string;
  readonly sentAtMs: number;
}

/** 走一遍「发出 → 记录块到达 → AI 回复」：发送结果和记录块谁先到由 arrival 定。 */
function sendImageMessage(store: ConversationStore, provider: Provider, arrival: Arrival, msg: SentImageMessage): void {
  const recorded = recordedOwner(provider, msg.text, msg.firstImageNo, msg.images);
  // AI 那边写记录的时刻在发送调用返回之前一点（服务端在发送返回后才定 sentAt）。
  const record = ownerBlock(`u-${msg.messageId}`, recorded.text, recorded.imageCount, msg.sentAtMs - 300);
  const recordSent = (): void => {
    store.recordOutboundMessage({
      messageId: OutboundMessageIdSchema.parse(msg.messageId), text: msg.text, imageCount: msg.images,
      sentAt: iso(msg.sentAtMs), deliveryState: "delivered", deliveryTracking: "tracked",
    });
  };
  if (arrival === "record_before_send_result") {
    appendBlocks(store, [record]);
    recordSent();
  } else {
    recordSent();
    appendBlocks(store, [record]);
  }
  appendBlocks(store, [replyBlock(`a-${msg.messageId}`, msg.reply, msg.sentAtMs + 3_000)]);
}

function renderList(store: ConversationStore, provider: Provider): void {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-1158",
    fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  const noop = (): void => undefined;
  render(
    <QueryClientProvider client={queryClient}>
      <ConversationMessageList
        locale="zh-CN" apiBundle={apiBundle} agentId={AgentIdSchema.parse(AGENT_ID)} agent={makeAgent(provider)}
        referenceNowMs={BASE_MS + 600_000} snapshot={store.getSnapshot()} forceScrollBottomNonce={0}
        onLoadOlder={noop} onOpenSession={noop} onOpenTerminalFallback={noop}
        onUnauthorized={noop} onVersionMismatch={noop}
      />
    </QueryClientProvider>,
  );
}

const norm = (s: string | null): string => (s ?? "").replace(/\s+/gu, " ").trim();

function articlesContaining(needle: string): readonly HTMLElement[] {
  const blocks = screen.getByTestId("conversation-blocks");
  return Array.from(blocks.querySelectorAll("article")).filter((el) => norm(el.textContent).includes(needle));
}

function isBefore(a: Node, b: Node): boolean {
  return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

function onlyArticle(needle: string, label: string): HTMLElement {
  const found = articlesContaining(needle);
  expect(found.length, `${label}：对话里只显示 1 个气泡（实际 ${String(found.length)} 个）`).toBe(1);
  const el = found[0];
  if (el === undefined) throw new Error(`${label}: missing bubble`);
  return el;
}

const PROVIDERS: readonly Provider[] = ["claude_code", "agy"];
const ARRIVALS: readonly Arrival[] = ["record_before_send_result", "send_result_before_record"];

describe.each(PROVIDERS)("[标准1] %s：文字 + 1 张、2 张图片各只显示一条", (provider) => {
  it.each(ARRIVALS)("到达顺序 %s：两条带图消息 AI 回复后都只剩 1 个气泡，且排在各自的 AI 回复前面", (arrival) => {
    const store = freshStore();
    const one: SentImageMessage = {
      messageId: "msg:115800000001", text: "请看这张截图 IMG1158_ONE", images: 1, firstImageNo: 1,
      reply: "收到一张图 REPLY1158_ONE", sentAtMs: BASE_MS + 60_000,
    };
    const two: SentImageMessage = {
      messageId: "msg:115800000002", text: "两张图对比一下 IMG1158_TWO", images: 2, firstImageNo: 2,
      reply: "收到两张图 REPLY1158_TWO", sentAtMs: BASE_MS + 120_000,
    };
    sendImageMessage(store, provider, arrival, one);
    sendImageMessage(store, provider, arrival, two);
    renderList(store, provider);

    const label = `${provider} / ${arrival}`;
    const oneBubble = onlyArticle("IMG1158_ONE", `${label} 文字 + 1 张图`);
    const twoBubble = onlyArticle("IMG1158_TWO", `${label} 文字 + 2 张图`);
    const oneReply = onlyArticle("REPLY1158_ONE", `${label} 第一条 AI 回复`);
    const twoReply = onlyArticle("REPLY1158_TWO", `${label} 第二条 AI 回复`);
    expect(isBefore(oneBubble, oneReply), `${label}：1 张图那条排在它的 AI 回复前面`).toBe(true);
    expect(isBefore(oneReply, twoBubble), `${label}：2 张图那条排在第一条 AI 回复后面`).toBe(true);
    expect(isBefore(twoBubble, twoReply), `${label}：2 张图那条排在它的 AI 回复前面`).toBe(true);
    expect(norm(screen.getByTestId("conversation-blocks").textContent), `${label}：不再出现「已送达」的本地气泡`).not.toContain("已送达");
  });
});

describe("[标准2] 对不上时本地气泡也不能排到 AI 回复后面", () => {
  it.each(PROVIDERS)("%s：记录还没到、AI 回复先出现，已送达的带图气泡仍按发送时间排在这条 AI 回复前面", (provider) => {
    const store = freshStore();
    const sentAtMs = BASE_MS + 60_000;
    store.recordOutboundMessage({
      messageId: OutboundMessageIdSchema.parse("msg:115800000011"), text: "记录晚到的这条 LATE1158", imageCount: 1,
      sentAt: iso(sentAtMs), deliveryState: "delivered", deliveryTracking: "tracked",
    });
    appendBlocks(store, [replyBlock("a-late", "AI 先回了一句 REPLY1158_LATE", sentAtMs + 3_000)]);
    renderList(store, provider);

    const bubble = onlyArticle("LATE1158", `${provider} 记录晚到`);
    const before = onlyArticle(INITIAL_REPLY, `${provider} 发送前的 AI 回复`);
    const after = onlyArticle("REPLY1158_LATE", `${provider} 发送后的 AI 回复`);
    expect(isBefore(before, bubble), "发送前那条 AI 回复仍在本地气泡前面").toBe(true);
    expect(isBefore(bubble, after), "本地气泡排在发送后出现的 AI 回复前面，不沉到底").toBe(true);
  });

  it("Claude Code：记录格式变了认不出（文字被收成 [Pasted text …]），本地气泡若还在，也排在之后的 AI 回复前面", () => {
    const store = freshStore();
    const sentAtMs = BASE_MS + 60_000;
    store.recordOutboundMessage({
      messageId: OutboundMessageIdSchema.parse("msg:115800000021"), text: "格式变了的这条 SHAPE1158\n第二行\n第三行\n第四行\n第五行", imageCount: 1,
      sentAt: iso(sentAtMs), deliveryState: "delivered", deliveryTracking: "tracked",
    });
    appendBlocks(store, [ownerBlock("u-shape", "[Image #1] [Pasted text #1 +4 lines]", 1, sentAtMs - 300)]);
    appendBlocks(store, [replyBlock("a-shape", "收到 REPLY1158_SHAPE", sentAtMs + 3_000)]);
    renderList(store, "claude_code");

    const reply = onlyArticle("REPLY1158_SHAPE", "格式变了之后的 AI 回复");
    for (const bubble of articlesContaining("SHAPE1158")) {
      expect(isBefore(bubble, reply), "认不出的本地气泡不能排到 AI 回复后面").toBe(true);
    }
  });
});
