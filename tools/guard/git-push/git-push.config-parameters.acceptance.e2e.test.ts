// #1198 验收预写，第 1、2、3、5 条里从已安装的 git 替身外面看得到的行为。
// 哪些值算、哪些不算，全部组合在 packages/outbound-args/src/git/env-policy.config-parameters.acceptance.test.ts；这里每类只留一两个代表。
//
// 「那一个值」指 GIT_CONFIG_PARAMETERS 整个等于 'safe.bareRepository=explicit'，单引号是值的一部分。
// 替身按真安装流程装，但指给它的「真 git」是一层记录脚本：先把收到的这个变量原样记一行，再转给真 git。
// 所以「真 git 收到什么」「有没有被调用」都看这份记录。远端是临时目录里的本地裸仓库。
// 第 3 条是「照旧拦」类钉子，功能没做时也过。
// 依据：照决定第 136 条。
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  buildFakeGitHubToken,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import {
  createInstallerFixture,
  type InstallerFixture,
} from "../install-shims/install-shims-test-fixture.ts";
import { installShims } from "../install-shims/shim-installer.ts";

const EXACT = "'safe.bareRepository=explicit'";
const UNSET = "<没设>";

let fx: InstallerFixture;
let shimGit: string;
let realGitCalls: string;

function buildEnv(params: string | undefined): Record<string, string | undefined> {
  return {
    HOME: join(fx.tempDir, "home"),
    PATH: [fx.binDir, fx.toolBinDir].join(delimiter),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ...(params !== undefined ? { GIT_CONFIG_PARAMETERS: params } : {}),
  };
}

/** 经替身跑一条 git，连同这一次真 git 每次被调用时收到的变量值一起带回来。 */
async function runShim(args: readonly string[], params?: string) {
  await writeFile(realGitCalls, "", "utf8");
  const res = await spawnCommand({ bin: shimGit, args, cwd: fx.localRepo, env: buildEnv(params) });
  const recorded = await readFile(realGitCalls, "utf8");
  return { ...res, receivedByRealGit: recorded.split("\n").slice(0, -1) };
}

beforeEach(async () => {
  fx = await createInstallerFixture();
  realGitCalls = join(fx.tempDir, "real-git-calls.log");
  await mkdir(join(fx.tempDir, "home"));
  const recordingDir = join(fx.tempDir, "recording-git");
  await mkdir(recordingDir);
  const recordingGit = join(recordingDir, "git");
  await writeExecutableScript(
    recordingGit,
    [
      `#!${fx.bashPath}`,
      `printf '%s\\n' "\${GIT_CONFIG_PARAMETERS-${UNSET}}" >> "${realGitCalls}"`,
      `exec "${fx.realGitPath}" "$@"`,
      "",
    ].join("\n"),
  );
  const installed = await installShims({
    binDir: fx.binDir,
    installDir: fx.installDir,
    realGit: recordingGit,
    realGh: fx.realGhPath,
    gitleaksBin: fx.gitleaksPath,
    privateConfig: fx.privateConfigPath,
    env: buildEnv(undefined),
  });
  shimGit = installed.gitShimPath;
});

afterEach(async () => {
  await fx.cleanup();
});

it("第 1、2 条：带着那一个值跑只读命令，退出码和输出跟不带时一样，真 git 收到的仍是原样的那一个值", async () => {
  await fx.commitLocal("second.txt", "第二次提交\n", "second commit");
  await writeFile(join(fx.localRepo, "README.md"), "改过的一行\n", "utf8");

  for (const { args, shows } of [
    { args: ["status", "--short"], shows: "README.md" },
    { args: ["log"], shows: "second commit" },
    { args: ["diff"], shows: "+改过的一行" },
    { args: ["rev-parse", "HEAD"], shows: /^[0-9a-f]{40}\n$/u },
  ]) {
    const label = `git ${args.join(" ")}`;
    const without = await runShim(args);
    expect(without.code, `${label}：${without.stderr}`).toBe(0);
    expect(without.stdout, label).toMatch(shows);
    expect(new Set(without.receivedByRealGit), label).toEqual(new Set([UNSET]));

    const withValue = await runShim(args, EXACT);
    expect(withValue.stderr, label).toBe(without.stderr);
    expect(withValue.stdout, label).toBe(without.stdout);
    expect(withValue.code, label).toBe(0);
    expect(new Set(withValue.receivedByRealGit), label).toEqual(new Set([EXACT]));
  }
});

it("第 3 条：换了值、或那一个值后面再跟别的项，照旧拦下并点名变量，真 git 不被调用", async () => {
  for (const { args, params } of [
    { args: ["status", "--short"], params: "'safe.bareRepository=all'" },
    { args: ["rev-parse", "HEAD"], params: `${EXACT} 'alias.s'='push origin main'` },
  ]) {
    const res = await runShim(args, params);
    expect(res.code, params).not.toBe(0);
    expect(res.stdout, params).toBe("");
    expect(res.stderr, params).toContain("GIT_CONFIG_PARAMETERS");
    expect(res.receivedByRealGit, params).toEqual([]);
  }
});

it("第 5 条：带着那一个值推送，内容里有密钥和私人词时照样被检查拦下，远端收不到", async () => {
  const before = await fx.readRemoteMain();
  const fakeToken = buildFakeGitHubToken();
  await fx.commitLocal("leak.txt", `token=${fakeToken}\n主机 fake-host-alpha-88\n`, "add leak");

  const res = await runShim(["push", "origin", "main"], EXACT);
  expect(res.code).not.toBe(0);
  // 要看得出是内容检查拦的，不是因为带了这个变量才没推成
  expect(res.stderr).toContain("github-pat");
  expect(res.stderr).toContain("fake-private-host");
  expect(res.stderr).not.toContain(fakeToken);
  expect(await fx.readRemoteMain()).toBe(before);
});

it("第 5 条：带着那一个值推送干净内容能推上去，仓库自己的 pre-push 照常运行，看到的就是那一个值", async () => {
  const hookSaw = join(fx.tempDir, "hook-saw.log");
  await writeExecutableScript(
    join(fx.localRepo, ".git", "hooks", "pre-push"),
    [
      `#!${fx.bashPath}`,
      `printf '%s' "\${GIT_CONFIG_PARAMETERS-${UNSET}}" > "${hookSaw}"`,
      "cat > /dev/null",
      "",
    ].join("\n"),
  );
  const sha = await fx.commitLocal("clean.txt", "干净内容\n", "clean commit");

  const res = await runShim(["push", "origin", "main"], EXACT);
  expect(res.code, res.stderr).toBe(0);
  expect(await fx.readRemoteMain()).toBe(sha);
  expect(await readFile(hookSaw, "utf8")).toBe(EXACT);
});
