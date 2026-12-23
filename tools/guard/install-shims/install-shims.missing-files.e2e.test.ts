// 启动文件里写死的私人词配置、gitleaks 后来没了怎么办，以及调用方的哪些变量要原样传下去。共用一次安装：只传别的 --bin-dir、不传 --install-dir，旧位置还在。
import { readFile, rm, symlink } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
import { writeEchoProgram } from "../git-push/git-push-shim-test-fixture.ts";
import { PASS_ENV } from "../owner-quote/owner-quote-shim-test-fixture.ts";
import { createInstallerFixture, type InstallerFixture } from "./install-shims-test-fixture.ts";
import {
  createPushRepo,
  createShimAccount,
  installObservedGh,
  pushMain,
  runInstallerCli,
  seedOldInstall,
  snapshotTree,
  writePrivateConfig,
  type PushRepo,
  type ShimAccount,
} from "./installed-shims-test-fixture.ts";

let fx: InstallerFixture;
let account: ShimAccount;
let observedGh: Awaited<ReturnType<typeof installObservedGh>>;
let repo: PushRepo;
let base: string;
let binDir: string;
let pinnedConfig: string;
let pinnedGitleaks: string;
let oldRoot: string;
let install: Awaited<ReturnType<typeof runInstallerCli>>;
let accountBefore: Record<string, string>;
let accountAfter: Record<string, string>;
let env: Readonly<Record<string, string>>;

async function putPinnedFilesInPlace(): Promise<void> {
  await writePrivateConfig(pinnedConfig);
  await rm(pinnedGitleaks, { force: true });
  await symlink(fx.gitleaksPath, pinnedGitleaks);
}

beforeAll(async () => {
  fx = await createInstallerFixture();
  account = await createShimAccount(fx);
  observedGh = await installObservedGh(fx);
  pinnedConfig = join(fx.tempDir, "pinned", "private.toml");
  pinnedGitleaks = join(fx.tempDir, "pinned", "gitleaks");
  await putPinnedFilesInPlace();
  oldRoot = (await seedOldInstall(account)).oldRoot;
  binDir = join(account.root, "other-bin");
  accountBefore = await snapshotTree(account.root);
  install = await runInstallerCli(fx, account, [
    "--bin-dir", binDir,
    "--private-config", pinnedConfig,
    "--gitleaks-bin", pinnedGitleaks,
  ]);
  accountAfter = await snapshotTree(account.root);
  // 调用方自己带着一整套能用的：默认位置、ORCA_HOME 下、环境变量指的都有，替身只认启动文件里写死的。
  const orcaHome = join(account.root, "orca-home");
  const callerConfig = join(orcaHome, "config", "gitleaks-private.toml");
  for (const file of [
    callerConfig,
    join(orcaHome, "gitleaks-private.toml"),
    join(account.home, ".config", "orca-board", "gitleaks-private.toml"),
    join(account.xdgConfig, "orca-board", "gitleaks-private.toml"),
  ]) await writePrivateConfig(file);
  env = {
    ...account.env,
    PATH: [binDir, fx.toolBinDir].join(delimiter),
    ORCA_HOME: orcaHome,
    ORCA_BOARD_PRIVATE_GITLEAKS: callerConfig,
    ORCA_BOARD_GITLEAKS_BIN: fx.gitleaksPath,
  };
});

beforeEach(async () => {
  await putPinnedFilesInPlace();
  repo = await createPushRepo(fx);
  base = await repo.remoteMain();
  await repo.commitOnRemoteMain("nothing private here\n");
});

afterAll(async () => {
  await fx.cleanup();
});

function commentWithGh(): ReturnType<typeof spawnCommand> {
  return spawnCommand({ bin: join(binDir, "gh"), args: ["issue", "comment", "61", "--body", "干净评论"], cwd: fx.tempDir, env });
}

it("装到别的 --bin-dir、没传 --install-dir 时不动旧位置和默认位置的启动文件，并说明旧位置还在、怎样才会迁", () => {
  expect(install.code, install.stderr).toBe(0);
  expect(install.stdout).toMatch(new RegExp(`${oldRoot} 仍在.*不传 --bin-dir 重新运行`, "u"));
  const kept = Object.entries(accountAfter).filter(([rel]) => !/^(?:other-bin|xdg-data\/orca-board-shims)(?:\/|$)/u.test(rel));
  expect(Object.fromEntries(kept)).toEqual(accountBefore);
});

it("私人词配置没了：git 不推、gh 不发，报错写明该放在哪；默认位置、调用方变量指的另有一份也不拿来用", async () => {
  await rm(pinnedConfig);
  const push = await pushMain(join(binDir, "git"), repo, env);
  expect(push.code).not.toBe(0);
  expect(push.stderr).toContain(pinnedConfig);
  expect(await repo.remoteMain()).toBe(base);
  const comment = await commentWithGh();
  expect(comment.code).toBe(1);
  expect(comment.stderr).toContain(pinnedConfig);
  expect(await observedGh.calls()).toEqual([]);
});

it("gitleaks 没了：git 不推、gh 不发，PATH 里、调用方变量指的另有一份也不拿来用；git status 照常跑", async () => {
  await rm(pinnedGitleaks);
  const status = await spawnCommand({ bin: join(binDir, "git"), args: ["status", "--short"], cwd: repo.localRepo, env });
  expect(status.code, status.stderr).toBe(0);

  const push = await pushMain(join(binDir, "git"), repo, env);
  expect(push.code).not.toBe(0);
  expect(push.stderr).toContain("未找到 gitleaks");
  expect(await repo.remoteMain()).toBe(base);
  const comment = await commentWithGh();
  expect(comment.code).toBe(1);
  expect(comment.stderr).toContain("gitleaks");
  expect(await observedGh.calls()).toEqual([]);
});

it("启动文件只写死自己那几个变量：对话和缓存在哪、绑定仓库、放行码、gh 的目标都原样传给检查程序，丢了就会少查", async () => {
  const echo = join(fx.tempDir, "echo-check");
  await writeEchoProgram(echo);
  const kept = [
    "CLAUDE_CONFIG_DIR", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME", PASS_ENV,
    "ORCA_BOARD_BOUND_REPO", "ORCA_BOARD_BOUND_REPO_ALIASES", "GH_REPO", "GH_HOST", "GIT_DIR",
  ].map((name) => [name, `/kept/${name}`] as const);
  for (const [name, args] of [["git", ["status"]], ["gh", ["issue", "view", "61"]]] as const) {
    // 只把最后一行写死的 node 换成会照实打印的脚本
    const launcher = join(fx.tempDir, `echo-${name}`);
    const source = await readFile(join(binDir, name), "utf8");
    await writeExecutableScript(launcher, source.replace(/(?<=\nexec )'[^']+'/u, `'${echo}'`));
    const res = await spawnCommand({ bin: launcher, args, cwd: fx.tempDir, env: { ...env, ...Object.fromEntries(kept) } });
    expect(res.stdout.split("\n"), res.stderr).toEqual(
      expect.arrayContaining([...args.map((arg) => `ARG:${arg}`), ...kept.map((pair) => pair.join("="))]),
    );
  }
});
