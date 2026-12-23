import { existsSync } from "node:fs";
import { chmod, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildFakeGitHubToken, spawnCommand } from "../../testing/fixtures/guard-runner.ts";
import { REPO_ROOT, createFakeMainCheckout, createInstallerFixture, type InstallerFixture } from "./install-shims-test-fixture.ts";
import {
  createPushRepo,
  createShimAccount,
  installObservedGh,
  linesReferencing,
  pushMain,
  type ShimAccount,
} from "./installed-shims-test-fixture.ts";
import { installShims, type InstallShimsParams, type InstallShimsResult } from "./shim-installer.ts";

let fx: InstallerFixture;
let account: ShimAccount;
let orcaHome: string;
let installed: InstallShimsResult;

/** 设了 ORCA_HOME 的隔离安装；工具路径由各次调用自己给。bash 从来不给：它写进快照，两次不同就不是同一份快照了。 */
function installIsolated(params: InstallShimsParams, env: Readonly<Record<string, string>> = {}): Promise<InstallShimsResult> {
  return installShims({
    sourceRoot: REPO_ROOT,
    privateConfig: fx.privateConfigPath,
    cwd: account.root,
    env: { ...account.env, ORCA_ISOLATED_RUN: "1", ORCA_HOME: orcaHome, ...env },
    ...params,
  });
}

beforeAll(async () => {
  fx = await createInstallerFixture();
  account = await createShimAccount(fx);
  orcaHome = join(account.root, "orca-home");
  installed = await installIsolated({
    realGit: fx.realGitPath,
    realGh: fx.realGhPath,
    gitleaksBin: fx.gitleaksPath,
    nodeBin: process.execPath,
  });
});

afterAll(async () => {
  await fx.cleanup();
});

it("设了 ORCA_HOME 时全装在它下面，账号目录里什么都不写", async () => {
  expect(installed.gitShimPath).toBe(join(orcaHome, "bin", "git"));
  expect(installed.ghShimPath).toBe(join(orcaHome, "bin", "gh"));
  expect(installed.resolvedPaths.nodeBin).toBe(join(orcaHome, "shims", "runtime", "node"));
  for (const shim of [installed.gitShimPath, installed.ghShimPath]) {
    expect(linesReferencing(await readFile(shim, "utf8"), join(orcaHome, "shims", "releases"))).not.toEqual([]);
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
    bin: installed.gitShimPath,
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
  const entry = join(installed.releaseDir, "check-git-push.mjs");
  const original = await readFile(entry, "utf8");
  await chmod(installed.releaseDir, 0o700);
  await chmod(entry, 0o600);
  await writeFile(entry, `${original}\n// tampered\n`, "utf8");

  const base = await repo.remoteMain();
  const sha = await repo.commitOnRemoteMain("clean\n");
  const blockedPush = await pushMain(installed.gitShimPath, repo, env);
  expect(blockedPush.code).not.toBe(0);
  expect(blockedPush.stderr).toContain("完整性");
  expect(await repo.remoteMain()).toBe(base);
  const blockedGh = await spawnCommand({ bin: installed.ghShimPath, args: ["issue", "view", "61"], cwd: fx.tempDir, env });
  expect(blockedGh.code).toBe(1);
  expect(blockedGh.stderr).toContain("完整性");
  expect(await observedGh.calls()).toEqual([]);

  await chmod(join(installed.releaseDir, "chunks"), 0o700);
  await rm(join(installed.releaseDir, "chunks"), { recursive: true });
  // 旧替身排在 PATH 最前面；git、gh、node、gitleaks、bash 都不指定，用本机真的。
  const repaired = await installIsolated({}, {
    PATH: [join(orcaHome, "bin"), process.env["PATH"] ?? ""].join(delimiter),
    HOME: process.env["HOME"] ?? "",
  });
  expect(repaired.releaseDir).toBe(installed.releaseDir);
  expect(repaired.resolvedPaths.realGit).not.toBe(installed.gitShimPath);
  expect(repaired.resolvedPaths.realGh).not.toBe(installed.ghShimPath);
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

it("源码目录不是 git 仓库时版本记成 nogit；重装时快照没坏就沿用原来那份，变成可写了就换掉", async () => {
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
    env: account.env,
  };
  const first = await installShims(params);
  expect(first.version).toMatch(/^nogit-[0-9a-f]{8}$/u);
  const entry = join(first.releaseDir, "check-git-push.mjs");
  const before = await stat(entry);

  const second = await installShims(params);
  expect(second.releaseDir).toBe(first.releaseDir);
  const after = await stat(entry);
  expect([after.ino, after.mtimeMs, after.mode & 0o222]).toEqual([before.ino, before.mtimeMs, 0]);

  await chmod(entry, 0o644);
  await installShims(params);
  const replaced = await stat(entry);
  expect(replaced.ino).not.toBe(before.ino);
  expect(replaced.mode & 0o222).toBe(0);
  expect(await readdir(join(fx.tempDir, "plain-shims", "releases"))).toEqual([first.version]);
});
