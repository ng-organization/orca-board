// @vitest-environment happy-dom
import { t } from "@orca-board/i18n";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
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
});
