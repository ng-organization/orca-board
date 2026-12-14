// @vitest-environment happy-dom
// 验收测试：#488（看对话：AI 回复里的 Markdown 排版）标准 8：排过版的回复里选中引用照常能用。
// 「现有引用相关测试不改弱、全过」靠判单时核对这些文件的哈希并跑一遍：
// ConversationMessageList.quote.test.tsx、ConversationMessageList.quote-dismiss.test.tsx、
// ConversationView.quotes.test.tsx、ReplyQuoteButton.position.test.tsx、quote-selection-test-fixture.tsx。
// 选区和按按钮沿用 #516 的共用夹具（按真实浏览器的规矩模拟鼠标选中、按下按钮）。
import { cleanup } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  findTextNode,
  fireMouseSelection,
  getQuoteButton,
  pressQuoteButton,
  queryQuoteButton,
  selectSubstring,
  setSelection,
} from "./quote-selection-test-fixture.tsx";
import { renderConversation, replyBlock, replyElement } from "./reply-markdown-test-fixture.tsx";

const FORMATTED_REPLY = [
  "开头文字 **粗体词语** 结尾文字",
  "- 第一项内容\n- 第二项内容",
  "> 引用块里的话",
  "```sh\n  echo  hi\n    done\n```",
  "收尾段落",
].join("\n\n");

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function renderFormatted(): { readonly reply: HTMLElement; readonly onQuote: ReturnType<typeof renderConversation>["onQuote"] } {
  const { onQuote } = renderConversation([replyBlock("r-md", FORMATTED_REPLY), replyBlock("r-after", "另一条回复")]);
  return { reply: replyElement("r-md"), onQuote };
}

function onlyQuote(onQuote: ReturnType<typeof renderConversation>["onQuote"]): { readonly text: string; readonly fromCode: boolean } {
  expect(onQuote).toHaveBeenCalledTimes(1);
  const quote = onQuote.mock.calls[0]?.[0];
  if (quote === undefined) throw new Error("onQuote called without a quote");
  return quote;
}

it("标准8：在粗体那一段里选中（从普通字跨进粗体），出引用按钮，引用出来的是看到的文字（不带 `**`）", () => {
  const { reply, onQuote } = renderFormatted();
  const before = findTextNode(reply, "开头文字");
  const bold = findTextNode(reply, "粗体词语");
  expect(bold.data).not.toContain("**");
  setSelection(before, before.data.indexOf("文字"), bold, bold.data.indexOf("词语"));
  fireMouseSelection(reply);

  pressQuoteButton(getQuoteButton());
  expect(onlyQuote(onQuote)).toEqual({ text: "文字 粗体", fromCode: false });
});

it("标准8：从粗体里选到粗体后面的普通字，引用出来的是看到的文字", () => {
  const { reply, onQuote } = renderFormatted();
  const bold = findTextNode(reply, "粗体词语");
  const after = findTextNode(reply, "结尾文字");
  setSelection(bold, bold.data.indexOf("词语"), after, after.data.indexOf("结尾") + "结尾".length);
  fireMouseSelection(reply);

  pressQuoteButton(getQuoteButton());
  expect(onlyQuote(onQuote)).toEqual({ text: "词语 结尾", fromCode: false });
});

it("标准8：跨两个列表项选中，出引用按钮，引用出来的字就是看到的两项文字（不带 `-` 记号）", () => {
  const { reply, onQuote } = renderFormatted();
  const first = findTextNode(reply, "第一项内容");
  const second = findTextNode(reply, "第二项内容");
  setSelection(first, first.data.indexOf("内容"), second, second.data.indexOf("内容"));
  fireMouseSelection(reply);

  pressQuoteButton(getQuoteButton());
  const quote = onlyQuote(onQuote);
  expect(quote.fromCode).toBe(false);
  expect(quote.text.replace(/\s+/gu, "")).toBe("内容第二项");
  expect(quote.text).not.toMatch(/[-*]/u);
});

it("标准8：在引用块里选中，出引用按钮，引用出来的字不带 `>`", () => {
  const { reply, onQuote } = renderFormatted();
  const quoteBlock = reply.querySelector("blockquote");
  if (!(quoteBlock instanceof HTMLElement)) throw new Error("blockquote not rendered");
  selectSubstring(findTextNode(quoteBlock, "引用块里的话"), "引用块里的话");
  fireMouseSelection(reply);

  pressQuoteButton(getQuoteButton());
  expect(onlyQuote(onQuote)).toEqual({ text: "引用块里的话", fromCode: false });
});

it("标准8：排过版的回复里在代码块中选中，仍按代码引用（fromCode=true，缩进和连续空格原样）", () => {
  const { reply, onQuote } = renderFormatted();
  expect(reply.querySelector("blockquote")).not.toBeNull();
  const pre = reply.querySelector("pre");
  if (!(pre instanceof HTMLElement)) throw new Error("fenced code block not rendered as <pre>");
  const code = findTextNode(pre, "echo");
  selectSubstring(code, "  echo  hi\n    done");
  fireMouseSelection(pre);

  pressQuoteButton(getQuoteButton());
  expect(onlyQuote(onQuote)).toEqual({ text: "  echo  hi\n    done", fromCode: true });
});

it("标准8：排过版的回复里，从正文选进代码块（同一条回复内）仍出按钮，按正文引用", () => {
  const { reply, onQuote } = renderFormatted();
  const quoteLine = findTextNode(reply, "引用块里的话");
  const pre = reply.querySelector("pre");
  if (!(pre instanceof HTMLElement)) throw new Error("fenced code block not rendered as <pre>");
  const code = findTextNode(pre, "echo");
  setSelection(quoteLine, 0, code, code.data.indexOf("hi") + "hi".length);
  fireMouseSelection(reply);

  pressQuoteButton(getQuoteButton());
  const quote = onlyQuote(onQuote);
  expect(quote.fromCode).toBe(false);
  expect(quote.text.startsWith("引用块里的话")).toBe(true);
  expect(quote.text.endsWith("echo  hi")).toBe(true);
});

it("标准8：选区从排过版的回复跨到下一条回复时，照旧不出按钮", () => {
  renderFormatted();
  const reply = replyElement("r-md");
  expect(reply.querySelector("blockquote")).not.toBeNull();
  const next = replyElement("r-after");
  setSelection(findTextNode(reply, "收尾段落"), 0, findTextNode(next, "另一条回复"), 2);
  fireMouseSelection(next);
  expect(queryQuoteButton()).toBeNull();
});
