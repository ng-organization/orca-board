// @vitest-environment happy-dom
import { t } from "@orca-board/i18n";
import { cleanup, render } from "@testing-library/react";
import remarkGfm from "remark-gfm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { splitPlainTextHttpUrls } from "../markdown/plain-text-http-urls.ts";
import { SafeMarkdown } from "./SafeMarkdown.tsx";

const HTTPS = ["https", "://"].join("");
const HOST_A = ["a", "example", "invalid"].join(".");
const HOST_WWW = ["www", "example", "invalid"].join(".");
const URL_X = `${HTTPS}${HOST_A}/x`;
const URL_Y = `${HTTPS}${HOST_A}/y`;

afterEach(() => {
  cleanup();
});

function renderSafeMarkdown(markdown: string): HTMLElement {
  const { container } = render(
    <SafeMarkdown content={t("zh-CN", "conversation.raw_text", { text: markdown })} locale="zh-CN" />,
  );
  const root = container.firstElementChild;
  if (!(root instanceof HTMLElement)) throw new Error("SafeMarkdown root missing");
  return root;
}

function readLinks(root: HTMLElement): readonly (readonly [string, string])[] {
  return Array.from(root.querySelectorAll("a")).map((anchor) => [anchor.textContent, anchor.getAttribute("href") ?? ""]);
}

function readTexts(root: HTMLElement, selector: string): readonly string[] {
  return Array.from(root.querySelectorAll(selector)).map((element) => element.textContent);
}

describe("裸网址停下以后，后面的字照平常排版", () => {
  // 永远成立：裸网址后面不留空格，跟在标点后留一个空格，画出来的排版应当一样。
  it.each([
    { name: "加粗", tail: "**重点**在后面", selector: "strong", inner: ["重点"] },
    { name: "行内代码", tail: "`npm run`跑一下", selector: "code", inner: ["npm run"] },
    { name: "删除线", tail: "~~旧的~~不用看", selector: "del", inner: ["旧的"] },
    { name: "写明的链接", tail: `[说明](${URL_Y})也看`, selector: "a", inner: [URL_X, "说明"] },
  ])("网址、中文标点后面紧跟$name：照常排版，不露出记号", ({ tail, selector, inner }) => {
    const tight = renderSafeMarkdown(`见 ${URL_X}，${tail}`);
    const tightHtml = tight.innerHTML;
    expect(readTexts(tight, selector)).toEqual(inner);
    expect(readLinks(tight)[0]).toEqual([URL_X, URL_X]);
    cleanup();
    const spaced = renderSafeMarkdown(`见 ${URL_X} ，${tail}`);
    expect(tightHtml).toBe(spaced.innerHTML.replace("</a> ，", "</a>，"));
  });

  it.each([
    { name: "只加粗网址，后接句号", input: `**${URL_X}**。后文`, strong: URL_X, text: `${URL_X}。后文` },
    { name: "加粗里带中文前缀", input: `**地址：${URL_X}**，后文`, strong: `地址：${URL_X}`, text: `地址：${URL_X}，后文` },
    { name: "句号在加粗里面", input: `**地址：${URL_X}。**后文`, strong: `地址：${URL_X}。`, text: `地址：${URL_X}。后文` },
  ])("加粗包着裸网址（$name）：照常加粗，不露出星号", ({ input, strong, text }) => {
    const root = renderSafeMarkdown(input);
    expect(readTexts(root, "strong")).toEqual([strong]);
    expect(readLinks(root)).toEqual([[URL_X, URL_X]]);
    expect(root.textContent).toBe(text);
  });

  it.each(["。", "，", "）", "”"])("www 开头的网址碰到「%s」也停", (punct) => {
    const input = `看 ${HOST_WWW}/x${punct}后文`;
    const root = renderSafeMarkdown(input);
    expect(readLinks(root).map(([, href]) => href)).not.toContainEqual(expect.stringMatching(/%|后文/u));
    expect(root.textContent).toBe(input);
  });

  it.each(["。", "，", "）", "”"])("「%s」后面跟的是英文时照样停", (punct) => {
    const input = `看 ${URL_X}${punct}README 里有`;
    const root = renderSafeMarkdown(input);
    expect(readLinks(root)).toEqual([[URL_X, URL_X]]);
    expect(root.textContent).toBe(input);
  });

  it("尖括号写明边界的网址里有中文标点时整个照旧", () => {
    const wide = `${URL_X}，y`;
    const root = renderSafeMarkdown(`<${wide}>后文`);
    expect(readLinks(root)).toEqual([[wide, encodeURI(wide)]]);
  });

  it("网址中间带英文撇号时不从撇号处切断", () => {
    const url = `${HTTPS}${HOST_A}/wiki/Moore's_law`;
    expect(readLinks(renderSafeMarkdown(`见 ${url}，后文`))).toEqual([[url, url]]);
  });

  it.each(["src/__init__.py", "a*b*c", "x~~y~~z"])("网址自己带排版记号（%s）时整个是链接，不被拆成加粗", (path) => {
    const url = `${HTTPS}${HOST_A}/${path}`;
    const root = renderSafeMarkdown(`看 ${url}，后文`);
    expect(readLinks(root)).toEqual([[url, url]]);
    expect(root.textContent).toBe(`看 ${url}，后文`);
  });

  it.each([
    { name: "带账号密码", text: `${HTTPS}user:pass@${HOST_A}/?next=${URL_Y} 好` },
    { name: "带隐藏字符", text: `${HTTPS}${HOST_A}/\u200b?next=${URL_Y} 好` },
  ])("整条不认的网址（$name）里嵌着别的网址时，不切出半截链接", ({ text }) => {
    expect(splitPlainTextHttpUrls(text)).toEqual([{ kind: "text", value: text }]);
  });

  // 主干上整段渲染约 10 毫秒；逐字回头重数的写法要几秒。上限远高于一遍数完的耗时，不卡机器快慢。
  it.each([
    { name: "一长串右括号", text: `${URL_X}${")".repeat(40_000)}` },
    { name: "一长串认不成的网址", text: `${HTTPS}@`.repeat(5_000) },
  ])("四万字的正文（$name）不把页面卡住", ({ text }) => {
    const startedAt = performance.now();
    splitPlainTextHttpUrls(text);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  // 永远成立：网址前面是什么排版位置，都不影响它停在哪；对话页认出来的跟答题卡一样。
  it.each([
    { name: "没配上的方括号", before: "[见 ", after: "" },
    { name: "配上了但不是链接的方括号", before: "[见 ", after: "]" },
    { name: "图片记号没写完", before: "![图 ", after: "" },
    { name: "前面有写完的链接", before: `[说明](${URL_Y}) [另见 `, after: "]" },
    { name: "待办条目", before: "- [ ] 看 ", after: "" },
    { name: "引用", before: "> 看 ", after: "" },
  ])("裸网址的位置是「$name」时，照样停在中文标点前", ({ before, after }) => {
    for (const punct of ["。", "，", "）", "”"]) {
      cleanup();
      const root = renderSafeMarkdown(`${before}${URL_X}${punct}后文${after}`);
      expect(readLinks(root).at(-1), punct).toEqual([URL_X, URL_X]);
      expect(splitPlainTextHttpUrls(`${URL_X}${punct}后文${after}`)[0], punct).toEqual({ kind: "url", value: URL_X });
      expect(root.textContent, punct).toContain(`${URL_X}${punct}后文${after}`);
    }
  });

  it.each([
    { name: "路径后直接跟汉字", sentence: `[参考 ${HTTPS}${HOST_A}/handbook阅读说明]` },
    { name: "根斜杠后直接跟汉字", sentence: `[参考 ${["http", "://"].join("")}localhost:3000/看效果]` },
    { name: "右方括号后跟中文标点", sentence: `[${URL_X}]，后文` },
    { name: "网址里有隐藏字符", sentence: `[参考 ${HTTPS}${HOST_A}/\u200b/x]` },
  ])("方括号里（$name），对话页认出来的跟答题卡一样", ({ sentence }) => {
    const cardUrls = splitPlainTextHttpUrls(sentence).filter(({ kind }) => kind === "url").map(({ value }) => value);
    const root = renderSafeMarkdown(sentence);
    expect(readLinks(root)).toEqual(cardUrls.map((url) => [url, url]));
    expect(root.textContent).toBe(sentence);
  });

  it("方括号里的 www 网址也停在中文标点前", () => {
    const root = renderSafeMarkdown(`[见 ${HOST_WWW}/x，再点]`);
    expect(readLinks(root).map(([, href]) => href)).not.toContainEqual(expect.stringMatching(/%|再点/u));
    expect(root.textContent).toBe(`[见 ${HOST_WWW}/x，再点]`);
  });

  it("方括号还没写完就逐字追加时，已经停下的链接不跟着变长", () => {
    const tail = "，再点这里";
    for (let length = 1; length <= tail.length; length += 1) {
      cleanup();
      expect(readLinks(renderSafeMarkdown(`[见 ${URL_X}${tail.slice(0, length)}`))).toEqual([[URL_X, URL_X]]);
    }
  });

  it.each([
    { name: "带账号的网址", inner: `git clone ${HTTPS}user@${HOST_A}/x.git` },
    { name: "只写协议", inner: HTTPS },
    { name: "端口写错的网址", inner: `${HTTPS}${HOST_A}:99999/x` },
  ])("不认的网址（$name）不吞掉后面收尾的排版记号", ({ inner }) => {
    for (const [mark, selector] of [["**", "strong"], ["*", "em"], ["~~", "del"]] as const) {
      cleanup();
      const root = renderSafeMarkdown(`看 ${mark}${inner}${mark} 后文`);
      expect(readTexts(root, selector), mark).toEqual([inner]);
      expect(root.textContent, mark).toBe(`看 ${inner} 后文`);
    }
  });

  it.each(["", "[见 "])("整条不认的网址在对话页也不切出半截链接（前面是「%s」）", (before) => {
    const input = `${before}${HTTPS}user:pass@${HOST_A}/?next=${URL_Y} 好`;
    const root = renderSafeMarkdown(input);
    expect(readLinks(root).map(([, href]) => href)).not.toContain(URL_Y);
    expect(root.textContent).toBe(input);
  });

  it("写明的链接拿网址当文字时照旧是一个链接，指向写明的地址", () => {
    expect(readLinks(renderSafeMarkdown(`[${URL_X}](${URL_Y})。后文`))).toEqual([[URL_X, URL_Y]]);
  });

  it("协议前面紧贴英文字母时不算网址，对话页和答题卡一样", () => {
    const text = `x${URL_X}，后文`;
    expect(readLinks(renderSafeMarkdown(text))).toEqual([]);
    expect(splitPlainTextHttpUrls(text)).toEqual([{ kind: "text", value: text }]);
  });

  it("网址在折行处断开、整条不认时，不把里面嵌着的网址切出来", () => {
    const text = `${HTTPS}${HOST_A}/p/?u=${HTTPS}${HOST_A}/中文`;
    expect(splitPlainTextHttpUrls(text, [text.length])).toEqual([{ kind: "text", value: text }]);
  });
});

describe("方括号里的邮箱照旧是链接", () => {
  const MAIL = ["me", "a.example.invalid"].join("@");

  it.each([
    { name: "配上了但不是链接的方括号", input: `[联系 ${MAIL}]` },
    { name: "没配上的方括号", input: `[联系 ${MAIL}，后文` },
    { name: "同一个方括号里还有网址", input: `[见 ${URL_X}，或 ${MAIL}]` },
  ])("$name", ({ input }) => {
    const root = renderSafeMarkdown(input);
    expect(readLinks(root)).toContainEqual([MAIL, `mailto:${MAIL}`]);
    expect(root.textContent).toBe(input);
  });
});

function collectFunctions(value: unknown, found: Set<object>): void {
  if (typeof value === "function") found.add(value);
  else if (Array.isArray(value)) for (const item of value) collectFunctions(item, found);
  else if (typeof value === "object" && value !== null) collectFunctions(Object.values(value), found);
}

// 正式打包会把依赖里的函数名压成一两个字母。这里把同一批函数改名，画出来的必须跟没压缩时一样。
describe("函数名被打包压短以后，方括号里的网址照样停", () => {
  const originalNames = new Map<object, string>();

  beforeAll(() => {
    const data = {};
    Reflect.apply(remarkGfm, { data: () => data }, []);
    const found = new Set<object>();
    collectFunctions(data, found);
    for (const fn of found) {
      originalNames.set(fn, String(Reflect.get(fn, "name")));
      Object.defineProperty(fn, "name", { value: "e", configurable: true });
    }
  });

  afterAll(() => {
    for (const [fn, name] of originalNames) Object.defineProperty(fn, "name", { value: name, configurable: true });
  });

  it.each([
    { name: "配上了但不是链接的方括号", input: `[见 ${URL_X}，再点]`, links: [[URL_X, URL_X]] },
    { name: "没配上的方括号", input: `[见 ${URL_X}。然后点`, links: [[URL_X, URL_X]] },
    { name: "图片记号没写完", input: `![图 ${URL_X}，再点`, links: [[URL_X, URL_X]] },
    {
      name: "路径里带汉字的网址，地址保留原样",
      input: `[见 ${HTTPS}${HOST_A}/wiki/中文，再点]`,
      links: [[`${HTTPS}${HOST_A}/wiki/中文`, `${HTTPS}${HOST_A}/wiki/中文`]],
    },
    { name: "带账号密码的网址", input: `[见 ${HTTPS}user:pass@${HOST_A}/?next=${URL_Y} 好`, links: [] },
    { name: "带隐藏字符的网址", input: `[见 ${HTTPS}${HOST_A}/\u200b/x]`, links: [] },
  ])("$name", ({ input, links }) => {
    expect(originalNames.size).toBeGreaterThan(0);
    const root = renderSafeMarkdown(input);
    expect(readLinks(root)).toEqual(links);
    expect(root.textContent).toBe(input);
  });
});
