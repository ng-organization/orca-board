import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  createIsolatedToolBin,
  runRealGit,
  spawnCommand,
  writeExecutableScript,
} from "../../testing/fixtures/guard-runner.ts";
import { removeReadOnlyTree } from "../../testing/fixtures/writable-tree-cleanup.ts";
import {
  breakCheckoutWithMissingDep,
  createFakeMainCheckout,
  createInstallerFixture,
  type InstallerFixture,
} from "./install-shims-test-fixture.ts";
import {
  createShimAccount,
  runInstallerCli,
  writePrivateConfig,
} from "./installed-shims-test-fixture.ts";
import { buildNestedGitDir } from "./nested-git-dir.ts";

const REPLACED_NAMES = new Set(["git", "git-push", "git-send-pack", "git-http-push"]);
const TEMP_PREFIX = "iso-nested.";

let workDir: string;
let toolBinDir: string;
let realGitPath: string;
let realExecPath: string;
let realNames: string[];
let fakeShimPath: string;
let gitEnv: Readonly<Record<string, string>>;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), TEMP_PREFIX));
  const homeDir = join(workDir, "home");
  await mkdir(homeDir);
  const tools = await createIsolatedToolBin({
    dir: join(workDir, "tool-bin"),
    hostEnv: process.env,
    includeGit: true,
  });
  if (tools.realGitPath === null) {
    throw new Error("测试环境缺少真 git");
  }
  toolBinDir = tools.binDir;
  realGitPath = tools.realGitPath;
  gitEnv = {
    PATH: toolBinDir,
    HOME: homeDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
  };
  realExecPath = await runRealGit(realGitPath, workDir, ["--exec-path"], gitEnv);
  realNames = (await readdir(realExecPath)).sort();
  fakeShimPath = join(workDir, "fake-shim");
  await writeExecutableScript(fakeShimPath, "#!/usr/bin/env bash\nexit 0\n");
});

afterAll(async () => {
  await removeReadOnlyTree(workDir, TEMP_PREFIX);
});

async function snapshotNestedDir(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const name of (await readdir(root)).sort()) {
    const full = join(root, name);
    const info = await lstat(full);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isSymbolicLink()) {
      out[name] = `link:${await readlink(full)}`;
    } else if (info.isDirectory()) {
      out[name] = `dir:${mode}`;
    } else {
      out[name] = `file:${mode}:${createHash("sha256").update(await readFile(full)).digest("hex")}`;
    }
  }
  return out;
}

async function assertMatchesRealExecPath(targetDir: string, expectedExecPath: string, expectedNames: readonly string[]): Promise<void> {
  const actualNames = (await readdir(targetDir)).sort();
  expect(actualNames).toEqual(expectedNames);
  for (const name of expectedNames) {
    const entryPath = join(targetDir, name);
    const realEntryPath = join(expectedExecPath, name);
    const info = await lstat(entryPath);
    if (REPLACED_NAMES.has(name)) {
      expect(info.isSymbolicLink(), name).toBe(false);
      expect(info.isFile(), name).toBe(true);
      expect((info.mode & 0o111) !== 0, name).toBe(true);
    } else {
      expect(info.isSymbolicLink(), name).toBe(true);
      expect(await realpath(entryPath), name).toBe(await realpath(realEntryPath));
    }
  }
}

async function findNestedGitDir(root: string, expectedNames: readonly string[]): Promise<string | undefined> {
  const expectedSet = new Set(expectedNames);
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = join(root, entry.name);
    const childNames = await readdir(candidate);
    if (childNames.length === expectedSet.size && childNames.every((name) => expectedSet.has(name))) {
      return candidate;
    }
    const found = await findNestedGitDir(candidate, expectedNames);
    if (found !== undefined) return found;
  }
  return undefined;
}

// 用例 1：目录里的名字跟真 git 程序目录一样多；除了换掉的四个，其余都指到真的那份
it("生成的目录包含真 git 程序目录的全部名字，四个入口换成可执行文件，其余链接到真 git 对应文件", async () => {
  const targetDir = join(workDir, "case1-nested");
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  expect((await readdir(targetDir)).sort()).toEqual(realNames);
  await assertMatchesRealExecPath(targetDir, realExecPath, realNames);
});

// 用例 2：幂等、缺/多/指错/被改后重装恢复、搭到一半失败保留旧目录可用
it("重复构建结果一致，缺失、多余、指错或改动里层脚本后重装均恢复原状", async () => {
  const targetDir = join(workDir, "case2-repair");
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  const baseline = await snapshotNestedDir(targetDir);

  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  expect(await snapshotNestedDir(targetDir)).toEqual(baseline);

  const sampleLinkName = realNames.find((name) => !REPLACED_NAMES.has(name));
  if (sampleLinkName === undefined) {
    throw new Error("真 git 程序目录缺少除四个入口以外的文件");
  }

  // 少一个
  await unlink(join(targetDir, sampleLinkName));
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  expect(await snapshotNestedDir(targetDir)).toEqual(baseline);

  // 多一个
  await writeFile(join(targetDir, "extra-entry"), "extra\n", "utf8");
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  expect(await snapshotNestedDir(targetDir)).toEqual(baseline);

  // 指错一个
  const decoy = join(workDir, "decoy-file");
  await writeFile(decoy, "decoy\n", "utf8");
  await unlink(join(targetDir, sampleLinkName));
  await symlink(decoy, join(targetDir, sampleLinkName));
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  expect(await snapshotNestedDir(targetDir)).toEqual(baseline);

  // 里层脚本被改过
  const nestedGit = join(targetDir, "git");
  await chmod(nestedGit, 0o755);
  await writeFile(nestedGit, "#!/usr/bin/env bash\necho TAMPERED\n", "utf8");
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  expect(await snapshotNestedDir(targetDir)).toEqual(baseline);
});

it("重新构建中途失败时，旧目录内容不变且仍可执行", async () => {
  const targetDir = join(workDir, "case2-rollback");
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  const baseline = await snapshotNestedDir(targetDir);

  const failingGit = join(workDir, "failing-real-git");
  await writeExecutableScript(failingGit, "#!/usr/bin/env bash\necho boom >&2\nexit 1\n");

  await expect(
    buildNestedGitDir({ realGit: failingGit, shim: fakeShimPath, targetDir }),
  ).rejects.toThrow();

  expect(await snapshotNestedDir(targetDir)).toEqual(baseline);
  const res = await spawnCommand({
    bin: join(targetDir, "git"),
    args: ["--version"],
    cwd: workDir,
    env: gitEnv,
  });
  expect(res.code, res.stderr).toBe(0);
  expect(res.stdout).toMatch(/^git version\b/iu);
});

// 用例 4：安装器装完后这份目录在、内容对
it("安装器完成后，账号级安装目录下存在内容完整的里层 git 目录", async () => {
  const fx: InstallerFixture = await createInstallerFixture();
  try {
    const account = await createShimAccount(fx);
    await writePrivateConfig(join(account.xdgConfig, "orca-board", "gitleaks-private.toml"));
    const checkout = join(fx.tempDir, "fake-main-checkout");
    await createFakeMainCheckout(checkout);

    const installed = await runInstallerCli(fx, account, ["--source-root", checkout]);
    expect(installed.code, installed.stderr).toBe(0);
    await breakCheckoutWithMissingDep(checkout);

    const newRoot = join(account.xdgData, "orca-board-shims");
    const fxExecPath = await runRealGit(fx.realGitPath, fx.tempDir, ["--exec-path"], {
      PATH: fx.toolBinDir,
      HOME: account.home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file",
    });
    const fxRealNames = (await readdir(fxExecPath)).sort();
    const nestedDir = await findNestedGitDir(newRoot, fxRealNames);
    expect(nestedDir).toBeDefined();
    await assertMatchesRealExecPath(String(nestedDir), fxExecPath, fxRealNames);

    const gitShim = join(account.home, ".local", "bin", "git");
    const runEnv = {
      PATH: dirname(gitShim),
      HOME: account.home,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_ALLOW_PROTOCOL: "file",
    };
    const res = await spawnCommand({
      bin: join(String(nestedDir), "git"),
      args: ["--version"],
      cwd: fx.tempDir,
      env: runEnv,
    });
    expect(res.code, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/^git version\b/iu);
  } finally {
    await fx.cleanup();
  }
});
