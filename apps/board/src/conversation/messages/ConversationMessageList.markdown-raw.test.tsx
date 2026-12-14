// @vitest-environment happy-dom
// 验收测试：#488（看对话：AI 回复里的 Markdown 排版）标准 9，以及「本单定下的」：
// 只排 AI 回复的正文；交办人的话、思考块、工具卡片、截断回复「展开全文」后的全文照旧按原文显示。
import { zhCnMessages } from "@orca-board/i18n";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  boldTexts,
  ownerBlock,
  renderConversation,
  replyBlock,
  replyElement,
  thinkingBlock,
  toolBlock,
} from "./reply-markdown-test-fixture.tsx";

afterEach(() => {
  cleanup();
});

const RAW_MARKDOWN = "**粗** 和 *斜* 和 `码` 和 ~~删~~ 和 [链](https://example.com/x) 和 <b>标签</b>";
const FORMATTED_SELECTOR = "strong, em, del, s, a, b, h1, h2, ul, ol, li, blockquote, table, hr, input";

function textOf(el: Element): string {
  return el.textContent;
}

function expandWithin(container: HTMLElement): void {
  fireEvent.click(within(container).getAllByRole("button")[0] ?? container);
}

it("标准9：交办人的话里打了 `**粗**`，看到的还是 `**粗**`（各种 Markdown 记号都不吃掉、不生成元素）", () => {
  renderConversation([ownerBlock("o-1", RAW_MARKDOWN), replyBlock("r-1", "**回复**")]);
  const owner = screen.getByTestId("block-owner-o-1");
  expect(textOf(owner)).toContain(RAW_MARKDOWN);
  expect(owner.querySelector(FORMATTED_SELECTOR)).toBeNull();
});

it("标准9：交办人的话里的标题、列表记号原样显示", () => {
  renderConversation([ownerBlock("o-2", "# 不是标题\n- 不是列表\n> 不是引用")]);
  const owner = screen.getByTestId("block-owner-o-2");
  expect(textOf(owner)).toContain("# 不是标题");
  expect(textOf(owner)).toContain("- 不是列表");
  expect(textOf(owner)).toContain("> 不是引用");
  expect(owner.querySelector(FORMATTED_SELECTOR)).toBeNull();
});

it("标准9：思考块展开后照旧按原文显示，`**粗**` 还是 `**粗**`", () => {
  renderConversation([thinkingBlock("th-1", RAW_MARKDOWN), replyBlock("r-2", "**回复**")]);
  const thinking = screen.getByTestId("block-thinking-th-1");
  expandWithin(thinking);
  expect(textOf(thinking)).toContain(RAW_MARKDOWN);
  expect(thinking.querySelector(FORMATTED_SELECTOR)).toBeNull();
});

it("本单定下的：工具卡片展开后输出照旧按原文显示", () => {
  renderConversation([toolBlock("tool-1", RAW_MARKDOWN), replyBlock("r-3", "**回复**")]);
  const card = screen.getByTestId("block-tool-tool-1");
  expandWithin(card);
  expect(textOf(card)).toContain(RAW_MARKDOWN);
  expect(card.querySelector(FORMATTED_SELECTOR)).toBeNull();
});

it("本单定下的：同一页里 AI 回复排版、交办人的话不排版（只排 AI 回复）", () => {
  renderConversation([ownerBlock("o-3", "**问** 一下"), replyBlock("r-4", "**答** 一下")]);
  const owner = screen.getByTestId("block-owner-o-3");
  const reply = replyElement("r-4");
  expect(textOf(owner)).toContain("**问** 一下");
  expect(boldTexts(reply)).toContain("答");
  expect(textOf(reply)).not.toContain("**");
});

it("本单定下的：AI 回复被截断后点「展开全文」，看到的全文照旧按原文显示", async () => {
  const fullText = "**全文粗体** 和 `全文代码` 和 <b>全文标签</b> 原样";
  renderConversation([replyBlock("r-long", "**预览**", "out:reply-long")], { outputs: { "out:reply-long": fullText } });
  const reply = replyElement("r-long");
  fireEvent.click(within(reply).getByRole("button", { name: zhCnMessages["conversation.load_full_content"] }));
  const loaded = await within(reply).findByText(fullText);
  expect(loaded.querySelector(FORMATTED_SELECTOR)).toBeNull();
});
