// @vitest-environment happy-dom
// 验收测试：#1174 标准2。
// 一、段末零字符越界：拖到段落末尾或三击整段时，WebKit 常把选区终点规范化到紧挨着的下一个节点开头（endOffset === 0，
//    实际只选中外面 0 个字），起点同理会落在前一个节点末尾（startOffset === 节点长度）。这类选区仍算单条 AI 回复里的有效选区；
//    真正跨进下一条消息（终点在下一条里 endOffset > 0、或起点在上一条里还带着字）照旧不算。
//    回复走真实的对话列表和 Markdown 排版；边界节点按文档顺序现找（下一个 / 上一个文字节点、下一个块），不认私有结构。
// 二、底部防吸选：底部引用条（reply-quote-bar）和输入框卡片下面那排按钮禁止选字（Tailwind select-none 或行内 user-select: none，
//    自身或祖先设了都算），输入框 <textarea> 本身不能被连带禁选、照常能输入。真浏览器里的计算样式见
//    apps/server/src/testing/board-ios-quote-bar-1174.e2e.test.ts。
import { AgentSummarySchema } from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MessageComposer } from "../../conversation/composer/MessageComposer.tsx";
import { findTextNode } from "../../conversation/messages/quote-selection-test-fixture.tsx";
import { extractReplyQuoteFromSelection } from "../../conversation/messages/quote-selection-dom.ts";
import { ownerBlock, renderConversation, replyBlock, replyElement } from "../../conversation/messages/reply-markdown-test-fixture.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";

const A_ID = "r-1174-a", B_ID = "r-1174-b", O1_ID = "o-1174-1", O2_ID = "o-1174-2";
const A_FIRST = "首段：**结论。**后文紧跟着写，中间不加空格。";
const A_LAST = "末段：全角标点「按住」、（别挡）；中英混排 Safari 拖到句尾。";
const B_TEXT = "第二条回复：iOS 拖选整句停在这里。";
const O2_TEXT = "Owner 的追问，不在 AI 回复里。";
const DEBOUNCE_PASSED_MS = 200;

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (originalMatchMedia !== undefined) Object.defineProperty(window, "matchMedia", originalMatchMedia);
});

function setPointer(kind: "coarse" | "fine"): void {
  const wanted = `(pointer: ${kind})`;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (media: string) => ({ media, matches: media === wanted, addEventListener: () => undefined, removeEventListener: () => undefined }),
  });
}

/** 渲染「Owner 提问 → AI 回复 A（两段）→ AI 回复 B → Owner 追问」。 */
function mountConversation() {
  const { onQuote } = renderConversation([
    ownerBlock(O1_ID, "Owner 的提问。"),
    replyBlock(A_ID, `${A_FIRST}\n\n${A_LAST}`),
    replyBlock(B_ID, B_TEXT),
    ownerBlock(O2_ID, O2_TEXT),
  ]);
  return { a: replyElement(A_ID), b: replyElement(B_ID), o2: screen.getByTestId(`block-owner-${O2_ID}`), scroller: screen.getByTestId("conversation-scroll"), onQuote };
}

/** 文档顺序里紧挨着的下一个 / 上一个文字节点。 */
function adjacentText(node: Text, dir: "next" | "previous"): Text {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  walker.currentNode = node;
  const found = dir === "next" ? walker.nextNode() : walker.previousNode();
  if (!(found instanceof Text)) throw new Error(`no ${dir} text node`);
  return found;
}

function select(startNode: Node, startOffset: number, endNode: Node, endOffset: number): void {
  const sel = document.getSelection();
  if (sel === null) throw new Error("no selection object");
  sel.setBaseAndExtent(startNode, startOffset, endNode, endOffset);
}

type Env = ReturnType<typeof mountConversation>;

interface EdgeCase {
  readonly name: string;
  readonly apply: (env: Env) => void;
  /** 应识别出的引用文字；null = 不是单条 AI 回复里的选区。 */
  readonly expected: string | null;
}

const lastOfA = (env: Env): Text => findTextNode(env.a, "末段：");
const tailOfA = (env: Env): number => lastOfA(env).data.indexOf("中英混排");
const A_TAIL = "中英混排 Safari 拖到句尾。";
const B_TAIL = "iOS 拖选整句停在这里。";

const EDGE_CASES: readonly EdgeCase[] = [
  {
    name: "A 末段拖到句尾，终点规范化到紧挨着的下一条回复 B 这个块的开头（元素，endOffset 0）",
    apply: (env) => { select(lastOfA(env), tailOfA(env), env.b, 0); }, expected: A_TAIL,
  },
  {
    name: "A 末段拖到句尾，终点规范化到文档顺序里下一个文字节点开头（落在 A 外面，endOffset 0）",
    apply: (env) => {
      const next = adjacentText(lastOfA(env), "next");
      expect(env.a.contains(next), "前提：下一个文字节点在回复 A 外面").toBe(false);
      select(lastOfA(env), tailOfA(env), next, 0);
    },
    expected: A_TAIL,
  },
  {
    name: "B 拖到句尾，终点规范化到气泡外后继的 Owner 消息块开头（元素，endOffset 0）",
    apply: (env) => { const node = findTextNode(env.b, "第二条回复"); select(node, node.data.indexOf("iOS"), env.o2, 0); }, expected: B_TAIL,
  },
  {
    name: "B 拖到句尾，终点规范化到气泡外后继的下一个文字节点开头（endOffset 0）",
    apply: (env) => { const node = findTextNode(env.b, "第二条回复"); select(node, node.data.indexOf("iOS"), adjacentText(node, "next"), 0); }, expected: B_TAIL,
  },
  {
    name: "A 首段从段首拖，起点规范化到正文前一个文字节点末尾（startOffset === 节点长度）",
    apply: (env) => {
      const first = findTextNode(env.a, "首段：");
      const prev = adjacentText(first, "previous");
      select(prev, prev.data.length, first, 3);
    },
    expected: "首段：",
  },
  {
    name: "A 首段从段首拖，起点规范化到包着前一个文字节点的元素末尾（startOffset === 子节点数）",
    apply: (env) => {
      const first = findTextNode(env.a, "首段：");
      const holder = adjacentText(first, "previous").parentElement;
      if (holder === null) throw new Error("previous text has no parent");
      select(holder, holder.childNodes.length, first, 3);
    },
    expected: "首段：",
  },
  {
    name: "真跨两条回复：终点落进 B 正文第 3 个字（endOffset > 0）",
    apply: (env) => { select(lastOfA(env), tailOfA(env), findTextNode(env.b, "第二条回复"), 3); }, expected: null,
  },
  {
    name: "真跨两条回复：起点在 A 末段还带着最后 3 个字，终点在 B 正文里",
    apply: (env) => { const last = lastOfA(env); select(last, last.data.length - 3, findTextNode(env.b, "第二条回复"), 5); }, expected: null,
  },
  {
    name: "跨出回复：终点落进后面 Owner 消息正文第 3 个字",
    apply: (env) => { const node = findTextNode(env.b, "第二条回复"); select(node, node.data.indexOf("iOS"), findTextNode(env.o2, "Owner 的追问"), 3); }, expected: null,
  },
];

it.each(EDGE_CASES)("#1174 标准2 $name", ({ apply, expected }) => {
  const env = mountConversation();
  apply(env);
  const result = extractReplyQuoteFromSelection(document.getSelection(), env.scroller);
  const message = expected === null ? "不是单条 AI 回复里的选区，不该识别出引用" : "只多选了外面 0 个字，仍是单条 AI 回复里的有效选区";
  expect(result?.quote ?? null, message).toEqual(expected === null ? null : { text: expected, fromCode: false });
});

it.each(["coarse", "fine"] as const)("#1174 标准2 (pointer: %s) 不按手指把 A 末段选到句尾、终点规范化到下一条回复开头（endOffset 0），过了防抖照常出引用按钮，点了带入原样文字", (pointer) => {
  vi.useFakeTimers();
  setPointer(pointer);
  const env = mountConversation();
  act(() => { select(lastOfA(env), tailOfA(env), adjacentText(lastOfA(env), "next"), 0); document.dispatchEvent(new Event("selectionchange")); });
  if (pointer === "fine") fireEvent.mouseUp(env.a);
  act(() => { vi.advanceTimersByTime(DEBOUNCE_PASSED_MS); });
  const button = screen.queryByTestId("reply-quote-button");
  expect(button, "段末 endOffset 0 的选区也该出引用按钮").not.toBeNull();
  if (button === null) return;
  expect(screen.queryByTestId("reply-quote-bar") !== null, "触屏出底部引用条，鼠标照旧是浮层").toBe(pointer === "coarse");
  act(() => {
    fireEvent.pointerDown(button);
    fireEvent.mouseDown(button);
    fireEvent.pointerUp(button);
    fireEvent.mouseUp(button);
    fireEvent.click(button);
  });
  expect(env.onQuote).toHaveBeenCalledWith({ text: A_TAIL, fromCode: false });
});

// ---- 底部防吸选 ----

type UserSelect = "none" | "text" | "auto";

/** 自身往上找第一个明确设了 user-select 的（Tailwind select-* 或行内样式），没设过就是默认 auto。 */
function effectiveUserSelect(el: Element): UserSelect {
  for (let node: Element | null = el; node !== null; node = node.parentElement) {
    const inline = node instanceof HTMLElement ? [node.style.userSelect, node.style.getPropertyValue("-webkit-user-select")] : [];
    if (node.classList.contains("select-none") || inline.includes("none")) return "none";
    if (node.classList.contains("select-text") || node.classList.contains("select-all") || inline.includes("text") || inline.includes("all")) return "text";
  }
  return "auto";
}

it("#1174 标准2 触屏选中后挂出的底部引用条整条禁止选字（拖近底边时选区不会被吸进引用条）", () => {
  vi.useFakeTimers();
  setPointer("coarse");
  const env = mountConversation();
  act(() => { select(lastOfA(env), tailOfA(env), lastOfA(env), lastOfA(env).data.length); document.dispatchEvent(new Event("selectionchange")); });
  act(() => { vi.advanceTimersByTime(DEBOUNCE_PASSED_MS); });
  const bar = screen.getByTestId("reply-quote-bar");
  expect(effectiveUserSelect(bar), "reply-quote-bar 容器应 select-none").toBe("none");
  expect(effectiveUserSelect(within(bar).getByRole("button"))).toBe("none");
});

const agent = AgentSummarySchema.parse({
  status: "idle", provider: "claude_code", id: "m1:t9", terminalId: "m1:t9", machineCode: "m1", machineLabel: null, name: "edge-ai",
  projectId: "repo:2222222222222222", parentTerminalId: null, roleLabel: null, groupLabel: null, waitingKind: null,
  statusSince: "2026-12-22T08:00:00.000Z", activity: null, turnSeq: 1,
});

function mountComposer(): void {
  const apiBundle = createBoardApiClient({
    baseUrl: "http://127.0.0.1:47130", getToken: () => "tok-1174",
    fetch: () => Promise.resolve(new Response("Not Found", { status: 404 })),
  });
  const noop = (): void => undefined;
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })}>
      <MessageComposer locale="zh-CN" apiBundle={apiBundle} agent={agent} viewingPreviousSession={false} quotes={[]}
        onRemoveQuote={noop} onQuotesSent={noop} onBackToCurrentSession={noop} onOpenTerminalFallback={noop}
        onMessageSent={noop} onUnauthorized={noop} onVersionMismatch={noop} />
    </QueryClientProvider>,
  );
}

/** 两个元素最近的共同祖先。 */
function commonAncestor(a: HTMLElement, b: HTMLElement): HTMLElement {
  for (let node: HTMLElement | null = a; node !== null; node = node.parentElement) if (node.contains(b)) return node;
  throw new Error("no common ancestor");
}

it("#1174 标准2 输入框卡片下面那排按钮（粘贴、加附件、发送）禁止选字，<textarea> 不被连带禁选、照常能输入", () => {
  mountComposer();
  const composer = screen.getByTestId("message-composer");
  const paste = within(composer).getByRole("button", { name: /粘贴/u });
  const send = screen.getByTestId("composer-send-button");
  const toolbar = commonAncestor(paste, send);
  const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
  expect(toolbar.contains(textarea), "前提：找到的是按钮那一排，不含输入框").toBe(false);
  expect(effectiveUserSelect(toolbar), "按钮那一排应 select-none").toBe("none");
  for (const button of within(toolbar).getAllByRole("button")) expect(effectiveUserSelect(button)).toBe("none");

  expect(effectiveUserSelect(textarea), "<textarea> 不能被连带禁止选字（真机上会点不进、打不了字）").not.toBe("none");
  expect(textarea.disabled).toBe(false);
  fireEvent.change(textarea, { target: { value: "追问：**结论。**后文，OK（已确认）" } });
  expect(textarea.value).toBe("追问：**结论。**后文，OK（已确认）");
});
