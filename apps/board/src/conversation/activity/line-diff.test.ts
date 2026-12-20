import { expect, it } from "vitest";
import { computeLineDiff } from "./line-diff.ts";

it("computes context, removed, and added lines with accurate old and new line numbers", () => {
  const before = "const a = 1;\nconst b = 2;\nconst c = 3;\n";
  const after = "const a = 1;\nconst b = 20;\nconst d = 4;\nconst c = 3;\n";
  const diff = computeLineDiff(before, after);

  expect(diff.removedCount).toBe(1);
  expect(diff.addedCount).toBe(2);
  expect(diff.lines).toEqual([
    { kind: "context", oldLine: 1, newLine: 1, text: "const a = 1;" },
    { kind: "removed", oldLine: 2, newLine: null, text: "const b = 2;" },
    { kind: "added", oldLine: null, newLine: 2, text: "const b = 20;" },
    { kind: "added", oldLine: null, newLine: 3, text: "const d = 4;" },
    { kind: "context", oldLine: 3, newLine: 4, text: "const c = 3;" },
  ]);
});

it("handles empty inputs and identical multiline text", () => {
  expect(computeLineDiff("", "")).toEqual({
    lines: [],
    addedCount: 0,
    removedCount: 0,
  });

  const addedOnly = computeLineDiff("", "line 1\nline 2");
  expect(addedOnly.addedCount).toBe(2);
  expect(addedOnly.removedCount).toBe(0);
  expect(addedOnly.lines.map((l) => l.newLine)).toEqual([1, 2]);

  const same = computeLineDiff("a\r\nb", "a\nb");
  expect(same.addedCount).toBe(0);
  expect(same.removedCount).toBe(0);
  expect(same.lines).toHaveLength(2);
});

it("falls back cleanly when middle section exceeds the LCS matrix budget", () => {
  const beforeLines = Array.from({ length: 500 }, (...args) => `old-${String(args[1])}`);
  const afterLines = Array.from({ length: 500 }, (...args) => `new-${String(args[1])}`);
  const diff = computeLineDiff(
    ["shared-top", ...beforeLines, "shared-bottom"].join("\n"),
    ["shared-top", ...afterLines, "shared-bottom"].join("\n"),
  );

  expect(diff.lines[0]).toEqual({
    kind: "context",
    oldLine: 1,
    newLine: 1,
    text: "shared-top",
  });
  expect(diff.lines[diff.lines.length - 1]).toEqual({
    kind: "context",
    oldLine: 502,
    newLine: 502,
    text: "shared-bottom",
  });
  expect(diff.removedCount).toBe(500);
  expect(diff.addedCount).toBe(500);
});
