import { constants, existsSync } from "node:fs";
import { access, chmod, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { buildFakeGitHubToken } from "../../testing/fixtures/guard-runner.ts";
import { createInstallerFixture, type InstallerFixture } from "./install-shims-test-fixture.ts";
import {
  createPushRepo,
  createShimAccount,
  linesReferencing,
  pushMain,
  runInstallerCli,
  seedOldInstall,
  snapshotTree,
  type ShimAccount,
} from "./installed-shims-test-fixture.ts";

let fx: InstallerFixture;
let account: ShimAccount;

beforeEach(async () => {
  fx = await createInstallerFixture();
  account = await createShimAccount(fx);
});

afterEach(async () => {
  await fx.cleanup();
});

it("--help 只打印帮助、退出码 0；参数写错时退出码 1；两种都不动账号目录", async () => {
  const before = await snapshotTree(account.root);
  const help = await runInstallerCli(fx, account, ["--help"]);
  expect(help.code, help.stderr).toBe(0);
  expect(help.stdout).toContain("orca-board-shims");
  const typo = await runInstallerCli(fx, account, ["--bin-dirs", join(account.root, "x")]);
  expect(typo.code).toBe(1);
  expect(typo.stderr).toContain("未知参数：--bin-dirs");
  expect(await snapshotTree(account.root)).toEqual(before);
});

it("命令行给的 --real-git、--real-gh、--node-bin 真的用上：指到不存在的文件就拒装并写出那个路径", async () => {
  for (const flag of ["--real-git", "--real-gh", "--node-bin"]) {
    const missing = join(fx.tempDir, `missing${flag}`);
    const res = await runInstallerCli(fx, account, ["--private-config", fx.privateConfigPath, flag, missing]);
    expect(res.code, flag).toBe(1);
    expect(res.stderr).toContain(missing);
  }
  expect(existsSync(join(account.home, ".local"))).toBe(false);
});

it("--install-dir 指到 orca 默认数据目录里面时拒装：退出码非 0，写明该装到哪，整个账号目录一样东西都没动", async () => {
  const { defaultBinDir } = await seedOldInstall(account);
  const before = await snapshotTree(account.root);
  const res = await runInstallerCli(fx, account, [
    "--private-config", fx.privateConfigPath,
    "--bin-dir", defaultBinDir,
    "--install-dir", join(account.orcaDataDir, "new-shims", "deeper"),
  ]);
  expect(res.code).toBe(1);
  expect(res.stderr).toContain(join(account.xdgData, "orca-board-shims"));
  expect(await snapshotTree(account.root)).toEqual(before);
});

it("旧位置删不掉时退出码非 0，写明旧路径和手动删除办法；两个启动文件已经切到新快照，推密钥照样被拦", async () => {
  const { oldRoot, defaultBinDir } = await seedOldInstall(account);
  await chmod(account.orcaDataDir, 0o555);
  await expect(access(account.orcaDataDir, constants.W_OK), "前提：上级目录不可写（以 root 跑时造不出来）").rejects.toThrow();

  const res = await runInstallerCli(fx, account, ["--private-config", fx.privateConfigPath, "--bin-dir", defaultBinDir]);
  expect(res.code).toBe(1);
  expect(res.stderr).toContain(`rm -rf '${oldRoot}'`);
  const newReleases = join(account.xdgData, "orca-board-shims", "releases");
  for (const name of ["git", "gh"]) {
    const launcher = await readFile(join(defaultBinDir, name), "utf8");
    expect(linesReferencing(launcher, newReleases)).not.toEqual([]);
    expect(linesReferencing(launcher, oldRoot)).toEqual([]);
  }

  const repo = await createPushRepo(fx);
  const base = await repo.remoteMain();
  await repo.commitOnRemoteMain(`token=${buildFakeGitHubToken()}\n`);
  const gitShim = join(defaultBinDir, "git");
  const push = await pushMain(gitShim, repo, { ...account.env, PATH: dirname(gitShim) });
  expect(push.code).not.toBe(0);
  expect(push.stderr).toContain("github-pat");
  expect(await repo.remoteMain()).toBe(base);
});
