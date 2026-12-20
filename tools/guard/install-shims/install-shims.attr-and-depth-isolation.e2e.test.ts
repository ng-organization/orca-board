import { access, chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { installShims, type InstallShimsResult } from "./shim-installer.ts";
import {
  REPO_ROOT,
  createInstallerFixture,
  type InstallerFixture,
} from "./install-shims-test-fixture.ts";
import {
  buildFakeGitHubToken,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { CHECK_GIT_PUSH_SCRIPT } from "../git-push/git-push-test-fixture.ts";

let fx: InstallerFixture;

beforeEach(async () => {
  fx = await createInstallerFixture();
});

afterEach(async () => {
  await fx.cleanup();
});

it("复核 #1：git --attr-source HEAD push 不能穿透已装替身绕过防泄露扫描", async () => {
  const installed = await installShims({
    sourceRoot: REPO_ROOT,
    binDir: fx.binDir,
    installDir: fx.installDir,
    realGit: fx.realGitPath,
    realGh: fx.realGhPath,
    gitleaksBin: fx.gitleaksPath,
    privateConfig: fx.privateConfigPath,
    bashBin: fx.bashPath,
  });

  const remoteBefore = await fx.readRemoteMain();
  await fx.commitLocal("attr-bypass.txt", "包含 fake-host-alpha-88\n", "attr source test");

  const emptyHome = join(fx.tempDir, "attr-home");
  await mkdir(emptyHome);
  const res = await spawnCommand({
    bin: installed.gitShimPath,
    args: ["--attr-source", "HEAD", "push", "origin", "main"],
    cwd: fx.localRepo,
    env: {
      PATH: fx.binDir,
      HOME: emptyHome,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  expect(res.code).not.toBe(0);
  expect(res.stderr).toContain("fake-private-host");
  expect(await fx.readRemoteMain()).toBe(remoteBefore);
});

it("复核 #2：恶意 ORCA_BOARD_GIT_DEPTH 不能触发 bash 算术命令注入，负数深度也不能绕过递归上限", async () => {
  const installed = await installShims({
    sourceRoot: REPO_ROOT,
    binDir: fx.binDir,
    installDir: fx.installDir,
    realGit: fx.realGitPath,
    realGh: fx.realGhPath,
    gitleaksBin: fx.gitleaksPath,
    privateConfig: fx.privateConfigPath,
    bashBin: fx.bashPath,
  });

  const pwnMarker = join(fx.tempDir, "arith-pwned.txt");
  const injected = await spawnCommand({
    bin: installed.gitShimPath,
    args: ["--version"],
    cwd: fx.localRepo,
    env: {
      PATH: fx.binDir,
      HOME: fx.tempDir,
      ORCA_BOARD_GIT_DEPTH: `skip_next[$(echo PWNED > "${pwnMarker}")0]`,
    },
  });
  expect(injected.code).not.toBe(0);
  await expect(access(pwnMarker)).rejects.toThrow();

  const negative = await spawnCommand({
    bin: installed.gitShimPath,
    args: ["--version"],
    cwd: fx.localRepo,
    env: {
      PATH: fx.binDir,
      HOME: fx.tempDir,
      ORCA_BOARD_GIT_DEPTH: "-999999",
    },
  });
  expect(negative.code).not.toBe(0);

  const negativeGh = await spawnCommand({
    bin: installed.ghShimPath,
    args: ["issue", "view", "61"],
    cwd: fx.tempDir,
    env: {
      PATH: fx.binDir,
      HOME: fx.tempDir,
      ORCA_BOARD_GH_DEPTH: "-999999",
    },
  });
  expect(negativeGh.code).not.toBe(0);
});

it("复核 #3：不传 --node-bin 与 --gitleaks-bin 时，真实自动发现（含 Ubuntu UPG 0775 目录）正常完成安装", async () => {
  const installed = await installShims({
    sourceRoot: REPO_ROOT,
    binDir: fx.binDir,
    installDir: fx.installDir,
    privateConfig: fx.privateConfigPath,
    env: {
      PATH: [fx.binDir, process.env["PATH"] ?? ""].join(delimiter),
      HOME: process.env["HOME"],
    },
  });
  expect(installed.resolvedPaths.nodeBin).toBe(join(fx.installDir, "runtime", "node"));
  expect(installed.resolvedPaths.gitleaksBin).toContain("gitleaks");
  expect(installed.resolvedPaths.realGit).not.toBe(join(fx.binDir, "git"));
  expect(installed.resolvedPaths.realGh).not.toBe(join(fx.binDir, "gh"));

  const worldWritableGh = join(fx.tempDir, "world-writable-gh");
  await writeExecutableScript(
    worldWritableGh,
    `#!${fx.bashPath}\nif [ "\${1:-}" = "--version" ]; then echo "gh version 2.80.0"; exit 0; fi\n`,
  );
  await chmod(worldWritableGh, 0o777);
  await expect(
    installShims({
      sourceRoot: REPO_ROOT,
      binDir: fx.binDir,
      installDir: fx.installDir,
      realGh: worldWritableGh,
      privateConfig: fx.privateConfigPath,
      env: {
        PATH: process.env["PATH"],
        HOME: process.env["HOME"],
      },
    }),
  ).rejects.toThrow(/写权限/);
  await rm(worldWritableGh);
});

function installWithFixture(): Promise<InstallShimsResult> {
  return installShims({
    sourceRoot: REPO_ROOT,
    binDir: fx.binDir,
    installDir: fx.installDir,
    realGit: fx.realGitPath,
    realGh: fx.realGhPath,
    gitleaksBin: fx.gitleaksPath,
    privateConfig: fx.privateConfigPath,
    bashBin: fx.bashPath,
  });
}

it("复核 #4：ORCA_BOARD_SHIM_DIGEST 不泄漏进仓库自身 pre-push 钩子或真 gh 子进程，也不误伤仓内 .ts 脚本", async () => {
  const installed = await installWithFixture();
  const hookEnvDump = join(fx.tempDir, "hook-env.log");
  await writeExecutableScript(
    join(fx.localRepo, ".git", "hooks", "pre-push"),
    [
      `#!${fx.bashPath}`,
      `printf 'DIGEST=%s|VER=%s\\n' "\${ORCA_BOARD_SHIM_DIGEST:-}" "\${ORCA_BOARD_SHIM_VERSION:-}" > "${hookEnvDump}"`,
      `"${process.execPath}" "${CHECK_GIT_PUSH_SCRIPT}" --version > /dev/null`,
      "",
    ].join("\n"),
  );

  const emptyHome = join(fx.tempDir, "leak-home");
  await mkdir(emptyHome);
  await fx.commitLocal("hook-ts.txt", "clean\n", "hook runs repo ts");
  const pushRes = await spawnCommand({
    bin: installed.gitShimPath,
    args: ["push", "origin", "main"],
    cwd: fx.localRepo,
    env: { PATH: [fx.binDir, fx.toolBinDir].join(delimiter), HOME: emptyHome, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  });
  expect(pushRes.code, pushRes.stderr).toBe(0);
  expect((await readFile(hookEnvDump, "utf8")).trim()).toBe("DIGEST=|VER=");

  const fakeGhEnvDump = join(fx.tempDir, "gh-env.log");
  await writeFile(
    fx.realGhPath,
    [
      `#!${fx.bashPath}`,
      'if [ "${1:-}" = "--version" ]; then echo "gh version 2.80.0 (test)"; exit 0; fi',
      `printf 'DIGEST=%s|VER=%s\\n' "\${ORCA_BOARD_SHIM_DIGEST:-}" "\${ORCA_BOARD_SHIM_VERSION:-}" > "${fakeGhEnvDump}"`,
      "",
    ].join("\n"),
    "utf8",
  );
  const ghRes = await spawnCommand({ bin: installed.ghShimPath, args: ["issue", "view", "61"], cwd: fx.tempDir, env: { PATH: fx.binDir, HOME: emptyHome } });
  expect(ghRes.code, ghRes.stderr).toBe(0);
  expect((await readFile(fakeGhEnvDump, "utf8")).trim()).toBe("DIGEST=|VER=");

  await fx.commitLocal("still-checks.txt", `token=${buildFakeGitHubToken()}\n`, "still checks");
  const directTsWithDigest = await spawnCommand({
    bin: process.execPath,
    args: [CHECK_GIT_PUSH_SCRIPT, "push", "origin", "main"],
    cwd: fx.localRepo,
    env: {
      PATH: fx.toolBinDir, HOME: emptyHome, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      ORCA_BOARD_SHIM_DIGEST: installed.digest, ORCA_BOARD_REAL_GIT: fx.realGitPath,
      ORCA_BOARD_NODE_BIN: process.execPath, ORCA_BOARD_GITLEAKS_BIN: fx.gitleaksPath,
      ORCA_BOARD_PRIVATE_GITLEAKS: fx.privateConfigPath,
    },
  });
  expect(directTsWithDigest.code).not.toBe(0);
  expect(directTsWithDigest.stderr).toContain("github-pat");
  expect(directTsWithDigest.stderr).not.toContain("快照完整性");
});
