import { expect, it } from "vitest";
import { StartSideTaskInputSchema } from "./side-contract.ts";

const BASE = { role: "researcher", purpose: "p", prompt: "x" };

it("accepts absolute outputFile/cwd and a plain marker", () => {
  expect(
    StartSideTaskInputSchema.safeParse({ ...BASE, outputFile: "/a/b/report.md", cwd: "/a/b", marker: "DONE" }).success,
  ).toBe(true);
});

it("rejects control characters in outputFile, cwd and marker", () => {
  for (const field of ["outputFile", "cwd", "marker"]) {
    for (const bad of ["/a\0b", "/a\rb", "/a\nb", "/a\u0007b"]) {
      expect({ field, bad, ok: StartSideTaskInputSchema.safeParse({ ...BASE, [field]: bad }).success }).toEqual({ field, bad, ok: false });
    }
  }
});

it("rejects relative paths and '..' segments in outputFile and cwd", () => {
  for (const field of ["outputFile", "cwd"]) {
    for (const bad of ["report.md", "./report.md", "/a/../etc/passwd", "/a/..", "/.."]) {
      expect({ field, bad, ok: StartSideTaskInputSchema.safeParse({ ...BASE, [field]: bad }).success }).toEqual({ field, bad, ok: false });
    }
  }
});

it("rejects leading/trailing control characters before trimming", () => {
  const cases: readonly (readonly [string, string])[] = [["outputFile", "\n/a/b.md"], ["cwd", "\t/a"], ["cwd", "/a\n"], ["marker", "\tDONE"], ["marker", "DONE\n"]];
  for (const [field, bad] of cases) {
    expect({ field, bad, ok: StartSideTaskInputSchema.safeParse({ ...BASE, [field]: bad }).success }).toEqual({ field, bad, ok: false });
  }
});

it("rejects directory-shaped outputFile but still allows cwd '/'-free absolute dirs", () => {
  for (const bad of ["/", "/a/b/", "//"]) {
    expect({ bad, ok: StartSideTaskInputSchema.safeParse({ ...BASE, outputFile: bad }).success }).toEqual({ bad, ok: false });
  }
  expect(StartSideTaskInputSchema.safeParse({ ...BASE, cwd: "/a/b/" }).success).toBe(true);
});

it("keeps length limits on the input side", () => {
  expect(StartSideTaskInputSchema.safeParse({ ...BASE, marker: "m".repeat(121) }).success).toBe(false);
  expect(StartSideTaskInputSchema.safeParse({ ...BASE, outputFile: `/${"a".repeat(1024)}` }).success).toBe(false);
  expect(StartSideTaskInputSchema.safeParse({ ...BASE, marker: "" }).success).toBe(false);
});
