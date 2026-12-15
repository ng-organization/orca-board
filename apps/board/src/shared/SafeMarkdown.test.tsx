// @vitest-environment happy-dom
import { t } from "@orca-board/i18n";
import { cleanup, render, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { SafeMarkdown, isSafeMarkdownHref, safeUrlTransform } from "./SafeMarkdown.tsx";

const HTTPS = ["https", "://"].join("");
const HTTP = ["http", "://"].join("");
const HOST = ["example", "com"].join(".");
const MAILTO = ["mailto", ":"].join("");
const IRC_SCHEME = ["irc", "://"].join("");
const XMPP_SCHEME = ["xmpp", ":"].join("");

afterEach(() => {
  cleanup();
});

function renderSafeMarkdown(markdown: string, codeBlockClassName?: string): HTMLElement {
  const { container } = render(
    <SafeMarkdown
      content={t("en", "conversation.raw_text", { text: markdown })}
      {...(codeBlockClassName !== undefined ? { codeBlockClassName } : {})}
    />,
  );
  const root = container.firstElementChild;
  if (!(root instanceof HTMLElement)) {
    throw new Error("SafeMarkdown root missing");
  }
  return root;
}

it("validates allowlisted protocols and rejects relative, anchor, control-char, and exotic schemes", () => {
  const safeDoc = `${HTTPS}${HOST}/path?q=1`;
  const safeHttp = `${HTTP}${HOST}`;
  const safeMail = `${MAILTO}team@${HOST}`;
  expect(isSafeMarkdownHref(safeDoc)).toBe(true);
  expect(isSafeMarkdownHref(safeHttp)).toBe(true);
  expect(isSafeMarkdownHref(safeMail)).toBe(true);
  expect(isSafeMarkdownHref(MAILTO)).toBe(false);
  expect(isSafeMarkdownHref(`${HTTPS}${HOST}/\u0007bell`)).toBe(false);
  expect(isSafeMarkdownHref("/relative/path")).toBe(false);
  expect(isSafeMarkdownHref("#section")).toBe(false);
  expect(isSafeMarkdownHref(`${XMPP_SCHEME}user@${HOST}`)).toBe(false);
  expect(isSafeMarkdownHref(`${IRC_SCHEME}irc.${HOST}/chan`)).toBe(false);
  expect(
    safeUrlTransform(safeDoc, "href", {
      type: "element",
      tagName: "a",
      properties: {},
      children: [],
    }),
  ).toBe(safeDoc);
  expect(
    safeUrlTransform(`${HTTPS}${HOST}/x.png`, "src", {
      type: "element",
      tagName: "img",
      properties: {},
      children: [],
    }),
  ).toBe("");
});

it("converts table column alignments to data-align attributes inside a scroll wrapper without inline styles", () => {
  const root = renderSafeMarkdown("| Left | Center | Right |\n| :-- | :-: | --: |\n| a | b | c |");
  const wrap = root.querySelector(".safe-markdown-table-wrap");
  expect(wrap).not.toBeNull();
  const headers = Array.from(root.querySelectorAll("th"));
  expect(headers.map((th) => th.getAttribute("data-align"))).toEqual(["left", "center", "right"]);
  const cells = Array.from(root.querySelectorAll("td"));
  expect(cells.map((td) => td.getAttribute("data-align"))).toEqual(["left", "center", "right"]);
  expect(Array.from(root.querySelectorAll("*")).filter((el) => el.hasAttribute("style"))).toEqual([]);
});

it("handles empty-alt images safely for both allowlisted and unsafe destinations, and unwraps footnote hash links", () => {
  const diagramUrl = `${HTTPS}${HOST}/diagram.png`;
  const safeImg = renderSafeMarkdown(`![](${diagramUrl})`);
  expect(safeImg.querySelector("img")).toBeNull();
  const link = within(safeImg).getByRole("link", { name: diagramUrl });
  expect(link.getAttribute("href")).toBe(diagramUrl);

  const titledImg = renderSafeMarkdown('![](data:image/png;base64,AAAA "Fallback Title")');
  expect(titledImg.querySelector("img")).toBeNull();
  expect(titledImg.querySelector("a")).toBeNull();
  expect(titledImg.textContent).toContain("Fallback Title");

  const emptyUnsafeImg = renderSafeMarkdown("Before ![](data:image/png;base64,AAAA) After");
  expect(emptyUnsafeImg.querySelector("img")).toBeNull();
  expect(emptyUnsafeImg.querySelector("a")).toBeNull();
  expect(emptyUnsafeImg.textContent).toContain("Before");
  expect(emptyUnsafeImg.textContent).toContain("After");

  const footnote = renderSafeMarkdown("Claim[^1]\n\n[^1]: Note text");
  expect(footnote.querySelector("a")).toBeNull();
  expect(footnote.textContent).toContain("Note text");
});

it("applies optional codeBlockClassName to fenced code blocks without affecting inline code", () => {
  const root = renderSafeMarkdown("Use `inline()` or:\n\n```ts\nrun();\n```", "message-code-block");
  const pre = root.querySelector("pre.message-code-block");
  expect(pre).not.toBeNull();
  const inlineCodes = Array.from(root.querySelectorAll("code")).filter((el) => el.closest("pre") === null);
  expect(inlineCodes).toHaveLength(1);
  expect(inlineCodes[0]?.classList.contains("message-code-block")).toBe(false);
});
