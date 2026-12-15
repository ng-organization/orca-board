// @vitest-environment happy-dom
import { t } from "@orca-board/i18n";
import { cleanup, render, within } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import {
  SafeMarkdown,
  createRehypeSafeMarkdown,
  isSafeMarkdownHref,
  safeUrlTransform,
  type HastTreeNode,
} from "./SafeMarkdown.tsx";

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

it("degrades inner links inside an outer anchor to plain spans so nested anchors never render", () => {
  const outerUrl = `${HTTPS}outer.${HOST}`;
  const innerUrl = `${HTTPS}inner.${HOST}`;

  const autolinkRoot = renderSafeMarkdown(`[outer <${innerUrl}>](${outerUrl})`);
  expect(autolinkRoot.querySelector("a a")).toBeNull();
  const autolinkAnchors = Array.from(autolinkRoot.querySelectorAll("a"));
  expect(autolinkAnchors).toHaveLength(1);
  expect(autolinkAnchors[0]?.getAttribute("href")).toBe(outerUrl);
  expect(autolinkRoot.textContent).toBe(`outer ${innerUrl}`);
  const innerSpan = autolinkAnchors[0]?.querySelector("span");
  expect(innerSpan?.textContent).toBe(innerUrl);
  expect(innerSpan?.attributes.length).toBe(0);

  const gfmBareRoot = renderSafeMarkdown(`[outer ${innerUrl} tail](${outerUrl})`);
  expect(gfmBareRoot.querySelector("a a")).toBeNull();
  expect(gfmBareRoot.querySelector("a")?.getAttribute("href")).toBe(outerUrl);
  expect(gfmBareRoot.textContent).toBe(`outer ${innerUrl} tail`);

  const bracketRoot = renderSafeMarkdown(`[outer [inner](${innerUrl})](${outerUrl})`);
  expect(bracketRoot.querySelector("a a")).toBeNull();
  expect(bracketRoot.querySelector("a")?.getAttribute("href")).toBe(innerUrl);
  expect(bracketRoot.textContent).toBe(`[outer inner](${outerUrl})`);

  const unsafeOuterRoot = renderSafeMarkdown(`[outer <${innerUrl}>](#section)`);
  expect(unsafeOuterRoot.querySelector("a a")).toBeNull();
  expect(unsafeOuterRoot.querySelector("a")?.getAttribute("href")).toBe(innerUrl);
  expect(unsafeOuterRoot.textContent).toBe(`outer ${innerUrl}`);
});

it("allowlists text HAST nodes, unwraps unknown container children, and drops comment or unknown leaf nodes", () => {
  const outerUrl = `${HTTPS}outer.${HOST}`;
  const innerUrl = `${HTTPS}inner.${HOST}`;
  const tree: HastTreeNode = {
    type: "root",
    children: [
      { type: "comment", value: "secret comment" },
      { type: "doctype" },
      {
        type: "element",
        tagName: "a",
        properties: { href: outerUrl },
        children: [
          { type: "text", value: "lead " },
          {
            type: "unknownContainer",
            children: [
              { type: "comment", value: "ignored" },
              {
                type: "element",
                tagName: "a",
                properties: { href: innerUrl },
                children: [{ type: "text", value: "nested" }],
              },
            ],
          },
        ],
      },
    ],
  };
  createRehypeSafeMarkdown()()(tree);
  expect(tree.children).toEqual([
    {
      type: "element",
      tagName: "a",
      properties: { href: outerUrl, target: "_blank", rel: "noopener noreferrer" },
      children: [
        { type: "text", value: "lead " },
        {
          type: "element",
          tagName: "span",
          properties: {},
          children: [{ type: "text", value: "nested" }],
        },
      ],
    },
  ]);
});
