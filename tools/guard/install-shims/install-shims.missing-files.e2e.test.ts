// 启动文件里写死的私人词配置、gitleaks 后来没了怎么办。共用一次安装：用别的 --bin-dir 装，旧位置还在。
import { rm, symlink } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { spawnCommand } from "../../testing/fixtures/guard-runner.ts";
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
    "--install-dir", join(account.root, "other-install"),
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

it("装到别的 --bin-dir 时不动旧位置和默认位置的启动文件，并说明旧位置还在、怎样才会迁", () => {
  expect(install.code, install.stderr).toBe(0);
  expect(install.stdout).toMatch(new RegExp(`${oldRoot} 仍在.*不传 --bin-dir 重新运行`, "u"));
  const kept = Object.entries(accountAfter).filter(([rel]) => !/^other-(?:bin|install)(?:\/|$)/u.test(rel));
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
