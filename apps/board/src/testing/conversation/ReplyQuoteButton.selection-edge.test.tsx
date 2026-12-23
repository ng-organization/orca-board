// @vitest-environment happy-dom
// 选区边界（#1174）。
// 一、拖到段末或三击整段时，WebKit 常把终点规范化到紧挨着的下一个节点开头（只多选了外面 0 个字），起点同理会落在前一个节点末尾：
//    仍算单条 AI 回复里的有效选区；真跨进别的消息照旧不算。边界节点按文档顺序现找，不认私有结构。
// 二、底部引用条和输入框下面那排按钮禁止选字，<textarea> 不能被连带禁选。真浏览器里的计算样式由 board-ios-quote-bar-1174.e2e 守。
import { AgentSummarySchema } from "@orca-board/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it } from "vitest";
import { MessageComposer } from "../../conversation/composer/MessageComposer.tsx";
import { extractReplyQuoteFromSelection } from "../../conversation/messages/quote-selection-dom.ts";
import { findTextNode } from "../../conversation/messages/quote-selection-test-fixture.tsx";
import { ownerBlock, replyBlock, replyElement } from "../../conversation/messages/reply-markdown-test-fixture.tsx";
import { createBoardApiClient } from "../../shared/api/api-client.ts";
import { changeSelection, expectDockedBar, mountReplies, queryBar, queryButton, setRange, setupQuoteTests, type Pointer } from "./reply-quote-touch-test-fixture.tsx";

const A_TAIL = "中英混排 Safari 拖到句尾。";
const B_TAIL = "iOS 拖选整句停在这里。";

setupQuoteTests();

/** 渲染「Owner 提问 → AI 回复 A（两段）→ AI 回复 B → Owner 追问」。 */
function mountConversation(pointer: Pointer = "coarse") {
  const env = mountReplies(pointer, [
    ownerBlock("o-1", "Owner 的提问。"),
    replyBlock("r-a", `首段：**结论。**后文紧跟着写，中间不加空格。\n\n末段：全角标点「按住」、（别挡）；${A_TAIL}`),
    replyBlock("r-b", `第二条回复：${B_TAIL}`),
    ownerBlock("o-2", "Owner 的追问，不在 AI 回复里。"),
  ]);
  const a = replyElement("r-a"), b = replyElement("r-b"), owner = screen.getByTestId("block-owner-o-2");
  return {
    ...env, a, b, owner,
    aFirst: findTextNode(a, "首段："), aLast: findTextNode(a, "末段："), bText: findTextNode(b, "第二条回复"), ownerText: findTextNode(owner, "Owner 的追问"),
  };
}
type Env = ReturnType<typeof mountConversation>;

/** 文档顺序里紧挨着的下一个 / 上一个文字节点。 */
function adjacentText(node: Text, dir: "next" | "previous"): Text {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  walker.currentNode = node;
  const found = dir === "next" ? walker.nextNode() : walker.previousNode();
  if (!(found instanceof Text)) throw new Error(`no ${dir} text node`);
  return found;
}

/** 从 A 末段 / B 正文里的尾句开头，一路选到给定的终点。 */
const fromATail = (env: Env, end: Node, offset: number): void => { setRange(env.aLast, env.aLast.data.indexOf(A_TAIL), end, offset); };
const fromBTail = (env: Env, end: Node, offset: number): void => { setRange(env.bText, env.bText.data.indexOf(B_TAIL), end, offset); };

interface EdgeCase {
  readonly name: string;
  readonly apply: (env: Env) => void;
  /** 应识别出的引用文字；null = 不是单条 AI 回复里的选区。 */
  readonly expected: string | null;
}

const EDGE_CASES: readonly EdgeCase[] = [
  { name: "A 选到句尾，终点落在下一条回复这个块的开头", apply: (env) => { fromATail(env, env.b, 0); }, expected: A_TAIL },
  {
    name: "A 选到句尾，终点落在 A 外面下一个文字节点的开头", expected: A_TAIL,
    apply: (env) => {
      const next = adjacentText(env.aLast, "next");
      expect(env.a.contains(next), "前提：下一个文字节点在回复 A 外面").toBe(false);
      fromATail(env, next, 0);
    },
  },
  { name: "B 选到句尾，终点落在后面 Owner 消息块的开头", apply: (env) => { fromBTail(env, env.owner, 0); }, expected: B_TAIL },
  { name: "B 选到句尾，终点落在气泡外下一个文字节点的开头", apply: (env) => { fromBTail(env, adjacentText(env.bText, "next"), 0); }, expected: B_TAIL },
  {
    name: "从 A 段首选，起点落在前一个文字节点的末尾", expected: "首段：",
    apply: (env) => { const prev = adjacentText(env.aFirst, "previous"); setRange(prev, prev.data.length, env.aFirst, 3); },
  },
  {
    name: "从 A 段首选，起点落在前一个元素的末尾", expected: "首段：",
    apply: (env) => {
      const holder = adjacentText(env.aFirst, "previous").parentElement;
      if (holder === null) throw new Error("previous text has no parent");
      setRange(holder, holder.childNodes.length, env.aFirst, 3);
    },
  },
  { name: "真跨两条回复：终点落进 B 正文第 3 个字", apply: (env) => { fromATail(env, env.bText, 3); }, expected: null },
  { name: "真跨两条回复：起点还带着 A 最后 3 个字", apply: (env) => { setRange(env.aLast, env.aLast.data.length - 3, env.bText, 5); }, expected: null },
  { name: "真跨出回复：终点落进 Owner 消息正文第 3 个字", apply: (env) => { fromBTail(env, env.ownerText, 3); }, expected: null },
];

it.each(EDGE_CASES)("$name", ({ apply, expected }) => {
  const env = mountConversation();
  apply(env);
  const result = extractReplyQuoteFromSelection(document.getSelection(), env.scroller);
  expect(result?.quote ?? null).toEqual(expected === null ? null : { text: expected, fromCode: false });
});

it.each(["coarse", "fine"] as const)("(pointer: %s) 终点落在下一条回复开头的选区照常出引用按钮，点了带入原样文字", (pointer) => {
  const env = mountConversation(pointer);
  changeSelection(() => { fromATail(env, adjacentText(env.aLast, "next"), 0); });
  expect(queryBar() !== null, "触屏出底部引用条，鼠标出浮层").toBe(pointer === "coarse");
  const button = queryButton();
  if (button === null) throw new Error("quote button not shown");
  act(() => { fireEvent.click(button); });
  expect(env.onQuote).toHaveBeenCalledWith({ text: A_TAIL, fromCode: false });
});

/** 自身往上找第一个明确设了 user-select 的（Tailwind select-* 或行内样式），没设过就是默认 auto。 */
function effectiveUserSelect(el: Element): "none" | "text" | "auto" {
  for (let node: Element | null = el; node !== null; node = node.parentElement) {
    const inline = node instanceof HTMLElement ? [node.style.userSelect, node.style.getPropertyValue("-webkit-user-select")] : [];
    if (node.classList.contains("select-none") || inline.includes("none")) return "none";
    if (node.classList.contains("select-text") || node.classList.contains("select-all") || inline.includes("text") || inline.includes("all")) return "text";
  }
  return "auto";
}

it("触屏挂出的底部引用条整条禁止选字，拖近底边时选区不会被吸进去", () => {
  const env = mountConversation();
  changeSelection(() => { fromATail(env, env.aLast, env.aLast.data.length); });
  const button = expectDockedBar(env.scroller, A_TAIL);
  expect(effectiveUserSelect(screen.getByTestId("reply-quote-bar"))).toBe("none");
  expect(effectiveUserSelect(button)).toBe("none");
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

it("输入框下面那排按钮禁止选字，<textarea> 不被连带禁选、照常能输入", () => {
  mountComposer();
  const paste = within(screen.getByTestId("message-composer")).getByRole("button", { name: /粘贴/u });
  const toolbar = commonAncestor(paste, screen.getByTestId("composer-send-button"));
  const textarea = screen.getByTestId<HTMLTextAreaElement>("composer-textarea");
  expect(toolbar.contains(textarea), "前提：找到的是按钮那一排，不含输入框").toBe(false);
  expect(effectiveUserSelect(toolbar)).toBe("none");
  for (const button of within(toolbar).getAllByRole("button")) expect(effectiveUserSelect(button)).toBe("none");

  expect(effectiveUserSelect(textarea), "真机上禁选会点不进、打不了字").not.toBe("none");
  expect(textarea.disabled).toBe(false);
  fireEvent.change(textarea, { target: { value: "追问：**结论。**后文，OK（已确认）" } });
  expect(textarea.value).toBe("追问：**结论。**后文，OK（已确认）");
});
