// #1670：查的是要推的提交里的内容，照本仓库的真实摆法——分工作区、各包有自己的依赖目录、从附属工作目录推。
import { cp, readlink, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  createSampleHookFixture,
  expectAllStepsPassed,
  seedDependencies,
  type HookAcceptanceFixture,
} from "./pre-push-hook-test-fixture.ts";

let fx: HookAcceptanceFixture;

beforeEach(async () => {
  fx = await createSampleHookFixture();
  await seedDependencies(fx);
});

afterEach(async () => {
  await fx.cleanup();
});

async function snapshotAppModules(): Promise<readonly string[]> {
  const root = join(fx.repoDir, "packages/app/node_modules");
  return [
    ...(await readdir(root)),
    await readlink(join(root, "fixture-dep")),
    await readlink(join(root, "@hook-accept/sample")),
  ];
}

it("#1670 各包自己的依赖目录认得到：干净改动推得上去，原来那份依赖一个字不变，临时工作区收掉", async () => {
  const before = await snapshotAppModules();
  const newSha = await fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 2;\n" }, "clean");

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(res.code, res.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(newSha);
  expectAllStepsPassed(res.combined);
  expect(res.combined).not.toContain("未提交改动");
  expect(await snapshotAppModules()).toEqual(before);
  expect(await readdir(join(fx.tempDir, "store/fixture-dep"))).toEqual(["index.d.ts", "index.js", "package.json"]);
  expect((await fx.git(["worktree", "list", "--porcelain"])).match(/^worktree /gmu)).toHaveLength(1);
});

it("#1670 跨包引用查的是要推的提交里的内容，不是工作目录里那份：提交坏、工作目录好时拦下", async () => {
  const baseSha = await fx.remoteRefSha("refs/heads/main");
  const changedFile = join(fx.repoDir, "packages/sample/src/changed.ts");
  await fx.commitFiles({ "packages/sample/src/changed.ts": 'export const changed: string = "x";\n' }, "breaks app");
  await writeFile(changedFile, "export const changed = 1;\n", "utf8");

  const bad = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(bad.code, bad.combined).not.toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(baseSha);
  expect(bad.combined).toContain("packages/app/src/use.ts");
  expect(bad.combined).not.toContain("Cannot find module");
});

it("#1670 跨包引用查的是要推的提交里的内容，不是工作目录里那份：提交好、工作目录坏时放行", async () => {
  const changedFile = join(fx.repoDir, "packages/sample/src/changed.ts");
  const goodSha = await fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 3;\n" }, "fixed");
  await writeFile(changedFile, 'export const changed: string = "only in worktree";\n', "utf8");

  const good = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(good.code, good.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(goodSha);
  expectAllStepsPassed(good.combined);
});

async function setupLinkedWorktreeWithBadSideBranch(): Promise<string> {
  await fx.git(["checkout", "-q", "-b", "side"]);
  await fx.commitFiles({ "packages/sample/src/misplaced.ts": "export const added = 2;\n" }, "bad side");
  await fx.git(["checkout", "-q", "feat/hook-check"]);
  const linked = join(fx.tempDir, "linked");
  await fx.git(["worktree", "add", "-q", linked, "main"]);
  await seedDependencies(fx, linked);
  await cp(join(fx.repoDir, ".gitleaks.toml"), join(linked, ".gitleaks.toml"));
  return linked;
}

it("#1670 从附属工作目录推另一条分支：坏分支被拦下且远端没动", async () => {
  const baseSha = await fx.remoteRefSha("refs/heads/main");
  const linked = await setupLinkedWorktreeWithBadSideBranch();

  const bad = await fx.runGitPush(["origin", "side:refs/heads/main"], undefined, linked);
  expect(bad.code, bad.combined).not.toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(baseSha);
  expect(bad.combined).toMatch(/✗ check:layout/u);
  expect(bad.combined).toContain("packages/sample/src/misplaced.ts");
  // 临时工作区是干净的：带着原工作目录的暂存区去查才会说有改动。
  expect(bad.combined).not.toContain("有未提交改动");
});

it("#1670 从附属工作目录推另一条分支：好分支推得上去", async () => {
  const linked = await setupLinkedWorktreeWithBadSideBranch();

  const good = await fx.runGitPush(["origin", "main:refs/heads/other"], undefined, linked);
  expect(good.code, good.combined).toBe(0);
  expectAllStepsPassed(good.combined);
});

it("#1670 工作目录里删掉了一个包（没提交）：查的还是要推的提交，照样九步全过", async () => {
  const newSha = await fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 4;\n" }, "clean");
  await rm(join(fx.repoDir, "packages/sample"), { recursive: true });

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(res.code, res.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(newSha);
  expectAllStepsPassed(res.combined);
});

it("#1670 一次推两条分支，前一条干净、后一条有毛病：整次拦下，一条都不推上去", async () => {
  await fx.git(["branch", "aa-good"]);
  await fx.commitFiles({ "packages/sample/src/changed.ts": 'export const changed: number = "x";\n' }, "bad");
  await fx.git(["branch", "zz-bad"]);

  const res = await fx.runGitPush(["origin", "aa-good", "zz-bad"]);
  expect(res.code, res.combined).not.toBe(0);
  expectAllStepsPassed(res.combined);
  expect(res.combined).toMatch(/✗ tsc（根类型检查）/u);
  expect(await fx.remoteRefSha("refs/heads/aa-good")).toBeNull();
  expect(await fx.remoteRefSha("refs/heads/zz-bad")).toBeNull();
});
