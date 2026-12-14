// @vitest-environment happy-dom
// 验收测试：#488（看对话：AI 回复里的 Markdown 排版）标准 1、6、7。
// 标准 2–5 见 ConversationMessageList.markdown-safety.test.tsx，标准 8 见 .markdown-quote.test.tsx，
// 标准 9 和「本单定下的」只排 AI 回复见 .markdown-raw.test.tsx，标准 10 见 gh/IssueDetailView.markdown.test.tsx。
// 标准 7 的「横向滚动不撑宽」、「共用一套、不加第二个库」看改动和截图判；标准 11 跑 `pnpm run check` 和看 CI 判。
// 只测外面看得到的：渲染后 AI 回复里有什么元素、显示什么字，不管用什么组件实现。
import { cleanup, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { boldTexts, renderConversation, renderReply, replyBlock, replyElement } from "./reply-markdown-test-fixture.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function isChecked(el: HTMLElement): boolean {
  return el instanceof HTMLInputElement ? el.checked : el.getAttribute("aria-checked") === "true";
}

function textOf(el: Element): string {
  return el.textContent;
}

// ---- 标准 1 ----

it("标准1：`**Q1** 你好` 显示成粗体的「Q1」，界面上不再出现 `**`", () => {
  const reply = renderReply("**Q1** 你好");
  expect(boldTexts(reply)).toContain("Q1");
  expect(textOf(reply)).toContain("你好");
  expect(textOf(reply)).not.toContain("**");
});

it("标准1：斜体排成 <em>，不再显示 `*` / `_`", () => {
  const reply = renderReply("*斜体字* 和 _另一种斜体_");
  const ems = Array.from(reply.querySelectorAll("em, i")).map(textOf);
  expect(ems).toEqual(expect.arrayContaining(["斜体字", "另一种斜体"]));
  expect(textOf(reply)).not.toMatch(/[*_]/u);
});

it("标准1：行内代码排成 <code>（不在代码块里），不再显示反引号", () => {
  const reply = renderReply("调用 `run()` 即可");
  const inline = Array.from(reply.querySelectorAll("code")).filter((el) => el.closest("pre") === null);
  expect(inline.map(textOf)).toContain("run()");
  expect(textOf(reply)).not.toContain("`");
  expect(textOf(reply)).toContain("即可");
});

it("标准1：标题排成标题元素，不再显示 `#`", () => {
  const reply = renderReply("# 一级标题\n\n## 二级标题\n\n### 三级标题\n\n正文");
  for (const name of ["一级标题", "二级标题", "三级标题"]) {
    expect(within(reply).getByRole("heading", { name })).toBeTruthy();
  }
  expect(textOf(reply)).not.toContain("#");
});

it("标准1：有序列表排成 <ol><li>，无序列表排成 <ul><li>，不再显示 `1.` / `-` 记号", () => {
  const reply = renderReply("1. 第一步\n2. 第二步\n\n段落隔开\n\n- 苹果\n- 香蕉");
  const ol = reply.querySelector("ol");
  const ul = reply.querySelector("ul");
  expect(Array.from(ol?.querySelectorAll("li") ?? []).map((li) => textOf(li).trim())).toEqual(["第一步", "第二步"]);
  expect(Array.from(ul?.querySelectorAll("li") ?? []).map((li) => textOf(li).trim())).toEqual(["苹果", "香蕉"]);
  expect(textOf(reply)).not.toMatch(/1\.|- /u);
});

it("标准1：引用块排成 <blockquote>，不再显示 `>`", () => {
  const reply = renderReply("> 引用的话\n\n后面的正文");
  expect(textOf(reply.querySelector("blockquote") ?? reply)).toContain("引用的话");
  expect(reply.querySelector("blockquote")).not.toBeNull();
  expect(textOf(reply)).not.toContain(">");
});

it("标准1：链接排成可点的链接，不再显示 `[...](...)`", () => {
  const reply = renderReply("看 [文档链接](https://example.com/doc) 这里");
  const link = within(reply).getByRole("link", { name: "文档链接" });
  expect(link.getAttribute("href")).toBe("https://example.com/doc");
  expect(textOf(reply)).not.toContain("](");
});

it("标准1：分隔线排成 <hr>，不再显示 `---`", () => {
  const reply = renderReply("上面一段\n\n---\n\n下面一段");
  expect(within(reply).getByRole("separator")).toBeTruthy();
  expect(textOf(reply)).not.toContain("---");
  expect(textOf(reply)).toContain("上面一段");
  expect(textOf(reply)).toContain("下面一段");
});

it("标准1（GFM）：表格排成 <table>，表头和单元格各在其位，不再显示 `|`", () => {
  const reply = renderReply("| 名称 | 数量 |\n| --- | --- |\n| 甲 | 1 |\n| 乙 | 2 |");
  const table = reply.querySelector("table");
  expect(table).not.toBeNull();
  expect(Array.from(table?.querySelectorAll("th") ?? []).map((c) => textOf(c).trim())).toEqual(["名称", "数量"]);
  expect(Array.from(table?.querySelectorAll("td") ?? []).map((c) => textOf(c).trim())).toEqual(["甲", "1", "乙", "2"]);
  expect(textOf(reply)).not.toContain("|");
});

it("标准1（GFM）：删除线排成 <del>/<s>，不再显示 `~~`", () => {
  const reply = renderReply("保留 ~~删掉的~~ 文字");
  const struck = Array.from(reply.querySelectorAll("del, s")).map(textOf);
  expect(struck).toContain("删掉的");
  expect(textOf(reply)).not.toContain("~~");
});

it("标准1（GFM）：任务列表排成勾选框（一个已勾、一个未勾），不再显示 `[ ]` / `[x]`", () => {
  const reply = renderReply("- [ ] 待办事项\n- [x] 已办事项");
  const boxes = within(reply).getAllByRole("checkbox");
  expect(boxes).toHaveLength(2);
  expect(boxes.map(isChecked)).toEqual([false, true]);
  expect(textOf(reply)).toContain("待办事项");
  expect(textOf(reply)).toContain("已办事项");
  expect(textOf(reply)).not.toMatch(/\[ \]|\[x\]/iu);
});

// ---- 标准 6 ----

it("标准6：代码块只有开头 ``` 没收尾——照样显示、不报错、不丢字；不影响下一条回复的排版", () => {
  const errors = vi.spyOn(console, "error");
  renderConversation([
    replyBlock("r-open", "开头说明\n```ts\nconst a = 1;\n  b();"),
    replyBlock("r-next", "**下一条** 正常排版"),
  ]);
  const first = replyElement("r-open");
  const next = replyElement("r-next");
  expect(textOf(first)).toContain("开头说明");
  expect(textOf(first)).toContain("const a = 1;");
  expect(textOf(first)).toContain("  b();");
  expect(textOf(first)).not.toContain("下一条");
  expect(boldTexts(next)).toContain("下一条");
  expect(next.querySelector("pre")).toBeNull();
  expect(textOf(next)).not.toContain("**");
  expect(errors).not.toHaveBeenCalled();
});

it("标准6：`**` 没收尾——照样显示、不报错、不丢字", () => {
  const errors = vi.spyOn(console, "error");
  const reply = renderReply("**已收尾** 前面的字 **没收尾的粗体");
  expect(boldTexts(reply)).toContain("已收尾");
  expect(textOf(reply)).toContain("前面的字");
  expect(textOf(reply)).toContain("没收尾的粗体");
  expect(errors).not.toHaveBeenCalled();
});

it.each([
  { label: "只有表头一行", text: "| 列一 | 列二 |" },
  { label: "表头加分隔行、没有数据行", text: "| 列一 | 列二 |\n| --- | --- |" },
])("标准6：表格$label——照样显示、不报错、不丢字", ({ text }) => {
  const errors = vi.spyOn(console, "error");
  const reply = renderReply(`**表格如下**\n\n${text}`);
  expect(boldTexts(reply)).toContain("表格如下");
  expect(textOf(reply)).toContain("列一");
  expect(textOf(reply)).toContain("列二");
  expect(errors).not.toHaveBeenCalled();
});

// ---- 标准 7 ----

it.each([
  { label: "``` 带语言", fence: "```python\ndef f():\n    return  1\n\n\nx = 2\n```" },
  { label: "~~~ 不带语言", fence: "~~~\ndef f():\n    return  1\n\n\nx = 2\n~~~" },
])("标准7：围栏代码块（$label）仍显示成 <pre> 代码块，空格和换行原样保留", ({ fence }) => {
  const reply = renderReply(`**前文**\n\n${fence}\n\n后文`);
  expect(boldTexts(reply)).toContain("前文");
  const pres = reply.querySelectorAll("pre");
  expect(pres).toHaveLength(1);
  expect(textOf(pres[0] ?? reply)).toContain("def f():\n    return  1\n\n\nx = 2");
  expect(textOf(pres[0] ?? reply)).not.toContain("前文");
  expect(textOf(pres[0] ?? reply)).not.toContain("```");
});

it("标准7：代码块里的 Markdown 和 HTML 不排版，原样显示", () => {
  const reply = renderReply("**代码前**\n\n```\n**不加粗** <b>标签</b> # 不是标题\n- 不是列表\n```");
  expect(boldTexts(reply)).toContain("代码前");
  const pre = reply.querySelector("pre");
  expect(pre).not.toBeNull();
  expect(textOf(pre ?? reply)).toContain("**不加粗** <b>标签</b> # 不是标题\n- 不是列表");
  expect(pre?.querySelector("strong, b, h1, ul, li")).toBeNull();
});
