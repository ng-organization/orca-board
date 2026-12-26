// #1670 验收预写：推送前的钩子（.githooks/pre-push）自动跑检查命令。
// 覆盖：lint/类型拦截与说明、没改过的文件不拦、查的是要推的提交而不是工作目录、没装依赖/超时放行并说明、
// 防泄露失败不跑、删远端分支/只推标签不跑、直接 node 起不经过 pnpm。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  PUSH_CHECK_ENTRY_REL,
  REPO_ROOT,
  createSampleHookFixture,
  expectAllStepsPassed,
  seedDependencies,
  writeShimBinDir,
  type HookAcceptanceFixture,
} from "./pre-push-hook-test-fixture.ts";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";

let fx: HookAcceptanceFixture;

beforeEach(async () => {
  fx = await createSampleHookFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

it("#1670 改过的文件 lint 不过时推不出去，屏幕写清哪一步、哪个文件、怎么修", async () => {
  await seedDependencies(fx);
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
  await seedDependencies(fx);
  const newSha = await fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 3;\n" }, "clean change");

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(res.code, res.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(newSha);
  expectAllStepsPassed(res.combined);
  expect(res.combined).not.toContain("不一致");
  expect(res.combined).not.toContain("未提交改动");
});

it("#1670 改过的文件类型不过时推不出去，屏幕写清哪一步、哪个文件、怎么修", async () => {
  await seedDependencies(fx);
  const baseSha = await fx.remoteRefSha("refs/heads/main");
  await fx.commitFiles({ "packages/sample/src/changed.ts": 'export const changed: number = "not-a-number";\n' }, "type bad");

  const res = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(res.code, res.combined).not.toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(baseSha);
  expect(res.combined).toMatch(/tsc|类型检查/iu);
  expect(res.combined).toContain("packages/sample/src/changed.ts");
  expect(res.combined).toMatch(/怎么修|修/u);
});

it("#1670 查的是要推的提交内容，不是工作目录里没提交的样子：提交坏、工作目录好时拦下并说明白", async () => {
  await seedDependencies(fx);
  const baseSha = await fx.remoteRefSha("refs/heads/main");
  const badSha = await fx.commitFiles({ "packages/sample/src/changed.ts": 'export const changed: number = "bad-in-commit";\n' }, "bad commit");
  await writeFile(join(fx.repoDir, "packages/sample/src/changed.ts"), "export const changed = 42;\n", "utf8");

  const badCommitRes = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(badCommitRes.code, badCommitRes.combined).not.toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(baseSha);
  expect(badCommitRes.combined).toContain(`工作目录与要推送的提交（${badSha.slice(0, 8)}）不一致`);
});

it("#1670 查的是要推的提交内容，不是工作目录里没提交的样子：提交好、工作目录坏时放行并说明白", async () => {
  await seedDependencies(fx);
  await fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 42;\n" }, "clean commit");
  const cleanSha = await fx.git(["rev-parse", "HEAD"]);
  await writeFile(join(fx.repoDir, "packages/sample/src/changed.ts"), 'export const changed: number = "bad-in-worktree";\n', "utf8");

  const cleanCommitRes = await fx.runGitPush(["origin", "HEAD:refs/heads/main"]);
  expect(cleanCommitRes.code, cleanCommitRes.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(cleanSha);
  expectAllStepsPassed(cleanCommitRes.combined);
  expect(cleanCommitRes.combined).toContain(`工作目录与要推送的提交（${cleanSha.slice(0, 8)}）不一致`);
});

it("#1670 坏的被拦下以后，改好了再推就能推上去", async () => {
  const callsFile = join(fx.tempDir, "retry-calls.log");
  await writeFile(callsFile, "", "utf8");
  const { pathEnv } = await writeShimBinDir(
    fx,
    "retry-bin",
    [
      `if [[ "$1" == *${PUSH_CHECK_ENTRY_REL} ]]; then`,
      `  echo "check-push $*" >> ${JSON.stringify(callsFile)}`,
      '  repo_root=""',
      '  verdict=""',
      '  prev=""',
      '  for arg in "$@"; do',
      '    if [[ "$prev" == "--repo-root" ]]; then repo_root="$arg"; fi',
      '    if [[ "$prev" == "--verdict-file" ]]; then verdict="$arg"; fi',
      '    prev="$arg"',
      "  done",
      '  changed_file="$repo_root/packages/sample/src/changed.ts"',
      '  changed_content=""',
      '  if [[ -n "$repo_root" && -f "$changed_file" ]]; then changed_content="$(<"$changed_file")"; fi',
      '  if [[ "$changed_content" == *"bad"* || "$changed_content" != *"export const changed = 42;"* ]]; then',
      '    if [[ -n "$verdict" ]]; then echo "problems" > "$verdict"; fi',
      '    echo "✗ tsc（根类型检查）" >&2',
      "    exit 1",
      "  fi",
      "  exit 0",
      "fi",
      `exec ${JSON.stringify(process.execPath)} "$@"`,
    ].join("\n"),
  );
  const baseSha = await fx.remoteRefSha("refs/heads/main");
  await fx.commitFiles({ "packages/sample/src/changed.ts": 'export const changed: number = "bad";\n' }, "bad commit");

  const badRes = await fx.runGitPush(["origin", "HEAD:refs/heads/main"], { PATH: pathEnv });
  expect(badRes.code, badRes.combined).not.toBe(0);
  expect(badRes.combined).toContain("✗ tsc（根类型检查）");
  expect(badRes.combined).not.toContain("先放行");
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(baseSha);

  const fixedSha = await fx.commitFiles({ "packages/sample/src/changed.ts": "export const changed = 42;\n" }, "fixed commit");
  const goodRes = await fx.runGitPush(["origin", "HEAD:refs/heads/main"], { PATH: pathEnv });
  expect(goodRes.code, goodRes.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/heads/main")).toBe(fixedSha);
  expect((await readFile(callsFile, "utf8")).trim().split("\n")).toHaveLength(2);
});

it("#1670 没装依赖时有一句说明，照样推得上去（埋错：跑不起来当成拦下）", async () => {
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
  expect(res.combined).toMatch(/\[pre-push\].*放行/u);
});

it("#1670 防泄露检查没过时，不跑检查命令，推送被拦下，直接跑钩子时退出码原样透传", async () => {
  const callsFile = join(fx.tempDir, "guard-fail-calls.log");
  await writeFile(callsFile, "", "utf8");
  const { pathEnv } = await writeShimBinDir(
    fx,
    "guard-fail-bin",
    [
      'if [[ "$1" == *tools/guard-shared.ts ]]; then',
      "  cat >/dev/null",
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
  // 不跑就是一声不出：检查没起来、只报一句「跑不起来」也算跑了。
  expect(delRes.combined).not.toContain("[pre-push]");

  const tagRes = await fx.runGitPush(["origin", "refs/tags/v0.0.1-test"], { PATH: pathEnv });
  expect(tagRes.code, tagRes.combined).toBe(0);
  expect(await fx.remoteRefSha("refs/tags/v0.0.1-test")).not.toBeNull();
  expect(tagRes.combined).not.toContain("[pre-push]");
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
