// 仓库里的 tools/git-push-shim.sh：判断写在 bash 里，只能真跑。
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildFakeGitHubToken, spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { GIT_PUSH_SHIM_SCRIPT, createGitPushFixture, type GitPushFixture } from "../git-push/git-push-test-fixture.ts";
import { writePrivateConfig } from "./installed-shims-test-fixture.ts";

let fx: GitPushFixture;

beforeEach(async () => {
  fx = await createGitPushFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

it("git 替身缺任何一条必需的绝对路径都不放行，HOME 和 PATH 里有现成的也不拿来用，报错提示重装", async () => {
  await writePrivateConfig(join(fx.tempDir, "fake-home", ".config", "orca-board", "gitleaks-private.toml"));
  const base = await fx.remoteRef();
  await fx.commitFile("clean.txt", "干净改动\n", "clean");
  for (const [envVar, args] of [
    ["ORCA_BOARD_PRIVATE_GITLEAKS", ["push", "origin", "main"]],
    ["ORCA_BOARD_GITLEAKS_BIN", ["push", "origin", "main"]],
    ["ORCA_BOARD_NODE_BIN", ["push", "origin", "main"]],
    ["ORCA_BOARD_REAL_GIT", ["status", "--short"]],
  ] as const) {
    const res = await spawnCommand({ bin: fx.shimGit, args, cwd: fx.localRepo, env: { ...fx.baseEnv, [envVar]: undefined } });
    expect(res.code, envVar).not.toBe(0);
    expect(res.stderr).toContain(envVar);
    expect(res.stderr).toContain("install-shims");
    expect(await fx.remoteRef()).toBe(base);
  }
});

it("PATH 里只有替身目录、环境里带着快照摘要变量时：非推送照常用真 git，干净提交推得上去，密钥照样被拦", async () => {
  const onlyShimDir = join(fx.tempDir, "only-shim-bin");
  await mkdir(onlyShimDir);
  const shim = join(onlyShimDir, "git");
  const bash = join(fx.toolBinDir, "bash");
  await writeExecutableScript(shim, `#!${bash}\nORCA_BOARD_GIT_SHIM='${shim}' exec '${bash}' '${GIT_PUSH_SHIM_SCRIPT}' "$@"\n`);
  const run = (args: readonly string[]): ReturnType<typeof spawnCommand> =>
    spawnCommand({ bin: shim, args, cwd: fx.localRepo, env: { ...fx.baseEnv, PATH: onlyShimDir, ORCA_BOARD_SHIM_DIGEST: "a".repeat(64) } });

  const version = await run(["--version"]);
  expect(version.code, version.stderr).toBe(0);
  expect(version.stdout).toMatch(/^git version\b/iu);

  const cleanSha = await fx.commitFile("clean.txt", "干净提交\n", "clean");
  const clean = await run(["push", "origin", "main"]);
  expect(clean.code, clean.stderr).toBe(0);
  expect(await fx.remoteRef()).toBe(cleanSha);
  // 不推送、但要经检查脚本转交的命令：参数一个不少
  expect(await run(["log", "-1", "--format=%s"])).toEqual({ code: 0, stdout: "clean\n", stderr: "" });

  await fx.commitFile("secret.txt", `token=${buildFakeGitHubToken()}\n`, "secret");
  const secret = await run(["push", "origin", "main"]);
  expect(secret.code).not.toBe(0);
  expect(secret.stderr).toContain("github-pat");
  expect(await fx.remoteRef()).toBe(cleanSha);
});
