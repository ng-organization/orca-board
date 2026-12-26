import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildBoardUnlessFresh, computeBoardInputFingerprint } from "./real-verify-board-build.ts";

let root = "";
let distDir = "";
let builds = 0;

async function fakeBuild(): Promise<void> {
  builds += 1;
  await mkdir(distDir, { recursive: true });
  await writeFile(join(distDir, "index.html"), "<html></html>");
}

async function run(): Promise<boolean> {
  return buildBoardUnlessFresh({ repoRoot: join(root, "repo"), boardDistDir: distDir, build: fakeBuild });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "rv-board-build-"));
  const repo = join(root, "repo");
  for (const dir of ["apps/board/src", "packages/contract", "packages/i18n"]) {
    await mkdir(join(repo, dir), { recursive: true });
  }
  await writeFile(join(repo, "apps/board/src/main.ts"), "a");
  await writeFile(join(repo, "packages/contract/package.json"), "{}");
  await writeFile(join(repo, "packages/i18n/package.json"), "{}");
  await writeFile(join(repo, "pnpm-lock.yaml"), "lock");
  distDir = join(root, "instance", "board-dist");
  builds = 0;
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("skips the second build when inputs are unchanged", async () => {
  expect(await run()).toBe(true);
  expect(existsSync(join(distDir, ".build-fingerprint"))).toBe(true);
  expect(await run()).toBe(false);
  expect(builds).toBe(1);
});

it("rebuilds when a front-end input changes", async () => {
  await run();
  await writeFile(join(root, "repo/apps/board/src/main.ts"), "changed-content");
  expect(await run()).toBe(true);
  expect(builds).toBe(2);
});

it("rebuilds when the built output is missing", async () => {
  await run();
  await rm(distDir, { recursive: true, force: true });
  expect(await run()).toBe(true);
  expect(builds).toBe(2);
});

it("fingerprint ignores node_modules and dist under inputs", async () => {
  const before = await computeBoardInputFingerprint(join(root, "repo"));
  await mkdir(join(root, "repo/apps/board/node_modules"), { recursive: true });
  await writeFile(join(root, "repo/apps/board/node_modules/x.js"), "x");
  expect(await computeBoardInputFingerprint(join(root, "repo"))).toBe(before);
});
