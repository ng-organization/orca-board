import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { classifyProtectedPath } from "@orca-board/leak-scan";
import { expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

const MOVES = [
  { from: "apps/cli/src/acceptance/serve.e2e.test.ts", to: "apps/cli/src/system-service/serve-command.acceptance.e2e.test.ts", subject: "apps/cli/src/system-service/serve-command.ts", cases: 3, expects: 8 },
  { from: "tools/release/acceptance/staging.e2e.test.ts", to: "tools/release/packaging/staging.acceptance.e2e.test.ts", subject: "tools/release/packaging/staging.ts", cases: 3, expects: 5 },
] as const;

function gitDir(): string {
  const dotGit = join(REPO_ROOT, ".git");
  if (statSync(dotGit).isDirectory()) return dotGit;
  const pointer = /^gitdir:\s*(.+)$/mu.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim() ?? "";
  return resolve(REPO_ROOT, pointer);
}

function readVarint(buf: Buffer, start: number): { readonly value: number; readonly next: number } {
  let offset = start;
  let byte = buf[offset] ?? 0;
  offset += 1;
  let value = byte & 0x7f;
  while ((byte & 0x80) !== 0) {
    byte = buf[offset] ?? 0;
    offset += 1;
    value = ((value + 1) * 128) + (byte & 0x7f);
  }
  return { value, next: offset };
}

function trackedPaths(): string[] {
  const buf = readFileSync(join(gitDir(), "index"));
  expect(buf.toString("latin1", 0, 4)).toBe("DIRC");
  const version = buf.readUInt32BE(4);
  expect([2, 3, 4]).toContain(version);
  const paths: string[] = [];
  let previous = Buffer.alloc(0);
  let offset = 12;
  for (let i = 0; i < buf.readUInt32BE(8); i += 1) {
    const entryStart = offset;
    const extended = version >= 3 && (buf.readUInt16BE(offset + 60) & 0x4000) !== 0;
    offset += extended ? 64 : 62;
    const strip = version === 4 ? readVarint(buf, offset) : { value: previous.length, next: offset };
    const nameEnd = buf.indexOf(0, strip.next);
    const name = Buffer.concat([previous.subarray(0, previous.length - strip.value), buf.subarray(strip.next, nameEnd)]);
    paths.push(name.toString("utf8"));
    previous = name;
    offset = version === 4 ? nameEnd + 1 : entryStart + (Math.floor((nameEnd - entryStart + 8) / 8) * 8);
  }
  return paths;
}

function countCalls(text: string, callee: RegExp): number {
  return [...text.matchAll(new RegExp(`(?<![\\w.$])(?:${callee.source})\\(`, "gu"))].length;
}

it("criterion 2 + 3: the git index reader sees the real tracked tree (sanity check for the tests below)", () => {
  const paths = trackedPaths();
  expect(paths.length).toBeGreaterThan(500);
  expect(paths).toContain("package.json");
  expect(paths).toContain("tools/layout/check-layout.ts");
  expect(paths).toContain("packages/leak-scan/src/leak-guard/protected-paths.ts");
});

it.each(MOVES)("criterion 2: $from now sits next to $subject as $to (old path gone, new path tracked and protected)", ({ from, to, subject }) => {
  const paths = trackedPaths();
  expect(paths).toContain(subject);
  expect(paths).not.toContain(from);
  expect(existsSync(join(REPO_ROOT, from))).toBe(false);
  expect(paths).toContain(to);
  expect(classifyProtectedPath(to)).toEqual({ kind: "full", category: "acceptance_test" });
});

it.each(MOVES)("criterion 2: $to keeps the same number of test cases ($cases) and expect( calls ($expects) as before the move", ({ to, cases, expects }) => {
  const file = join(REPO_ROOT, to);
  expect(existsSync(file)).toBe(true);
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  expect(countCalls(text, /it|test|it\.each|test\.each/u)).toBe(cases);
  expect(countCalls(text, /expect/u)).toBe(expects);
});

it("criterion 3: no tracked path contains an acceptance/ directory", () => {
  const offenders = trackedPaths().filter((path) => path.split("/").slice(0, -1).includes("acceptance"));
  expect(offenders).toEqual([]);
});
