import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";
import { readTextFile } from "./board-files-test-fixture.ts";

const INDEX_HTML = readTextFile(new URL("../../../index.html", import.meta.url));
const STATUS_BAR_META_RE = /<meta\b[^>]*\bname\s*=\s*["']apple-mobile-web-app-status-bar-style["'][^>]*>/iu;
const HTML_COMMENT_RE = /<!--([\s\S]*?)-->/gu;
const ISSUE_707_RE = /#707\b/u;
const REASON_HINT_RE =
  /(?:black-translucent|translucent|blur|opaque|status[- ]?bar|iOS|状态栏|模糊|发糊|不透明|滚动边缘|页头|标题)/iu;
const NEARBY_COMMENT_LINE_WINDOW = 3;

interface HtmlCommentSpan {
  readonly startLine: number;
  readonly endLine: number;
  readonly body: string;
}

function lineNumberAt(text: string, offset: number): number {
  return text.slice(0, offset).split("\n").length;
}

function stripCommentsPreservingLines(html: string): string {
  return html.replace(HTML_COMMENT_RE, (match) => match.replace(/[^\n]/gu, " "));
}

function extractHtmlComments(html: string): readonly HtmlCommentSpan[] {
  const spans: HtmlCommentSpan[] = [];
  for (const match of html.matchAll(HTML_COMMENT_RE)) {
    const start = match.index;
    spans.push({
      startLine: lineNumberAt(html, start),
      endLine: lineNumberAt(html, start + match[0].length),
      body: (match[1] ?? "").trim(),
    });
  }
  return spans;
}

describe("#707 iOS standalone status bar style guard", () => {
  it("locks apple-mobile-web-app-status-bar-style to black while keeping viewport-fit=cover", async () => {
    const win = new Window();
    try {
      const doc = new win.DOMParser().parseFromString(INDEX_HTML, "text/html");

      const statusBarMetas = Array.from(
        doc.querySelectorAll('meta[name="apple-mobile-web-app-status-bar-style" i]'),
      );
      expect(statusBarMetas).toHaveLength(1);
      const statusBarContent = statusBarMetas[0]?.getAttribute("content") ?? "";
      expect(statusBarContent).not.toBe("black-translucent");
      expect(statusBarContent).toBe("black");

      const viewportMetas = Array.from(doc.querySelectorAll('meta[name="viewport" i]'));
      expect(viewportMetas).toHaveLength(1);
      const viewportContent = viewportMetas[0]?.getAttribute("content") ?? "";
      expect(viewportContent).toMatch(/\bviewport-fit\s*=\s*cover\b/iu);
    } finally {
      await win.happyDOM.abort();
    }
  });

  it("documents the reason and #707 in an HTML comment next to apple-mobile-web-app-status-bar-style", () => {
    const metaMatch = STATUS_BAR_META_RE.exec(stripCommentsPreservingLines(INDEX_HTML));
    expect(metaMatch).not.toBeNull();
    const metaStartLine = lineNumberAt(INDEX_HTML, metaMatch?.index ?? 0);
    const metaEndLine = lineNumberAt(
      INDEX_HTML,
      (metaMatch?.index ?? 0) + (metaMatch?.[0].length ?? 0),
    );

    const nearbyComments = extractHtmlComments(INDEX_HTML).filter(
      (comment) =>
        comment.endLine >= metaStartLine - NEARBY_COMMENT_LINE_WINDOW &&
        comment.startLine <= metaEndLine + NEARBY_COMMENT_LINE_WINDOW,
    );
    const nearbyText = nearbyComments.map((comment) => comment.body).join(" ");
    const explanationChars = nearbyText
      .replace(ISSUE_707_RE, "")
      .replace(/[\s:：,，.。;；()（）\-—#]/gu, "");

    expect(
      nearbyComments.length > 0 &&
        ISSUE_707_RE.test(nearbyText) &&
        REASON_HINT_RE.test(nearbyText) &&
        explanationChars.length >= 6,
      "apps/board/index.html must include an HTML comment near apple-mobile-web-app-status-bar-style explaining the reason and referencing #707",
    ).toBe(true);
  });
});
