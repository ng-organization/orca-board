// @vitest-environment happy-dom
// 验收测试：#516（引用回复 #471 2/3：AI 回复里选中文字浮出「引用」按钮）标准 1–3。
// 标准 4–6 见 ConversationMessageList.quote-dismiss.test.tsx；测不了的部分写在那个文件末尾。
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  OWNER_TEXT,
  TOOL_SUMMARY,
  codeTextNode,
  findTextNode,
  fireMouseSelection,
  getQuoteButton,
  pressQuoteButton,
  queryQuoteButton,
  renderList,
  selectSubstring,
  setSelection,
} from "./quote-selection-test-fixture.tsx";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---- 标准 1 ----

it("标准1：AI 回复正文里选中文字出「引用」按钮，点了 onQuote 拿到去掉首尾空白的文字且 fromCode=false，之后选区清掉、按钮消失", () => {
  const { onQuote } = renderList();
  const reply = screen.getByTestId("block-assistant-b-r1");
  expect(queryQuoteButton()).toBeNull();

  const node = findTextNode(reply, "line here.");
  selectSubstring(node, "   line here.");
  fireMouseSelection(reply);

  pressQuoteButton(getQuoteButton());

  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text: "line here.", fromCode: false });
  expect(document.getSelection()?.toString()).toBe("");
  expect(queryQuoteButton()).toBeNull();
});

it("标准1：选区起止在同一条 AI 回复内、跨正文和代码块时也出按钮，fromCode=false", () => {
  const { onQuote } = renderList();
  const reply = screen.getByTestId("block-assistant-b-r1");
  const intro = findTextNode(reply, "Intro");
  const outro = findTextNode(reply, "Outro");
  setSelection(intro, 0, outro, outro.data.indexOf("Outro") + "Outro".length);
  fireMouseSelection(reply);

  pressQuoteButton(getQuoteButton());
  expect(onQuote).toHaveBeenCalledTimes(1);
  const quote = onQuote.mock.calls[0]?.[0];
  expect(quote?.fromCode).toBe(false);
  expect(quote?.text.startsWith("Intro")).toBe(true);
  expect(quote?.text.endsWith("Outro")).toBe(true);
});

it("标准1（做什么一节）：对话列表没传 onQuote 时不出按钮", () => {
  renderList({ withQuote: false });
  const reply = screen.getByTestId("block-assistant-b-r1");
  selectSubstring(findTextNode(reply, "line here."), "line here.");
  fireMouseSelection(reply);
  expect(queryQuoteButton()).toBeNull();
});

// ---- 标准 2 ----

it("标准2：选区全在代码块里时 fromCode=true，保留换行和缩进，只去掉首尾空行", () => {
  const { onQuote } = renderList();
  const node = codeTextNode();
  setSelection(node, 0, node, node.data.length);
  fireMouseSelection(node.parentElement ?? document.body);

  pressQuoteButton(getQuoteButton());
  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({ text: "  if (ready) {\n    run();\n  }", fromCode: true });
});

it("标准2：代码块里选中间几行，缩进原样保留", () => {
  const { onQuote } = renderList();
  const node = codeTextNode();
  selectSubstring(node, "    run();\n  }");
  fireMouseSelection(node.parentElement ?? document.body);

  pressQuoteButton(getQuoteButton());
  expect(onQuote).toHaveBeenCalledWith({ text: "    run();\n  }", fromCode: true });
});

// ---- 标准 3 ----

it("标准3：选区跨两条 AI 回复时不出按钮", () => {
  renderList();
  const r1 = screen.getByTestId("block-assistant-b-r1");
  const r2 = screen.getByTestId("block-assistant-b-r2");
  setSelection(findTextNode(r1, "Outro"), 0, findTextNode(r2, "Second"), "Second".length);
  fireMouseSelection(r2);
  expect(queryQuoteButton()).toBeNull();
});

it("标准3：选区从交办人消息拉到 AI 回复（跨消息）时不出按钮", () => {
  renderList();
  const owner = screen.getByTestId("block-owner-b-owner");
  const r2 = screen.getByTestId("block-assistant-b-r2");
  setSelection(findTextNode(owner, OWNER_TEXT), 0, findTextNode(r2, "Second"), "Second".length);
  fireMouseSelection(r2);
  expect(queryQuoteButton()).toBeNull();
});

it("标准3：选区在交办人自己的消息里时不出按钮", () => {
  renderList();
  const owner = screen.getByTestId("block-owner-b-owner");
  selectSubstring(findTextNode(owner, OWNER_TEXT), "asks something");
  fireMouseSelection(owner);
  expect(queryQuoteButton()).toBeNull();
});

it("标准3：选区在工具卡片里时不出按钮", () => {
  renderList();
  const slot = document.querySelector('[data-block-id="b-tool"]');
  if (!(slot instanceof HTMLElement)) throw new Error("tool slot missing");
  selectSubstring(findTextNode(slot, TOOL_SUMMARY), TOOL_SUMMARY);
  fireMouseSelection(slot);
  expect(queryQuoteButton()).toBeNull();
});

it("标准3：AI 回复里只选中空白时不出按钮", () => {
  renderList();
  const reply = screen.getByTestId("block-assistant-b-r1");
  selectSubstring(findTextNode(reply, "Intro   line"), "   ");
  fireMouseSelection(reply);
  expect(queryQuoteButton()).toBeNull();
});

it("标准3：代码块里只选中空行时不出按钮", () => {
  renderList();
  const node = codeTextNode();
  setSelection(node, node.data.lastIndexOf("}") + 1, node, node.data.length);
  fireMouseSelection(node.parentElement ?? document.body);
  expect(queryQuoteButton()).toBeNull();
});

it("#655 U19：代码块右上角点击「引用」直接把整块去首尾空行的代码传入 onQuote（fromCode=true）", () => {
  const { onQuote } = renderList();
  const codeQuoteBtn = screen.getByTestId("code-block-quote-button");
  fireEvent.click(codeQuoteBtn);
  expect(onQuote).toHaveBeenCalledTimes(1);
  expect(onQuote).toHaveBeenCalledWith({
    text: "  if (ready) {\n    run();\n  }",
    fromCode: true,
  });
});
