// @vitest-environment happy-dom
import { t, type Locale } from "@orca-board/i18n";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { SafeMarkdown } from "./SafeMarkdown.tsx";

const HTTPS = ["https", "://"].join("");
const HOST = ["example", "com"].join(".");
const JS_SCHEME = ["java", "script:"].join("");

afterEach(() => {
  cleanup();
});

function renderSafeMarkdown(markdown: string, locale: Locale = "zh-CN"): HTMLElement {
  const { container } = render(
    <SafeMarkdown
      content={t(locale, "conversation.raw_text", { text: markdown })}
      locale={locale}
    />,
  );
  const root = container.firstElementChild;
  if (!(root instanceof HTMLElement)) {
    throw new Error("SafeMarkdown root missing");
  }
  return root;
}

function readTagTexts(root: HTMLElement, selector: string): readonly string[] {
  return Array.from(root.querySelectorAll(selector)).map((el) => el.textContent);
}

it.each([
  { label: "中文句号结尾", markdown: "**结论。**后文", expectedStrong: ["结论。"], expectedText: "结论。后文" },
  { label: "中文引号包裹", markdown: "**「引号」**后文", expectedStrong: ["「引号」"], expectedText: "「引号」后文" },
  { label: "前后紧贴汉字", markdown: "前文**加粗**后文", expectedStrong: ["加粗"], expectedText: "前文加粗后文" },
  { label: "省略号加句号复现样例", markdown: "**……。**第二组……", expectedStrong: ["……。"], expectedText: "……。第二组……" },
  { label: "中文括号紧挨", markdown: "**（说明）**后文", expectedStrong: ["（说明）"], expectedText: "（说明）后文" },
  { label: "汉字后接中文括号加粗", markdown: "前文**（说明）**后文", expectedStrong: ["（说明）"], expectedText: "前文（说明）后文" },
  { label: "中文顿号结尾", markdown: "**甲、乙、**后文", expectedStrong: ["甲、乙、"], expectedText: "甲、乙、后文" },
  { label: "中文冒号结尾", markdown: "**注意：**后文", expectedStrong: ["注意："], expectedText: "注意：后文" },
  { label: "中文冒号后接句号加粗", markdown: "前文：**结论。**后文", expectedStrong: ["结论。"], expectedText: "前文：结论。后文" },
  { label: "中文感叹号结尾", markdown: "**重点！**后文", expectedStrong: ["重点！"], expectedText: "重点！后文" },
  { label: "中文问号结尾", markdown: "**问题？**后文", expectedStrong: ["问题？"], expectedText: "问题？后文" },
])("验收标准 1（中文加粗）：$label 渲染出 strong 且不留字面 **", ({ markdown, expectedStrong, expectedText }) => {
  const root = renderSafeMarkdown(markdown, "zh-CN");
  expect(readTagTexts(root, "strong")).toEqual(expectedStrong);
  expect(root.textContent).toBe(expectedText);
  expect(root.textContent).not.toContain("**");
});

it.each([
  { label: "中文句号斜体", markdown: "*斜体。*后文", expectedEm: ["斜体。"], expectedText: "斜体。后文" },
  { label: "中文引号斜体", markdown: "*「引号」*后文", expectedEm: ["「引号」"], expectedText: "「引号」后文" },
  { label: "汉字后接中文括号斜体", markdown: "前文*（说明）*后文", expectedEm: ["（说明）"], expectedText: "前文（说明）后文" },
])("验收标准 2（中文斜体）：$label 渲染出 em 且不留字面 *", ({ markdown, expectedEm, expectedText }) => {
  const root = renderSafeMarkdown(markdown, "zh-CN");
  expect(readTagTexts(root, "em")).toEqual(expectedEm);
  expect(root.textContent).toBe(expectedText);
  expect(root.textContent).not.toContain("*");
});

it.each([
  { label: "中文句号删除线", markdown: "~~删除。~~后文", expectedDel: ["删除。"], expectedText: "删除。后文" },
  { label: "中文引号删除线", markdown: "~~「引号」~~后文", expectedDel: ["「引号」"], expectedText: "「引号」后文" },
  { label: "汉字后接中文括号删除线", markdown: "前文~~（说明）~~后文", expectedDel: ["（说明）"], expectedText: "前文（说明）后文" },
])("验收标准 2（中文删除线）：$label 渲染出 del 且不留字面 ~~", ({ markdown, expectedDel, expectedText }) => {
  const root = renderSafeMarkdown(markdown, "zh-CN");
  expect(readTagTexts(root, "del")).toEqual(expectedDel);
  expect(root.textContent).toBe(expectedText);
  expect(root.textContent).not.toContain("~~");
});

it("验收标准 3（英文写法不变）：英文加粗、斜体、删除线正常解析且词内下划线不误解析为斜体", () => {
  const root = renderSafeMarkdown("**bold** and *italic* and ~~strike~~ with foo_bar_baz", "en");
  expect(readTagTexts(root, "strong")).toEqual(["bold"]);
  expect(readTagTexts(root, "em")).toEqual(["italic"]);
  expect(readTagTexts(root, "del")).toEqual(["strike"]);
  expect(root.textContent).toBe("bold and italic and strike with foo_bar_baz");
});

it("验收标准 3（代码边界不变）：行内代码与代码块内的星号和波浪线不被误解析", () => {
  const inlineRoot = renderSafeMarkdown(
    "行内代码 `**结论。**后文` 与 `*斜体。*后文` 和 `~~删除。~~后文` 保持原样",
    "zh-CN",
  );
  expect(inlineRoot.querySelectorAll("strong")).toHaveLength(0);
  expect(inlineRoot.querySelectorAll("em")).toHaveLength(0);
  expect(inlineRoot.querySelectorAll("del")).toHaveLength(0);
  expect(readTagTexts(inlineRoot, "code")).toEqual(["**结论。**后文", "*斜体。*后文", "~~删除。~~后文"]);

  const fencedMarkdown = [
    "```markdown",
    "**结论。**后文",
    "*斜体。*后文",
    "~~删除。~~后文",
    "```",
  ].join("\n");
  const blockRoot = renderSafeMarkdown(fencedMarkdown, "zh-CN");
  expect(blockRoot.querySelectorAll("strong")).toHaveLength(0);
  expect(blockRoot.querySelectorAll("em")).toHaveLength(0);
  expect(blockRoot.querySelectorAll("del")).toHaveLength(0);
  const blockCode = blockRoot.querySelector("pre code");
  expect(blockCode).not.toBeNull();
  expect(blockCode?.textContent).toContain("**结论。**后文");
  expect(blockCode?.textContent).toContain("*斜体。*后文");
  expect(blockCode?.textContent).toContain("~~删除。~~后文");
});

it("验收标准 3（安全边界不变）：危险协议链接与原始 HTML 仍按现有消毒规则处理", () => {
  const dangerousHref = `${JS_SCHEME}alert(1)`;
  const safeHref = `${HTTPS}${HOST}/docs`;
  const unsafeImgSrc = `${HTTPS}${HOST}/pixel.png`;
  const markdown = [
    `[危险链接](${dangerousHref}) 与 [安全链接](${safeHref})`,
    "",
    "<script>alert(1)</script>",
    `<img src="${unsafeImgSrc}" onerror="alert(1)" />`,
  ].join("\n");

  const root = renderSafeMarkdown(markdown, "zh-CN");
  const anchors = Array.from(root.querySelectorAll("a"));
  expect(anchors).toHaveLength(1);
  expect(anchors[0]?.getAttribute("href")).toBe(safeHref);
  expect(anchors[0]?.textContent).toBe("安全链接");
  expect(root.textContent).toContain("危险链接");
  expect(root.querySelector("script")).toBeNull();
  expect(root.querySelector("img")).toBeNull();
  expect(Array.from(root.querySelectorAll("*")).filter((el) => el.hasAttribute("onerror"))).toEqual([]);
});
