import { existsSync } from "node:fs";
import { chmod, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildFakeGitHubToken, spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { REPO_ROOT, createFakeMainCheckout, createInstallerFixture, type InstallerFixture } from "./install-shims-test-fixture.ts";
import {
  createPushRepo,
  createShimAccount,
  installObservedGh,
  pushMain,
  runInstallerCli,
  seedOldInstall,
  snapshotTree,
  type ShimAccount,
} from "./installed-shims-test-fixture.ts";
import { installShims, type InstallShimsParams } from "./shim-installer.ts";

let fx: InstallerFixture;
let account: ShimAccount;
let orcaHome: string;
let install: Awaited<ReturnType<typeof runInstallerCli>>;
let gitShim: string;
let ghShim: string;

beforeAll(async () => {
  fx = await createInstallerFixture();
  account = await createShimAccount(fx);
  orcaHome = join(account.root, "orca-home");
  gitShim = join(orcaHome, "bin", "git");
  ghShim = join(orcaHome, "bin", "gh");
  // bash 不给：它写进快照，后面重装时也不给，两次不同就不是同一份快照了。
  install = await runInstallerCli(fx, account, ["--node-bin", process.execPath], {
    findBash: true,
    env: { ORCA_ISOLATED_RUN: "1", ORCA_HOME: orcaHome, ORCA_BOARD_PRIVATE_GITLEAKS: fx.privateConfigPath },
  });
});

afterAll(async () => {
  await fx.cleanup();
});

it("设了 ORCA_HOME 时全装在它下面，账号目录里什么都不写；写死的私人词配置是 ORCA_BOARD_PRIVATE_GITLEAKS 指的那份", async () => {
  expect(install.code, install.stderr).toBe(0);
  for (const shim of [gitShim, ghShim]) {
    const text = await readFile(shim, "utf8");
    expect(text).toContain(`exec '${orcaHome}/shims/runtime/node' '${orcaHome}/shims/releases/`);
    expect(text).toContain(`ORCA_BOARD_PRIVATE_GITLEAKS='${fx.privateConfigPath}'`);
  }
  expect(existsSync(join(account.home, ".local"))).toBe(false);
  expect(existsSync(join(account.xdgData, "orca-board-shims"))).toBe(false);
  expect(existsSync(account.orcaDataDir)).toBe(false);
});

it("一次推两个分支、只有后一个带密钥时也拦下，两个分支都没推上去", async () => {
  const repo = await createPushRepo(fx);
  const base = await repo.remoteMain();
  const cleanSha = await repo.commitOnRemoteMain("clean\n");
  const secretSha = await repo.commitOnRemoteMain(`token=${buildFakeGitHubToken()}\n`);
  const blocked = await spawnCommand({
    bin: gitShim,
    args: ["push", "origin", `${cleanSha}:refs/heads/main`, `${secretSha}:refs/heads/side`],
    cwd: repo.localRepo,
    env: { ...account.env, PATH: join(orcaHome, "bin") },
  });
  expect(blocked.code).not.toBe(0);
  expect(blocked.stderr).toContain("github-pat");
  expect(await repo.remoteMain()).toBe(base);
  expect(existsSync(join(repo.remoteRepo, "refs", "heads", "side"))).toBe(false);
});

it("快照被改过时 git 和 gh 都不放行；重装自己找到真工具、换回好的快照，之后照常检查", async () => {
  const observedGh = await installObservedGh(fx);
  const repo = await createPushRepo(fx);
  const env = { ...account.env, PATH: [join(orcaHome, "bin"), fx.toolBinDir].join(delimiter), ORCA_HOME: orcaHome };
  const releaseDir = await realpath(join(orcaHome, "shims", "current"));
  const entry = join(releaseDir, "check-git-push.mjs");
  const original = await readFile(entry, "utf8");
  await chmod(releaseDir, 0o700);
  await chmod(entry, 0o600);
  await writeFile(entry, `${original}\n// tampered\n`, "utf8");

  const base = await repo.remoteMain();
  const sha = await repo.commitOnRemoteMain("clean\n");
  const blockedPush = await pushMain(gitShim, repo, env);
  expect(blockedPush.code).not.toBe(0);
  expect(blockedPush.stderr).toContain("完整性");
  expect(await repo.remoteMain()).toBe(base);
  const blockedGh = await spawnCommand({ bin: ghShim, args: ["issue", "view", "61"], cwd: fx.tempDir, env });
  expect(blockedGh.code).toBe(1);
  expect(blockedGh.stderr).toContain("完整性");
  expect(await observedGh.calls()).toEqual([]);

  await chmod(join(releaseDir, "chunks"), 0o700);
  await rm(join(releaseDir, "chunks"), { recursive: true });
  // 旧替身排在 PATH 最前面；git、gh、node、gitleaks、bash 都不指定，用本机真的。
  const repaired = await installShims({
    sourceRoot: REPO_ROOT,
    privateConfig: fx.privateConfigPath,
    cwd: account.root,
    env: {
      ...account.env,
      ORCA_ISOLATED_RUN: "1",
      ORCA_HOME: orcaHome,
      PATH: [join(orcaHome, "bin"), process.env["PATH"] ?? ""].join(delimiter),
      HOME: process.env["HOME"] ?? "",
    },
  });
  expect(await realpath(repaired.releaseDir)).toBe(releaseDir);
  expect([repaired.gitShimPath, repaired.ghShimPath]).toEqual([gitShim, ghShim]);
  expect(repaired.resolvedPaths.realGit).not.toBe(gitShim);
  expect(repaired.resolvedPaths.realGh).not.toBe(ghShim);
  expect(repaired.resolvedPaths.bashBin).toMatch(/^\/.*\/bash$/u);
  expect(repaired.resolvedPaths.bashBin).not.toBe(fx.bashPath);
  expect(await readFile(entry, "utf8")).toBe(original);

  const pushed = await pushMain(repaired.gitShimPath, repo, env);
  expect(pushed.code, pushed.stderr).toBe(0);
  expect(await repo.remoteMain()).toBe(sha);
  await repo.commitOnRemoteMain(`token=${buildFakeGitHubToken()}\n`);
  const blockedSecret = await pushMain(repaired.gitShimPath, repo, env);
  expect(blockedSecret.code).not.toBe(0);
  expect(blockedSecret.stderr).toContain("github-pat");
  expect(await repo.remoteMain()).toBe(sha);
});

it("源码目录不是 git 仓库时版本记成 nogit；重装时快照没坏就沿用原来那份，变成可写了就换掉；两个目录都另外指定时不动旧位置，设了 ORCA_HOME 也照指定的装", async () => {
  const other = await createShimAccount(fx);
  const { oldRoot } = await seedOldInstall(other);
  const accountBefore = await snapshotTree(other.root);
  const sourceRoot = join(fx.tempDir, "plain-checkout");
  await createFakeMainCheckout(sourceRoot);
  const params: InstallShimsParams = {
    sourceRoot,
    bashBin: fx.bashPath,
    privateConfig: fx.privateConfigPath,
    realGit: fx.realGitPath,
    realGh: fx.realGhPath,
    gitleaksBin: fx.gitleaksPath,
    installDir: join(fx.tempDir, "plain-shims"),
    binDir: join(fx.tempDir, "plain-bin"),
    env: other.env,
  };
  const first = await installShims(params);
  expect(first.legacyMigration).toEqual({ status: "deferred_custom_bin_dir", legacyDir: oldRoot });
  expect(first.version).toMatch(/^nogit-[0-9a-f]{8}$/u);
  const entry = join(first.releaseDir, "check-git-push.mjs");
  const before = await stat(entry);

  const second = await installShims(params);
  expect(second.releaseDir).toBe(first.releaseDir);
  const after = await stat(entry);
  expect([after.ino, after.mtimeMs, after.mode & 0o222]).toEqual([before.ino, before.mtimeMs, 0]);

  await chmod(entry, 0o644);
  await installShims({ ...params, env: { ...other.env, ORCA_HOME: join(other.root, "orca-home") } });
  const replaced = await stat(entry);
  expect(replaced.ino).not.toBe(before.ino);
  expect(replaced.mode & 0o222).toBe(0);
  expect(await readdir(join(fx.tempDir, "plain-shims", "releases"))).toEqual([first.version]);
  expect(await snapshotTree(other.root)).toEqual(accountBefore);
});
