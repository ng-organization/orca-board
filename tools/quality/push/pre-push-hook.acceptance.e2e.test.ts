// #1670 验收预写：推送前的钩子（.githooks/pre-push）自动跑检查命令。
// 覆盖：lint/类型拦截与说明、没改过的文件不拦、查的是要推的提交而不是工作目录、没装依赖/超时放行并说明、
// 防泄露失败不跑、删远端分支/只推标签不跑、直接 node 起不经过 pnpm。
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  PUSH_CHECK_ENTRY_REL,
  REPO_ROOT,
  createHookAcceptanceFixture,
  writeShimBinDir,
  type HookAcceptanceFixture,
} from "./pre-push-hook-test-fixture.ts";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";

let fx: HookAcceptanceFixture;

const SAMPLE_BASE_FILES: Readonly<Record<string, string>> = {
  "package.json": '{"name":"hook-accept","private":true,"type":"module"}\n',
  "tsconfig.json": '{"compilerOptions":{"noEmit":true,"strict":true,"target":"ES2022","module":"ESNext","moduleResolution":"bundler"},"include":["packages/**/*.ts"]}\n',
  "apps/board/tsconfig.json": '{"compilerOptions":{"noEmit":true,"strict":true,"target":"ES2022","module":"ESNext","moduleResolution":"bundler"},"include":["src/**/*.tsx"]}\n',
  "eslint.config.ts": 'export default [{ files: ["**/*.ts"], rules: { "no-unused-vars": "error" } }];\n',
  "packages/sample/src/unchanged.ts": "const unusedInUnchanged = 1;\nexport const ok = 1;\n",
  "packages/sample/src/changed.ts": "export const changed = 1;\n",
  "apps/board/src/BoardView.tsx": 'export function BoardView(): string { return "ok"; }\n',
  "GLOSSARY.md": "# orca-board\n",
  "tools/quality/knip.json": "{}\n",
  ".dependency-cruiser.mjs": "export default { forbidden: [] };\n",
};

beforeEach(async () => {
  fx = await createHookAcceptanceFixture();
  await fx.commitFiles(SAMPLE_BASE_FILES, "base");
  await fx.git(["push", "--no-verify", "-q", "-u", "origin", "main"]);
  await fx.git(["checkout", "-q", "-b", "feat/hook-check"]);
});

afterEach(async () => {
  await fx.cleanup();
});

async function seedRealNodeModules(): Promise<void> {
  await symlink(join(REPO_ROOT, "node_modules"), join(fx.repoDir, "node_modules"), "dir");
}

it("#1670 改过的文件 lint 不过时推不出去，屏幕写清哪一步、哪个文件、怎么修", async () => {
  await seedRealNodeModules();
  const baseSha = await fx.remoteRefSha("refs/heads/main");
  await fx.commitFiles({ "packages/sample/src/changed.ts": "const unusedInChanged = 2;\nexport const changed = 2;\n" }, "lint bad");

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(res.code, res.combined).not.toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(baseSha);
  expect(res.combined).toMatch(/eslint|lint/iu);
  expect(res.combined).toContain("packages/sample/src/changed.ts");
  expect(res.combined).toMatch(/怎么修|修/u);
});

it("#1670 没改过的文件有 lint 毛病，改过的文件干净时照样推得上去", async () => {
  await seedRealNodeModules();
  const newSha = await fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 3;\n" }, "clean change");

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(res.code, res.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(newSha);
});

it("#1670 改过的文件类型不过时推不出去，屏幕写清哪一步、哪个文件、怎么修", async () => {
  await seedRealNodeModules();
  const baseSha = await fx.remoteRefSha("refs/heads/main");
  await fx.commitFiles({ "packages/sample/src/changed.ts": 'export const changed: number = "not-a-number";\n' }, "type bad");

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(res.code, res.combined).not.toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(baseSha);
  expect(res.combined).toMatch(/tsc|类型检查/iu);
  expect(res.combined).toContain("packages/sample/src/changed.ts");
  expect(res.combined).toMatch(/怎么修|修/u);
});

it("#1670 查的是要推的提交内容，不是工作目录里没提交的样子：两边不一样时说明白", async () => {
  await seedRealNodeModules();
  const baseSha = await fx.remoteRefSha("refs/heads/main");
  await fx.commitFiles({ "packages/sample/src/changed.ts": 'export const changed: number = "bad-in-commit";\n' }, "bad commit");
  await writeFile(join(fx.repoDir, "packages/sample/src/changed.ts"), "export const changed = 42;\n", "utf8");

  const badCommitRes = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(badCommitRes.code, badCommitRes.combined).not.toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(baseSha);
  expect(badCommitRes.combined).toMatch(/提交|工作目录|不一样|不一致/u);

  await fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 42;\n" }, "clean commit");
  const cleanSha = await fx.git(["rev-parse", "HEAD"]);
  await writeFile(join(fx.repoDir, "packages/sample/src/changed.ts"), 'export const changed: number = "bad-in-worktree";\n', "utf8");

  const cleanCommitRes = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(cleanCommitRes.code, cleanCommitRes.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(cleanSha);
  expect(cleanCommitRes.combined).toMatch(/提交|工作目录|不一样|不一致/u);
});

it("#1670 没装依赖时有一句说明，照样推得上去（埋错：跑不起来当成拦下）", async () => {
  await rm(join(fx.repoDir, "node_modules"), { recursive: true, force: true });
  const newSha = await fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 5;\n" }, "no deps");

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(res.code, res.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(newSha);
  expect(res.combined).toMatch(/依赖|node_modules|跑不起来|跳过/u);
});

it("#1670 检查命令超时时有一句说明，照样推得上去（埋错：跑不起来当成拦下）", async () => {
  const callsFile = join(fx.tempDir, "timeout-calls.log");
  await writeFile(callsFile, "", "utf8");
  const { pathEnv } = await writeShimBinDir(
    fx,
    "timeout-bin",
    [
      `if [[ "$1" == *${PUSH_CHECK_ENTRY_REL} ]]; then`,
      `  echo "check-push $*" >> ${JSON.stringify(callsFile)}`,
      '  echo "检查超过时限，先放行，GitHub 上还会查" >&2',
      "  exit 124",
      "fi",
      `exec ${JSON.stringify(process.execPath)} "$@"`,
    ].join("\n"),
  );
  const newSha = await fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 6;\n" }, "timeout");

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"], { PATH: pathEnv });
  expect(res.code, res.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(newSha);
  expect(await readFile(callsFile, "utf8")).toContain(PUSH_CHECK_ENTRY_REL);
  expect(res.combined).toMatch(/超时|时限|没查完|跑不起来|放行/u);
});

it("#1670 防泄露检查没过时，不跑检查命令，推送被拦下，直接跑钩子时退出码原样透传", async () => {
  const callsFile = join(fx.tempDir, "guard-fail-calls.log");
  await writeFile(callsFile, "", "utf8");
  const { pathEnv } = await writeShimBinDir(
    fx,
    "guard-fail-bin",
    [
      'if [[ "$1" == *tools/guard-shared.ts ]]; then',
      `  echo "guard $*" >> ${JSON.stringify(callsFile)}`,
      "  exit 7",
      "fi",
      `if [[ "$1" == *${PUSH_CHECK_ENTRY_REL} ]]; then`,
      `  echo "check-push $*" >> ${JSON.stringify(callsFile)}`,
      "  exit 0",
      "fi",
      `echo "audit $*" >> ${JSON.stringify(callsFile)}`,
      "exit 0",
    ].join("\n"),
  );
  const baseSha = await fx.remoteRefSha("refs/heads/main");
  await fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 7;\n" }, "guard fail");

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"], { PATH: pathEnv });
  expect(res.code, res.combined).not.toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(baseSha);
  const calls = await readFile(callsFile, "utf8");
  expect(calls).toContain("guard ");
  expect(calls).not.toContain("check-push ");

  const hookRes = await spawnCommand({
    bin: join(REPO_ROOT, ".githooks/pre-push"),
    args: ["origin", join(fx.tempDir, "origin.git")],
    cwd: fx.repoDir,
    env: { PATH: pathEnv },
    stdin: "",
  });
  expect(hookRes.code, hookRes.stderr).toBe(7);
});

it("#1670 删远端分支和只推标签时，不跑检查命令", async () => {
  const callsFile = join(fx.tempDir, "skip-ref-calls.log");
  await writeFile(callsFile, "", "utf8");
  const { pathEnv } = await writeShimBinDir(
    fx,
    "skip-ref-bin",
    [
      `if [[ "$1" == *${PUSH_CHECK_ENTRY_REL} ]]; then`,
      `  echo "check-push $*" >> ${JSON.stringify(callsFile)}`,
      "  exit 1",
      "fi",
      `exec ${JSON.stringify(process.execPath)} "$@"`,
    ].join("\n"),
  );
  await fx.git(["push", "--no-verify", "-q", "origin", "HEAD:refs/heads/temp-branch"]);
  await fx.git(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "tag", "-a", "v0.0.1-test", "-m", "tag"]);

  const delRes = await fx.runGitPush(["origin", "--delete", "temp-branch"], { PATH: pathEnv });
  expect(delRes.code, delRes.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/temp-branch")).toBeNull();

  const tagRes = await fx.runGitPush(["origin", "refs/tags/v0.0.1-test"], { PATH: pathEnv });
  expect(tagRes.code, tagRes.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/tags/v0.0.1-test")).not.toBeNull();
  expect(await readFile(callsFile, "utf8")).toBe("");
});

it("#1670 检查命令直接由 node tools/... 起，不经过 pnpm（埋错：改成经过 pnpm 起）", async () => {
  const callsFile = join(fx.tempDir, "direct-node-calls.log");
  const pnpmLog = join(fx.tempDir, "pnpm-calls.log");
  await writeFile(callsFile, "", "utf8");
  await writeFile(pnpmLog, "", "utf8");
  const binDir = join(fx.tempDir, "direct-bin");
  await mkdir(binDir, { recursive: true });
  await fx.writePnpmTrap(binDir, pnpmLog);
  await writeShimBinDir(
    fx,
    "direct-bin",
    [
      `if [[ "$1" == *${PUSH_CHECK_ENTRY_REL} ]]; then`,
      `  echo "node $*" >> ${JSON.stringify(callsFile)}`,
      "  exit 0",
      "fi",
      `exec ${JSON.stringify(process.execPath)} "$@"`,
    ].join("\n"),
  );
  const pathEnv = [binDir, fx.toolBinDir].join(delimiter);
  const newSha = await fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 8;\n" }, "direct node");

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"], { PATH: pathEnv });
  expect(res.code, res.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(newSha);
  expect(await readFile(pnpmLog, "utf8")).toBe("");
  expect(await readFile(callsFile, "utf8")).toMatch(/node .*tools\/quality\/push\/check-push\.ts/u);
});
