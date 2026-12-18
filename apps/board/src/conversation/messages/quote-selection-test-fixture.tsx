// 验收测试：#516 共用夹具。渲染对话列表、造选区、模拟鼠标与触屏的选中和按下按钮。
// 只碰外面看得到的东西：屏幕上的按钮（按角色和词典里的字找）、onQuote 拿到的参数。
import { AgentIdSchema, GetConversationOutputSchema } from "@orca-board/contract";
import { enMessages, zhCnMessages, type Locale } from "@orca-board/i18n";
import { act, fireEvent, render, screen, type RenderResult } from "@testing-library/react";
import type { Mock } from "vitest";
import { vi } from "vitest";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { createConversationStore } from "../session/conversation-store.ts";
import { ConversationMessageList } from "./ConversationMessageList.tsx";

export interface QuoteArg {
  readonly text: string;
  readonly fromCode: boolean;
}

const CODE_BODY = "\n  if (ready) {\n    run();\n  }\n\n";
const REPLY_1_TEXT = `Intro   line here.\n\`\`\`ts\n${CODE_BODY}\`\`\`\nOutro words.`;
const REPLY_2_TEXT = "Second reply body.";
export const OWNER_TEXT = "Owner asks something";
export const TOOL_SUMMARY = "src/app.ts";

function dictionaryValues(messages: Readonly<Record<string, unknown>>): ReadonlySet<string> {
  return new Set(Object.values(messages).filter((v): v is string => typeof v === "string"));
}
export const ZH_VALUES = dictionaryValues(zhCnMessages);
export const EN_VALUES = dictionaryValues(enMessages);

function makeSnapshot() {
  const store = createConversationStore();
  store.applyInitialPage(GetConversationOutputSchema.parse({
    agentId: "m1:t1", serverTime: "2026-12-11T10:10:00.000Z", conversationSeq: 1,
    hasPreviousSessions: false, mode: "conversation", sessionId: "sess-1", isCurrentSession: true,
    blocks: [
      { id: "b-owner", sessionId: "sess-1", timestamp: "2026-12-11T10:00:00.000Z", kind: "owner_message", text: OWNER_TEXT, imageCount: 0, truncated: false, outputId: null },
      {
        id: "b-tool", sessionId: "sess-1", timestamp: "2026-12-11T10:01:00.000Z", kind: "tool_call",
        toolCallId: "tc-1", toolName: "Edit", status: "succeeded", summary: TOOL_SUMMARY,
        inputPreview: '{"path":"src/app.ts"}', inputTruncated: false, inputOutputId: null,
        fileDiff: null, outputPreview: "tool output preview", outputTruncated: false, outputTotalBytes: 19, outputId: null,
      },
      { id: "b-r1", sessionId: "sess-1", timestamp: "2026-12-11T10:02:00.000Z", kind: "assistant_reply", text: REPLY_1_TEXT, isError: false, truncated: false, outputId: null },
      { id: "b-r2", sessionId: "sess-1", timestamp: "2026-12-11T10:03:00.000Z", kind: "assistant_reply", text: REPLY_2_TEXT, isError: false, truncated: false, outputId: null },
    ],
    olderCursor: null, hasMoreOlder: false,
  }));
  return store.getSnapshot();
}

export function renderList(
  options: { readonly locale?: Locale; readonly withQuote?: boolean } = {},
): RenderResult & { readonly onQuote: Mock<(quote: QuoteArg) => void> } {
  const onQuote = vi.fn<(quote: QuoteArg) => void>();
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130",
    getToken: () => "tok-owner",
    fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  const quoteProps = options.withQuote === false ? {} : { onQuote };
  const utils = render(
    <ConversationMessageList
      locale={options.locale ?? "zh-CN"} apiBundle={apiBundle} agentId={AgentIdSchema.parse("m1:t1")}
      snapshot={makeSnapshot()} forceScrollBottomNonce={0}
      onLoadOlder={() => undefined}
      onOpenSession={() => undefined} onOpenTerminalFallback={() => undefined}
      onUnauthorized={() => undefined} onVersionMismatch={() => undefined}
      {...quoteProps}
    />,
  );
  return { onQuote, ...utils };
}

// ---- 选区 ----

export function findTextNode(container: HTMLElement, includes: string): Text {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    if (node instanceof Text && node.data.includes(includes)) return node;
  }
  throw new Error(`text node containing ${JSON.stringify(includes)} not found`);
}

export function codeTextNode(): Text {
  const pre = document.querySelector("pre.message-code-block");
  if (!(pre instanceof HTMLElement)) throw new Error("pre.message-code-block not rendered");
  return findTextNode(pre, "run();");
}

export function setSelection(startNode: Node, startOffset: number, endNode: Node, endOffset: number): void {
  const sel = document.getSelection();
  if (sel === null) throw new Error("no selection object");
  sel.removeAllRanges();
  const range = document.createRange();
  range.setStart(startNode, startOffset);
  range.setEnd(endNode, endOffset);
  sel.addRange(range);
}

export function selectSubstring(node: Text, sub: string): void {
  const start = node.data.indexOf(sub);
  if (start < 0) throw new Error(`substring ${JSON.stringify(sub)} not in node`);
  setSelection(node, start, node, start + sub.length);
}

/** 让防抖等计时跑完。 */
export function settle(): void {
  act(() => {
    vi.advanceTimersByTime(1500);
  });
}

function notifySelectionChange(): void {
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
  });
}

/** 触屏长按选中：只有 selectionchange，没有 mouseup。 */
export function fireTouchSelectionChange(): void {
  notifySelectionChange();
  settle();
}

/** 鼠标拖选：selectionchange 加 mouseup。 */
export function fireMouseSelection(target: Element): void {
  notifySelectionChange();
  fireEvent.mouseUp(target);
  settle();
}

export function clearSelectionAndNotify(): void {
  act(() => {
    document.getSelection()?.removeAllRanges();
  });
  notifySelectionChange();
  settle();
}

export function queryQuoteButton(locale: Locale = "zh-CN"): HTMLElement | null {
  const values = locale === "zh-CN" ? ZH_VALUES : EN_VALUES;
  const codeBlockAria =
    locale === "zh-CN"
      ? zhCnMessages["conversation.quote_code_block_aria"]
      : enMessages["conversation.quote_code_block_aria"];
  const pattern = locale === "zh-CN" ? /引用/u : /quote/iu;
  return screen.queryByRole("button", {
    name: (name) => name !== codeBlockAria && values.has(name) && pattern.test(name),
  });
}

export function getQuoteButton(locale: Locale = "zh-CN"): HTMLElement {
  const btn = queryQuoteButton(locale);
  if (btn === null) throw new Error("quote button not shown");
  return btn;
}

/**
 * 按真实浏览器的规矩按下按钮再点：pointerdown / mousedown 没拦默认行为时，
 * 浏览器会先把选区清掉（并发 selectionchange），然后才是 click。
 * 标准5要求「按下按钮不会先把选区清掉」，所以按下时没拦住清选区的，按钮会跟着消失、拿不到文字。
 */
export function pressQuoteButton(btn: HTMLElement): void {
  const preserved = !fireEvent.pointerDown(btn) || !fireEvent.mouseDown(btn);
  if (!preserved) {
    act(() => {
      document.getSelection()?.removeAllRanges();
    });
    notifySelectionChange();
    // 按下到松手之间，防抖等计时都有机会跑完（真机按一下要几十到上百毫秒，不赌计时长短）。
    settle();
  }
  fireEvent.pointerUp(btn);
  fireEvent.mouseUp(btn);
  fireEvent.click(btn);
  settle();
}

/** 已经在第一条 AI 回复正文里选中「line here.」并出了按钮。 */
export function showButtonInReply(locale: Locale = "zh-CN"): HTMLElement {
  const reply = screen.getByTestId("block-assistant-b-r1");
  selectSubstring(findTextNode(reply, "line here."), "line here.");
  fireMouseSelection(reply);
  return getQuoteButton(locale);
}
