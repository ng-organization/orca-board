import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { installShims } from "./shim-installer.ts";
import {
  INSTALL_SHIMS_SCRIPT,
  REPO_ROOT,
  breakCheckoutWithMissingDep,
  createFakeMainCheckout,
  createInstallerFixture,
  type InstallerFixture,
} from "./install-shims-test-fixture.ts";
import { buildFakeGitHubToken, spawnCommand } from "../../testing/fixtures/guard-runner.ts";

let fx: InstallerFixture;

beforeEach(async () => {
  fx = await createInstallerFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

async function makeIsolatedRunEnv(
  homeName: string,
  pathEntries: readonly string[],
): Promise<Record<string, string | undefined>> {
  const emptyHome = join(fx.tempDir, homeName);
  await mkdir(emptyHome);
  return {
    PATH: pathEntries.join(delimiter),
    HOME: emptyHome,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
}

function buildCliInstallArgs(): readonly string[] {
  return [
    INSTALL_SHIMS_SCRIPT,
    "--bin-dir", fx.binDir,
    "--install-dir", fx.installDir,
    "--real-git", fx.realGitPath,
    "--real-gh", fx.realGhPath,
    "--node-bin", process.execPath,
    "--gitleaks-bin", fx.gitleaksPath,
    "--private-config", fx.privateConfigPath,
    "--bash-bin", fx.bashPath,
  ];
}

it("安装脚本生成带版本快照与写死路径启动文件：换掉 HOME 后干净放行、密钥与私人词照样拦下（#61）", async () => {
  const cliRes = await spawnCommand({
    bin: process.execPath,
    args: buildCliInstallArgs(),
    cwd: REPO_ROOT,
    env: { PATH: fx.toolBinDir, HOME: join(fx.tempDir, "installer-home") },
  });
  expect(cliRes.code, cliRes.stderr).toBe(0);
  expect(cliRes.stdout).toContain("已安装防泄露替身");
  expect(await readFile(join(fx.binDir, "git"), "utf8")).not.toContain("/usr/bin/env");
  expect(await readFile(join(fx.binDir, "gh"), "utf8")).not.toContain("/usr/bin/env");
  expect(await readlink(join(fx.installDir, "current"))).toMatch(/^releases\//u);

  const env = await makeIsolatedRunEnv("completely-empty-home", [fx.binDir, fx.toolBinDir]);
  const cleanSha = await fx.commitLocal("clean.txt", "换 HOME 后的干净提交\n", "clean");
  const pushClean = await spawnCommand({ bin: join(fx.binDir, "git"), args: ["push", "origin", "main"], cwd: fx.localRepo, env });
  expect(pushClean.code, pushClean.stderr).toBe(0);
  expect(await fx.readRemoteMain()).toBe(cleanSha);

  await fx.commitLocal("secret.txt", `token=${buildFakeGitHubToken()}\n`, "secret");
  const pushSecret = await spawnCommand({ bin: join(fx.binDir, "git"), args: ["push", "origin", "main"], cwd: fx.localRepo, env });
  expect(pushSecret.code).not.toBe(0);
  expect(pushSecret.stderr).toContain("github-pat");
  expect(await fx.readRemoteMain()).toBe(cleanSha);

  const ghView = await spawnCommand({ bin: join(fx.binDir, "gh"), args: ["issue", "view", "61"], cwd: fx.tempDir, env });
  expect(ghView.code, ghView.stderr).toBe(0);
  expect(ghView.stdout.trim()).toBe("REAL_GH_VIEW");

  const ghBlocked = await spawnCommand({ bin: join(fx.binDir, "gh"), args: ["issue", "comment", "61", "--body", "主机 fake-host-alpha-88"], cwd: fx.tempDir, env });
  expect(ghBlocked.code).toBe(1);
  expect(ghBlocked.stderr).toContain("fake-private-host");
  expect(await readFile(fx.realGhLogPath, "utf8")).not.toContain("issue comment");
});

it("PATH 仅含替身目录时：非推送照常运行、推送照常检查，写死 gitleaks 缺失时明确拦下不悄悄放行（#61）", async () => {
  const disposableGitleaks = join(fx.tempDir, "disposable-gitleaks");
  await symlink(fx.gitleaksPath, disposableGitleaks);
  await installShims({
    sourceRoot: REPO_ROOT,
    binDir: fx.binDir,
    installDir: fx.installDir,
    realGit: fx.realGitPath,
    realGh: fx.realGhPath,
    nodeBin: process.execPath,
    gitleaksBin: disposableGitleaks,
    privateConfig: fx.privateConfigPath,
    bashBin: fx.bashPath,
  });

  const env = await makeIsolatedRunEnv("tiny-path-home", [fx.binDir]);
  const gitVer = await spawnCommand({ bin: join(fx.binDir, "git"), args: ["--version"], cwd: fx.localRepo, env });
  expect(gitVer.code, gitVer.stderr).toBe(0);
  expect(gitVer.stdout).toMatch(/^git version\b/i);

  const cleanSha = await fx.commitLocal("tiny-clean.txt", "极小 PATH 干净提交\n", "tiny clean");
  const pushClean = await spawnCommand({ bin: join(fx.binDir, "git"), args: ["push", "origin", "main"], cwd: fx.localRepo, env });
  expect(pushClean.code, pushClean.stderr).toBe(0);
  expect(await fx.readRemoteMain()).toBe(cleanSha);

  const ghClean = await spawnCommand({ bin: join(fx.binDir, "gh"), args: ["issue", "comment", "61", "--body", "极小 PATH 干净评论"], cwd: fx.tempDir, env });
  expect(ghClean.code, ghClean.stderr).toBe(0);
  expect(ghClean.stdout.trim()).toBe("REAL_GH_OK");

  await rm(disposableGitleaks);
  const statusStillWorks = await spawnCommand({ bin: join(fx.binDir, "git"), args: ["status", "--short"], cwd: fx.localRepo, env });
  expect(statusStillWorks.code, statusStillWorks.stderr).toBe(0);

  await fx.commitLocal("after-rm-gl.txt", "删 gitleaks 后的提交\n", "after rm gl");
  const pushBlocked = await spawnCommand({ bin: join(fx.binDir, "git"), args: ["push", "origin", "main"], cwd: fx.localRepo, env });
  expect(pushBlocked.code).not.toBe(0);
  expect(pushBlocked.stderr).toContain("未找到 gitleaks");
  expect(await fx.readRemoteMain()).toBe(cleanSha);
});

it("主检出 tools/ 换成引了没装依赖的版本后，推送与 gh 照样走已装版本快照检查（#61）", async () => {
  const fakeCheckout = join(fx.tempDir, "fake-main-checkout");
  await createFakeMainCheckout(fakeCheckout);
  const installed = await installShims({
    sourceRoot: fakeCheckout,
    binDir: fx.binDir,
    installDir: fx.installDir,
    realGit: fx.realGitPath,
    realGh: fx.realGhPath,
    nodeBin: process.execPath,
    gitleaksBin: fx.gitleaksPath,
    privateConfig: fx.privateConfigPath,
    bashBin: fx.bashPath,
  });
  expect(installed.releaseDir).toContain("releases");
  await breakCheckoutWithMissingDep(fakeCheckout);

  const env = await makeIsolatedRunEnv("post-break-home", [fx.binDir]);
  const cleanSha = await fx.commitLocal("isolated-clean.txt", "主检出损坏后照样推\n", "isolated clean");
  const pushClean = await spawnCommand({ bin: join(fx.binDir, "git"), args: ["push", "origin", "main"], cwd: fx.localRepo, env });
  expect(pushClean.code, pushClean.stderr).toBe(0);
  expect(await fx.readRemoteMain()).toBe(cleanSha);

  const fakeToken = buildFakeGitHubToken();
  await fx.commitLocal("isolated-secret.txt", `token=${fakeToken}\n`, "isolated secret");
  const pushSecret = await spawnCommand({ bin: join(fx.binDir, "git"), args: ["push", "origin", "main"], cwd: fx.localRepo, env });
  expect(pushSecret.code).not.toBe(0);
  expect(pushSecret.stderr).toContain("github-pat");
  expect(await fx.readRemoteMain()).toBe(cleanSha);

  const ghBlocked = await spawnCommand({ bin: join(fx.binDir, "gh"), args: ["issue", "comment", "61", "--body", `含 ${fakeToken}`], cwd: fx.tempDir, env });
  expect(ghBlocked.code).toBe(1);
  expect(ghBlocked.stderr).toContain("github-pat");
});

it("已有旧替身排在 PATH 前面时，再次运行安装脚本能自动跳过旧替身找到系统可信真 git 与真 gh 完成重装（#61）", async () => {
  const firstInstall = await installShims({
    sourceRoot: REPO_ROOT,
    binDir: fx.binDir,
    installDir: fx.installDir,
    realGit: fx.realGitPath,
    realGh: fx.realGhPath,
    nodeBin: process.execPath,
    gitleaksBin: fx.gitleaksPath,
    privateConfig: fx.privateConfigPath,
    bashBin: fx.bashPath,
  });

  const reinstall = await installShims({
    sourceRoot: REPO_ROOT,
    binDir: fx.binDir,
    installDir: fx.installDir,
    privateConfig: fx.privateConfigPath,
    env: {
      PATH: [fx.binDir, process.env["PATH"] ?? ""].join(delimiter),
      HOME: process.env["HOME"],
    },
  });
  expect(reinstall.resolvedPaths.realGit).not.toBe(join(fx.binDir, "git"));
  expect(reinstall.resolvedPaths.realGh).not.toBe(join(fx.binDir, "gh"));
  expect(reinstall.resolvedPaths.nodeBin).toBe(join(fx.installDir, "runtime", "node"));
  expect(reinstall.resolvedPaths.gitleaksBin).toContain("gitleaks");
  expect(reinstall.digest).toMatch(/^[0-9a-f]{64}$/u);
  expect(reinstall.releaseDir).toContain(firstInstall.installDir);
});

it("--help 显示账号级新默认位置；显式传入默认 --bin-dir (<HOME>/.local/bin) 时同样迁走旧位置（#279）", async () => {
  const accountRoot = await mkdtemp(join(fx.tempDir, "default-bin-migrate-"));
  const home = join(accountRoot, "home");
  const xdgConfig = join(accountRoot, "xdg-config");
  const xdgData = join(accountRoot, "xdg-data");
  const xdgState = join(accountRoot, "xdg-state");
  const xdgCache = join(accountRoot, "xdg-cache");
  for (const dir of [home, xdgConfig, xdgData, xdgState, xdgCache]) {
    await mkdir(dir, { recursive: true });
  }
  const env = {
    PATH: fx.toolBinDir,
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_STATE_HOME: xdgState,
    XDG_CACHE_HOME: xdgCache,
  };

  const helpRes = await spawnCommand({
    bin: process.execPath,
    args: [INSTALL_SHIMS_SCRIPT, "--help"],
    cwd: accountRoot,
    env,
  });
  expect(helpRes.code, helpRes.stderr).toBe(0);
  expect(helpRes.stdout).toContain("orca-board-shims");
  expect(helpRes.stdout).not.toContain("orca-board/shims");

  const orcaDataDir = join(xdgData, "orca-board");
  const legacyDir = join(orcaDataDir, "shims");
  const legacyRelease = join(legacyDir, "releases", "legacy01-deadbeef");
  await mkdir(legacyRelease, { recursive: true });
  await writeFile(join(legacyRelease, "manifest.json"), "{}\n", "utf8");
  await chmod(join(legacyRelease, "manifest.json"), 0o444);
  await chmod(legacyRelease, 0o555);
  await writeFile(join(orcaDataDir, "keep.txt"), "orca-data\n", "utf8");

  const defaultBinDir = join(home, ".local", "bin");
  const cliRes = await spawnCommand({
    bin: process.execPath,
    args: [
      INSTALL_SHIMS_SCRIPT,
      "--bin-dir", defaultBinDir,
      "--real-git", fx.realGitPath,
      "--real-gh", fx.realGhPath,
      "--node-bin", process.execPath,
      "--gitleaks-bin", fx.gitleaksPath,
      "--private-config", fx.privateConfigPath,
      "--bash-bin", fx.bashPath,
    ],
    cwd: accountRoot,
    env,
  });
  expect(cliRes.code, cliRes.stderr).toBe(0);
  expect(cliRes.stdout).toContain(legacyDir);
  expect(cliRes.stdout).toContain(join(xdgData, "orca-board-shims"));
  expect(cliRes.stdout).toContain("已清掉");
  expect(existsSync(legacyDir)).toBe(false);
  expect(await readFile(join(orcaDataDir, "keep.txt"), "utf8")).toBe("orca-data\n");
});
