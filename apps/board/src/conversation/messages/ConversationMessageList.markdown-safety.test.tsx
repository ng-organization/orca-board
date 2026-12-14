// @vitest-environment happy-dom
// 验收测试：#488（看对话：AI 回复里的 Markdown 排版）标准 2–5：AI 写的内容按不可信处理。
// 只测外面看得到的：渲染后 AI 回复里有没有对应元素 / 属性、原文有没有当文字显示出来。
import { cleanup, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { boldTexts, elementsWithin, renderReply } from "./reply-markdown-test-fixture.tsx";

afterEach(() => {
  cleanup();
});

const SCRIPT_SCHEME = ["java", "script"].join("");
const VB_SCHEME = ["vb", "script"].join("");
const ALLOWED_HREF = /^(?:https?:|mailto:)/iu;

function textOf(el: Element): string {
  return el.textContent;
}

/** 回复里所有带 href 的元素都只能指向 http / https / mailto（空 href 也算可点的地址，不允许）。 */
function expectOnlySafeHrefs(reply: HTMLElement): void {
  const hrefs = elementsWithin(reply)
    .filter((el) => el.hasAttribute("href") || el.hasAttribute("xlink:href"))
    .map((el) => el.getAttribute("href") ?? el.getAttribute("xlink:href") ?? "");
  for (const href of hrefs) expect(href).toMatch(ALLOWED_HREF);
}

function expectNoLoadableSource(reply: HTMLElement): void {
  expect(reply.querySelector("img, picture, source, video, audio, iframe, object, embed, image")).toBeNull();
  expect(elementsWithin(reply).filter((el) => el.hasAttribute("src") || el.hasAttribute("srcset"))).toEqual([]);
}

// 每条都在同一条回复里放一处正常的 Markdown（粗体或链接），确认回复真的经过了排版，
// 再看不可信的部分有没有被挡住——只挡住、不排版的「纯文字」不算过。

// ---- 标准 2 ----

it.each([
  { label: "<script>", html: "<script>alert(1)</script>", selector: "script" },
  { label: "<img onerror>", html: "<img src=x onerror=alert(1)>", selector: "img" },
  { label: "<iframe>", html: '<iframe src="https://example.com/frame"></iframe>', selector: "iframe" },
  { label: "<a href=javascript:>", html: `<a href="${SCRIPT_SCHEME}:alert(1)">点我</a>`, selector: "a" },
  { label: "<u>", html: "<u>原样标签</u>", selector: "u" },
])("标准2：独占一段的原始 HTML $label 不生成元素，原文当文字显示", ({ html, selector }) => {
  const reply = renderReply(`**上一段**\n\n${html}\n\n下一段`);
  expect(boldTexts(reply)).toContain("上一段");
  expect(reply.querySelector(selector)).toBeNull();
  expect(elementsWithin(reply).filter((el) => el.hasAttribute("onerror"))).toEqual([]);
  expect(textOf(reply)).toContain(html);
  expect(textOf(reply)).toContain("上一段");
  expect(textOf(reply)).toContain("下一段");
});

it.each([
  { label: "<img onerror>", html: "<img src=x onerror=alert(1)>", selector: "img" },
  { label: "<a href=javascript:>", html: `<a href="${SCRIPT_SCHEME}:alert(1)">点我</a>`, selector: "a" },
  { label: "<script>", html: "<script>alert(1)</script>", selector: "script" },
])("标准2：夹在句子里的原始 HTML $label 不生成元素，原文当文字显示", ({ html, selector }) => {
  const reply = renderReply(`**开头** 句子前面 ${html} 句子后面`);
  expect(boldTexts(reply)).toContain("开头");
  expect(reply.querySelector(selector)).toBeNull();
  expect(textOf(reply)).toContain(`句子前面 ${html} 句子后面`);
});

// ---- 标准 3 ----

it.each([
  { label: "https", md: "[安全链接](https://example.com/a)", name: "安全链接", href: "https://example.com/a" },
  { label: "http", md: "[普通链接](http://example.com/b)", name: "普通链接", href: "http://example.com/b" },
  { label: "mailto", md: "[写信](mailto:someone@example.com)", name: "写信", href: "mailto:someone@example.com" },
  { label: "GFM 裸网址", md: "见 https://example.com/auto 这里", name: "https://example.com/auto", href: "https://example.com/auto" },
])("标准3：$label 链接生成可点的链接，新页打开并带 rel=noopener noreferrer", ({ md, name, href }) => {
  const reply = renderReply(md);
  const link = within(reply).getByRole("link", { name });
  expect(link.getAttribute("href")).toBe(href);
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
});

it.each([
  { label: "javascript:", md: `[坏链接](${SCRIPT_SCHEME}:alert(1))` },
  { label: "大小写混写的 javascript:", md: `[坏链接](${SCRIPT_SCHEME.toUpperCase()}:alert(1))` },
  { label: "data:", md: "[坏链接](data:text/html;base64,PHNjcmlwdD4=)" },
  { label: "vbscript:", md: `[坏链接](${VB_SCHEME}:msgbox(1))` },
  { label: "引用式 javascript:", md: `[坏链接][ref]\n\n[ref]: ${SCRIPT_SCHEME}:alert(1)` },
])("标准3：$label 链接不生成可点的地址，说明文字照样显示", ({ md }) => {
  const reply = renderReply(`[好链接](https://example.com/ok) 和 ${md}`);
  expect(within(reply).getByRole("link", { name: "好链接" }).getAttribute("href")).toBe("https://example.com/ok");
  expect(textOf(reply)).toContain("坏链接");
  expect(within(reply).queryByRole("link", { name: "坏链接" })).toBeNull();
  expectOnlySafeHrefs(reply);
});

it.each([
  { label: "xmpp:", md: "[别的协议](xmpp:someone@example.com)" },
  { label: "irc:", md: "[别的协议](irc://irc.example.com/room)" },
  { label: "相对地址", md: "[别的协议](/agents/m1:t1)" },
  { label: "页内锚点", md: "[别的协议](#top)" },
])("标准3：只有 http/https/mailto 生成可点的链接——$label 不生成，说明文字照样显示", ({ md }) => {
  const reply = renderReply(`[好链接](https://example.com/ok) 和 ${md}`);
  expect(within(reply).getByRole("link", { name: "好链接" }).getAttribute("href")).toBe("https://example.com/ok");
  expect(textOf(reply)).toContain("别的协议");
  expect(within(reply).queryByRole("link", { name: "别的协议" })).toBeNull();
  expectOnlySafeHrefs(reply);
});

// ---- 标准 4 ----

it.each([
  { label: "https 地址", md: "![示意图](https://example.com/pic.png)" },
  { label: "http 地址带标题", md: '![示意图](http://example.com/pic.png "标题")' },
  { label: "data: 地址", md: "![示意图](data:image/png;base64,iVBORw0KGgo=)" },
  { label: "javascript: 地址", md: `![示意图](${SCRIPT_SCHEME}:alert(1))` },
  { label: "引用式", md: "![示意图][pic]\n\n[pic]: https://example.com/ref.png" },
  { label: "包在链接里", md: "[![示意图](https://example.com/pic.png)](https://example.com/page)" },
])("标准4：图片（$label）不生成 <img>、不对外发请求，显示成文字", ({ md }) => {
  const reply = renderReply(`前文\n\n${md}\n\n后文`);
  expectNoLoadableSource(reply);
  expect(textOf(reply)).toContain("示意图");
  expect(textOf(reply)).not.toContain("![");
  expect(textOf(reply)).not.toContain("](");
  expect(textOf(reply)).toContain("前文");
  expect(textOf(reply)).toContain("后文");
  expectOnlySafeHrefs(reply);
});

// ---- 标准 5 ----

it("标准5：带左 / 中 / 右对齐的表格，排出来的元素都不带 style 属性", () => {
  const reply = renderReply("| 左 | 中 | 右 |\n| :-- | :-: | --: |\n| a | b | c |");
  expect(reply.querySelector("table")).not.toBeNull();
  expect(elementsWithin(reply).filter((el) => el.hasAttribute("style"))).toEqual([]);
  expect(reply.querySelector("style")).toBeNull();
});

it("标准5：回复里的 <style> 和带 style 的原始 HTML 不生成 <style> 元素、不生成 style 属性", () => {
  const reply = renderReply('<style>body{color:red}</style>\n\n**粗体** 文字 <span style="color:red">红字</span> 文字');
  expect(boldTexts(reply)).toContain("粗体");
  expect(reply.querySelector("style")).toBeNull();
  expect(elementsWithin(reply).filter((el) => el.hasAttribute("style"))).toEqual([]);
});

it("标准5：各种 Markdown 混排时，排出来的元素都不带 style 属性", () => {
  const md = [
    "# 标题", "**粗** *斜* `码` ~~删~~ [链](https://example.com/x)", "> 引用", "1. 一\n2. 二", "- [ ] 待办\n- [x] 已办",
    "---", "| a | b |\n| :-: | --: |\n| 1 | 2 |", "```js\nconst x = 1;\n```",
  ].join("\n\n");
  const reply = renderReply(md);
  expect(reply.querySelector("table")).not.toBeNull();
  expect(boldTexts(reply)).toContain("粗");
  expect(elementsWithin(reply).filter((el) => el.hasAttribute("style"))).toEqual([]);
  expect(reply.querySelector("style")).toBeNull();
});
