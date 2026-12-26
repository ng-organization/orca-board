import { mkdir, readdir, readFile, utimes } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { expect, it } from "vitest";
import { runRealGit, spawnCommand, writeExecutableScript } from "../../testing/fixtures/guard-runner.ts";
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
import { assertMatchesRealExecPath } from "./nested-git-dir-test-fixture.ts";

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
