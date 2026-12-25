// 验收测试：#870 共用夹具。渲染贴底的对话列表、按真浏览器的规矩模拟滚动区几何、按设备手势造选区、点「有新消息」胶囊。
// 只碰外面看得到的东西：滚动区的 scrollTop、按词典文字找到的「有新消息」按钮、document 的选区。
// 滚动区：scrollTop 夹在 [0, scrollHeight - clientHeight]，值真变了才补发一次 scroll 事件；内容先长高再提交渲染。
import {
  AgentIdSchema,
  AgentSummarySchema,
  ConversationEventSchema,
  GetConversationOutputSchema,
} from "@orca-board/contract";
import { zhCnMessages } from "@orca-board/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { vi } from "vitest";
import { ConversationMessageList } from "../../conversation/messages/ConversationMessageList.tsx";
import { findTextNode, setSelection } from "../../conversation/messages/quote-selection-test-fixture.tsx";
import { createConversationStore } from "../../conversation/session/conversation-store.ts";
import { createBoardApiClient } from "../../shared/api/api-client.ts";

export type Pointer = "coarse" | "fine";
export type AgentStatus = "working" | "idle";
export type TriggerKey = "append" | "stream" | "working";

export interface ConversationScrollView {
  readonly scroller: HTMLElement;
  /** 把计时（含 requestAnimationFrame）往前推一段，并补发真浏览器会发的 scroll 事件。 */
  readonly settle: () => void;
  /** 触发一次：AI 追加新消息、流式更新同一条消息，或 agent 在 working / idle 之间切换；内容都先长高 growPx（默认 GROWTH_PX）。 */
  readonly run: (trigger: TriggerKey, growPx?: number) => void;
  /** 用户主动发送：forceScrollBottomNonce 递增，内容先长高 GROWTH_PX。 */
  readonly forceScrollBottom: () => void;
  readonly userScrollTo: (top: number) => void;
  /** 可视区高度变了（键盘收起、输入框变矮）：只把超出新底边的 scrollTop 压回去；scroll 事件要等下一次 settle 才补发。 */
  readonly resizeViewport: (px: number) => void;
  /** 内容变矮（收起、撤掉重复气泡）：高度减少、scrollTop 压到新底边，并带一处 DOM 改动；scroll 事件同样等下一次 settle。 */
  readonly shrinkContent: (px: number) => void;
  /** 内容悄悄长高：带一处 DOM 改动但没有内容更新通知，也不发 scroll。 */
  readonly growSilently: (px: number) => void;
  readonly bottomTop: () => number;
}

export interface SelectionPick {
  readonly label: string;
  readonly startNode: string;
  readonly startText: string;
  readonly endNode: string;
  readonly endText: string;
  readonly expected: string;
}

const SCROLL_HEIGHT_PX = 600;
const CLIENT_HEIGHT_PX = 400;
export const AT_BOTTOM_SCROLL_TOP_PX = SCROLL_HEIGHT_PX - CLIENT_HEIGHT_PX;
export const GROWTH_PX = 48;
const SETTLE_MS = 1000;
const PILL_NAME = zhCnMessages["conversation.jump_to_latest"];
const MEDIA_MATCHES: Readonly<Record<Pointer, readonly string[]>> = {
  coarse: ["(pointer: coarse)", "(any-pointer: coarse)", "(hover: none)"],
  fine: ["(pointer: fine)", "(any-pointer: fine)", "(hover: hover)"],
};
const AGENT_ID = AgentIdSchema.parse("m1:t1");
const noop = (): void => undefined;

export function mockPointer(pointer: Pointer): void {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => ({
      matches: MEDIA_MATCHES[pointer].includes(query),
      media: query,
      onchange: null,
      addEventListener: noop,
      removeEventListener: noop,
      addListener: noop,
      removeListener: noop,
      dispatchEvent: () => false,
    }),
  });
}

function makeAgent(status: AgentStatus) {
  return AgentSummarySchema.parse({
    id: "m1:t1", terminalId: "m1:t1", machineCode: "m1", machineLabel: "box", projectId: "repo:1111111111111111",
    name: "worker", parentTerminalId: null, roleLabel: null, groupLabel: null, provider: "claude_code",
    status, waitingKind: null, statusSince: "2026-12-20T08:00:00.000Z", activity: "pnpm test", turnSeq: 1,
  });
}

function replyBlock(id: string, text: string, timestamp: string) {
  return { id, sessionId: "sess-870", timestamp, kind: "assistant_reply" as const, text, isError: false, truncated: false, outputId: null };
}

function streamedText(seq: number): string {
  return `Streaming reply part one. ${"more tokens, ".repeat(seq)}`;
}

function liveEvent(seq: number, trigger: "append" | "stream") {
  const base = { seq, serverTime: "2026-12-20T08:00:10.000Z", agentId: "m1:t1", sessionId: "sess-870" };
  return ConversationEventSchema.parse(
    trigger === "append"
      ? { ...base, kind: "conversation_blocks_appended", blocks: [replyBlock(`b-next-${String(seq)}`, `Appended reply ${String(seq)}`, "2026-12-20T08:00:10.000Z")] }
      : { ...base, kind: "conversation_block_updated", block: replyBlock("b-live", streamedText(seq), "2026-12-20T08:00:03.000Z") },
  );
}

function createSeededStore(replyText: string) {
  const store = createConversationStore();
  store.applyInitialPage(GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-20T08:00:05.000Z", conversationSeq: 1, hasPreviousSessions: false,
    mode: "conversation", sessionId: "sess-870", isCurrentSession: true, olderCursor: null, hasMoreOlder: false,
    blocks: [
      { id: "b-owner", sessionId: "sess-870", timestamp: "2026-12-20T08:00:00.000Z", kind: "owner_message", text: "Please summarize", imageCount: 0, truncated: false, outputId: null },
      replyBlock("b-r1", replyText, "2026-12-20T08:00:02.000Z"),
      replyBlock("b-live", streamedText(0), "2026-12-20T08:00:03.000Z"),
    ],
  }));
  return store;
}

/** 按真浏览器的规矩接管滚动区几何：scrollTop 夹在可滚范围内，值真变了才记一次待发的 scroll 事件。 */
function installScrollModel(el: HTMLElement) {
  const m = { scrollHeight: SCROLL_HEIGHT_PX, clientHeight: CLIENT_HEIGHT_PX, top: 0, pending: false };
  const maxTop = (): number => Math.max(0, m.scrollHeight - m.clientHeight);
  const setTop = (value: number): void => {
    const next = Math.min(Math.max(0, value), maxTop());
    if (next !== m.top) {
      m.top = next;
      m.pending = true;
    }
  };
  Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => m.scrollHeight });
  Object.defineProperty(el, "clientHeight", { configurable: true, get: () => m.clientHeight });
  Object.defineProperty(el, "scrollTop", { configurable: true, get: () => m.top, set: setTop });
  Object.defineProperty(el, "scrollTo", {
    configurable: true,
    value: (arg?: ScrollToOptions | number, y?: number) => {
      const top = typeof arg === "number" ? y : arg?.top;
      if (top !== undefined) setTop(top);
    },
  });
  const flushScroll = (): void => {
    for (let i = 0; i < 5 && m.pending; i += 1) {
      m.pending = false;
      fireEvent.scroll(el);
    }
  };
  const resize = (px: number): void => { m.clientHeight = px; setTop(m.top); };
  const shrink = (px: number): void => {
    m.scrollHeight -= px;
    setTop(m.top);
    el.firstElementChild?.setAttribute("data-shrunk-px", String(px));
  };
  const growSilently = (px: number): void => {
    m.scrollHeight += px;
    el.firstElementChild?.setAttribute("data-silent-grow-px", String(px));
  };
  return { grow: (px: number) => { m.scrollHeight += px; }, growSilently, shrink, resize, flushScroll, bottomTop: maxTop };
}

/**
 * 渲染对话列表：第一条 AI 回复（block-assistant-b-r1）正文是 replyText，滚动区外另有一段 outsideText（outside-para）；
 * 量成 600 高内容、400 高可视，并停在最底下（贴底）。需要先 vi.useFakeTimers()。
 */
export function mountConversation(options: {
  readonly initialStatus: AgentStatus;
  readonly replyText: string;
  readonly outsideText: string;
}): ConversationScrollView {
  const store = createSeededStore(options.replyText);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-870",
    fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  const live = { status: options.initialStatus, nonce: 0, seq: 1 };
  const view = () => (
    <QueryClientProvider client={queryClient}>
      <p data-testid="outside-para" />
      <ConversationMessageList
        locale="zh-CN" apiBundle={apiBundle} agentId={AGENT_ID} agent={makeAgent(live.status)}
        referenceNowMs={Date.parse("2026-12-20T08:00:15.000Z")}
        snapshot={store.getSnapshot()} forceScrollBottomNonce={live.nonce}
        onLoadOlder={noop} onOpenSession={noop} onOpenTerminalFallback={noop}
        onUnauthorized={noop} onVersionMismatch={noop}
      />
    </QueryClientProvider>
  );
  const { rerender } = render(view());
  screen.getByTestId("outside-para").textContent = options.outsideText;
  const scroller = screen.getByTestId("conversation-scroll");
  const model = installScrollModel(scroller);
  const settle = (): void => {
    for (let i = 0; i < 3; i += 1) {
      act(() => { vi.advanceTimersByTime(SETTLE_MS); });
      model.flushScroll();
    }
  };
  const commit = (growPx: number): void => { model.grow(growPx); rerender(view()); settle(); };
  scroller.scrollTop = model.bottomTop();
  settle();
  const run = (trigger: TriggerKey, growPx = GROWTH_PX): void => {
    if (trigger === "working") {
      live.status = live.status === "working" ? "idle" : "working";
    } else {
      live.seq += 1;
      store.applyEvent(liveEvent(live.seq, trigger));
    }
    commit(growPx);
  };
  const forceScrollBottom = (): void => { live.nonce += 1; commit(GROWTH_PX); };
  const userScrollTo = (top: number): void => { scroller.scrollTop = top; settle(); };
  return { scroller, settle, run, forceScrollBottom, userScrollTo, resizeViewport: model.resize, shrinkContent: model.shrink, growSilently: model.growSilently, bottomTop: model.bottomTop };
}

export function selectionChanged(change: () => void): void {
  act(() => {
    change();
    document.dispatchEvent(new Event("selectionchange"));
  });
}

/** 按设备的手势在第一条 AI 回复里选字：触屏是长按（touch），电脑是鼠标拖选。 */
export function selectInReply(pointer: Pointer, pick: SelectionPick): void {
  const reply = screen.getByTestId("block-assistant-b-r1");
  const start = findTextNode(reply, pick.startNode);
  const end = findTextNode(reply, pick.endNode);
  const at = { clientX: 60, clientY: 120 };
  if (pointer === "coarse") fireEvent.touchStart(reply, { touches: [at], changedTouches: [at] });
  else fireEvent.mouseDown(reply, at);
  selectionChanged(() => {
    setSelection(start, start.data.indexOf(pick.startText), end, end.data.lastIndexOf(pick.endText) + pick.endText.length);
  });
  if (pointer === "coarse") fireEvent.touchEnd(reply, { changedTouches: [at] });
  else fireEvent.mouseUp(reply, at);
}

export function clearSelection(): void {
  document.getSelection()?.removeAllRanges();
}

export function queryPill(): HTMLElement | null {
  return screen.queryByRole("button", { name: PILL_NAME });
}

/** 点「有新消息」胶囊：触屏先 touch / pointer(touch)，电脑先 pointer(mouse)，再补鼠标事件和 click。 */
export function tapPill(pointer: Pointer): void {
  const pill = screen.getByRole("button", { name: PILL_NAME });
  const at = { clientX: 195, clientY: 600 };
  if (pointer === "coarse") {
    fireEvent.touchStart(pill, { touches: [at], changedTouches: [at] });
    fireEvent.pointerDown(pill, { pointerType: "touch", ...at });
    fireEvent.touchEnd(pill, { changedTouches: [at] });
    fireEvent.pointerUp(pill, { pointerType: "touch", ...at });
  } else {
    fireEvent.pointerDown(pill, { pointerType: "mouse", ...at });
    fireEvent.pointerUp(pill, { pointerType: "mouse", ...at });
  }
  fireEvent.mouseDown(pill, at);
  fireEvent.mouseUp(pill, at);
  fireEvent.click(pill, at);
}
