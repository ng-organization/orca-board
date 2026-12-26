import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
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

afterEach(() => {
  vi.unstubAllEnvs();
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
it("生成的目录包含真 git 程序目录的全部名字，四个入口换成可执行文件，其余链接到真 git 对应文件", async () => {
  const targetDir = join(workDir, "case1-nested");
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  expect((await readdir(targetDir)).sort()).toEqual(realNames);
  await assertMatchesRealExecPath(targetDir, realExecPath, realNames);
});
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
  await unlink(join(targetDir, sampleLinkName));
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  expect(await snapshotNestedDir(targetDir)).toEqual(baseline);
  await writeFile(join(targetDir, "extra-entry"), "extra\n", "utf8");
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  expect(await snapshotNestedDir(targetDir)).toEqual(baseline);
  const decoy = join(workDir, "decoy-file");
  await writeFile(decoy, "decoy\n", "utf8");
  await unlink(join(targetDir, sampleLinkName));
  await symlink(decoy, join(targetDir, sampleLinkName));
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  expect(await snapshotNestedDir(targetDir)).toEqual(baseline);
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
it("搭到一半写不下去时，旧目录内容不变，不留半成品", async () => {
  const targetDir = join(workDir, "case2-halfway");
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  const baseline = await snapshotNestedDir(targetDir);

  const pathLimit = process.platform === "darwin" ? 1024 : 4096;
  const listedDir = join(workDir, "listed");
  const loopName = "d".repeat(200);
  const longName = "z".repeat(150);
  await mkdir(listedDir);
  await symlink(".", join(listedDir, loopName));
  await writeFile(join(listedDir, "a"), "a\n", "utf8");
  await writeFile(join(listedDir, longName), "z\n", "utf8");
  const loops = Math.floor((pathLimit - 10 - listedDir.length) / (loopName.length + 1));
  let longDir = join(listedDir, ...Array.from({ length: loops }, () => loopName));
  if (longDir.length + longName.length + 1 <= pathLimit) {
    await symlink(".", join(listedDir, "e".repeat(pathLimit - 10 - longDir.length)));
    longDir = join(longDir, "e".repeat(pathLimit - 10 - longDir.length));
  }
  const listingGit = join(workDir, "listing-real-git");
  await writeExecutableScript(
    listingGit,
    [
      "#!/usr/bin/env bash",
      'if [ "$1" = "--exec-path" ]; then',
      `  printf '%s\\n' '${longDir}'`,
      "else",
      "  echo status",
      "fi",
      "",
    ].join("\n"),
  );
  await expect(
    buildNestedGitDir({ realGit: listingGit, shim: fakeShimPath, targetDir }),
  ).rejects.toThrow(/ENAMETOOLONG/u);
  expect(await snapshotNestedDir(targetDir)).toEqual(baseline);
  expect((await readdir(workDir)).filter((name) => name.startsWith(".case2-halfway"))).toEqual([]);
});

it("安装时环境里已经带着别的程序目录，仍链接到真 git 自己的那份", async () => {
  const targetDir = join(workDir, "case4-env");
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  const baseline = await snapshotNestedDir(targetDir);
  vi.stubEnv("GIT_EXEC_PATH", targetDir);
  await buildNestedGitDir({ realGit: realGitPath, shim: fakeShimPath, targetDir });
  expect(await snapshotNestedDir(targetDir)).toEqual(baseline);
});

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

    const nestedRoot = dirname(String(nestedDir));
    const staleNames = [...Array(6).keys()].map((i) => `stale-${String(i)}`);
    for (const [i, name] of staleNames.entries()) {
      await mkdir(join(nestedRoot, name));
      await utimes(join(nestedRoot, name), 1_000_000 + i, 1_000_000 + i);
    }
    const reinstalled = await runInstallerCli(fx, account, []);
    expect(reinstalled.code, reinstalled.stderr).toBe(0);
    const keptNames = (await readdir(nestedRoot)).sort();
    expect(keptNames).toHaveLength(5);
    expect(keptNames).toContain(basename(String(nestedDir)));
    expect(keptNames.filter((name) => name.startsWith("stale-"))).toEqual(staleNames.slice(3));

    const handedMarker = join(fx.tempDir, "handed.txt");
    await writeExecutableScript(gitShim, `#!/bin/sh\nprintf '%s' "$*" > '${handedMarker}'\n`);
    const pushed = await spawnCommand({ bin: join(String(nestedDir), "git"), args: ["push", "origin", "main"], cwd: fx.tempDir, env: runEnv });
    expect(pushed.code, pushed.stderr).toBe(0);
    expect(await readFile(handedMarker, "utf8")).toBe("push origin main");
  } finally {
    await fx.cleanup();
  }
});
