// 仓库里没装过的那几个入口：tools/git-push-shim.sh 的判断写在 bash 里，只能真跑；两个 .ts 检查脚本从命令行真起，守住入口到检查函数那一段。
import { mkdir } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildFakeGitHubToken, spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { readGhCalls, writeRecordingGh } from "../../testing/real-program-guard/guard-workspace.ts";
import {
  CHECK_GIT_PUSH_SCRIPT,
  GIT_PUSH_SHIM_SCRIPT,
  createGitPushFixture,
  type GitPushFixture,
} from "../git-push/git-push-test-fixture.ts";
import { OUTBOUND_GH_SCRIPT } from "../outbound-github/outbound-gh-test-fixture.ts";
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

it("真起 gh 检查脚本，缺任何一条必需的绝对路径都不放行：HOME 和 PATH 里有现成的也不拿来用，点名缺的变量、提示重装，真 gh 零调用", async () => {
  await writePrivateConfig(join(fx.tempDir, "fake-home", ".config", "orca-board", "gitleaks-private.toml"));
  const ghDir = join(fx.tempDir, "gh-bin");
  await mkdir(ghDir);
  const logPath = join(fx.tempDir, "gh-calls");
  await writeRecordingGh({ path: join(ghDir, "gh"), logPath });
  const env = { ...fx.baseEnv, PATH: [ghDir, fx.toolBinDir].join(delimiter), ORCA_BOARD_REAL_GH: join(ghDir, "gh") };
  const comment = ["issue", "comment", "1", "--body", "干净正文"];
  for (const [envVar, args, code] of [
    ["ORCA_BOARD_PRIVATE_GITLEAKS", comment, 1],
    ["ORCA_BOARD_GITLEAKS_BIN", comment, 1],
    ["ORCA_BOARD_REAL_GH", ["issue", "view", "1"], 127],
  ] as const) {
    const res = await spawnCommand({ bin: process.execPath, args: [OUTBOUND_GH_SCRIPT, ...args], cwd: fx.tempDir, env: { ...env, [envVar]: undefined } });
    expect(res.code, envVar).toBe(code);
    expect(res.stderr).toContain(envVar);
    expect(res.stderr).toContain("install-shims");
    expect(await readGhCalls(logPath)).toEqual([]);
  }
});

it("不经替身、直接跑仓库里的 git 检查脚本推送：环境里带着快照摘要变量也照常检查，密钥被拦、远端不变", async () => {
  const base = await fx.remoteRef();
  await fx.commitFile("secret.txt", `token=${buildFakeGitHubToken()}\n`, "secret");
  const res = await spawnCommand({
    bin: process.execPath,
    args: [CHECK_GIT_PUSH_SCRIPT, "push", "origin", "main"],
    cwd: fx.localRepo,
    env: { ...fx.baseEnv, PATH: fx.toolBinDir, ORCA_BOARD_SHIM_DIGEST: "a".repeat(64) },
  });
  expect(res.code).not.toBe(0);
  expect(res.stderr).toContain("github-pat");
  expect(res.stderr).not.toContain("完整性");
  expect(await fx.remoteRef()).toBe(base);
});
