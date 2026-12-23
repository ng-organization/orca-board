import { describe, expect, it } from "vitest";
import {
  normalizeConversationCompareText,
  stripEdgeImagePlaceholders,
  stripTrailingPathLines,
} from "./owner-image-placeholder.ts";

describe("owner-image-placeholder", () => {
  it("strips single and multiple leading or trailing [Image #N] placeholders while preserving inline mentions", () => {
    expect(stripEdgeImagePlaceholders("[Image #1] 请看这张截图")).toEqual({
      text: "请看这张截图",
      removedCount: 1,
    });
    expect(stripEdgeImagePlaceholders("[Image #2] [Image #3] 两张图对比一下")).toEqual({
      text: "两张图对比一下",
      removedCount: 2,
    });
    expect(stripEdgeImagePlaceholders("两张图对比一下\n\n[Image #4]\n[Image #5]")).toEqual({
      text: "两张图对比一下",
      removedCount: 2,
    });
    expect(stripEdgeImagePlaceholders("[Image #1] [Image #2]")).toEqual({
      text: "",
      removedCount: 2,
    });
    expect(stripEdgeImagePlaceholders("[Image #3] 请对比上面的 [Image #1] 与新图")).toEqual({
      text: "请对比上面的 [Image #1] 与新图",
      removedCount: 1,
    });
    expect(stripEdgeImagePlaceholders("[Image #] [Image #abc] 正文 [NotImage #1]")).toEqual({
      text: "[Image #] [Image #abc] 正文 [NotImage #1]",
      removedCount: 0,
    });
  });

  it("handles tens of thousands of leading and trailing [Image #N] placeholders in O(n) linear time", () => {
    const countEachSide = 20_000;
    const leading = [...Array(countEachSide).keys()].map((i) => `[Image #${String(i + 1)}]`).join(" ");
    const trailing = [...Array(countEachSide).keys()].map((i) => `[Image #${String(i + 1)}]`).join("\n");
    const input = `  ${leading}\n  保留正文与中间 [Image #99] 引用  \r\n${trailing}  `;

    const startedMs = performance.now();
    const result = stripEdgeImagePlaceholders(input);
    const elapsedMs = performance.now() - startedMs;

    expect(result).toEqual({
      text: "保留正文与中间 [Image #99] 引用",
      removedCount: countEachSide * 2,
    });
    expect(elapsedMs).toBeLessThan(250);
  });

  it("strips trailing staged file path lines when count matches", () => {
    expect(stripTrailingPathLines("check\n\n/tmp/staged/a.png", 1)).toBe("check");
    expect(stripTrailingPathLines("check\r\n\r\n~/staged/a.png\r\n/tmp/b.png\n", 2)).toBe("check");
    expect(stripTrailingPathLines("/tmp/staged/only.png", 1)).toBe("");
    expect(stripTrailingPathLines("check\nnot-a-path", 1)).toBeNull();
    expect(stripTrailingPathLines("check\n/tmp/only-one.png", 2)).toBeNull();
    expect(normalizeConversationCompareText("  a \r\n  b  ")).toBe("a b");
  });
});
