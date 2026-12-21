import { expect, it } from "vitest";
import { StartSideTaskInputSchema } from "./side-schemas.ts";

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
