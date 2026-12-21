import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createHooksTestFixture } from "./hooks-test-fixture.ts";

it("HooksTestFixture.reset 彻底复原暂存区、提交、分支与额外临时文件并保留基础软链", async () => {
  const fx = await createHooksTestFixture();
  try {
    const baseSha = await fx.git(["rev-parse", "HEAD"]);
    await fx.git(["checkout", "-q", "-b", "temp-branch"]);
    await fx.commitFile("committed.txt", "extra\n", "extra commit");
    await mkdir(join(fx.repoDir, "nested"), { recursive: true });
    await writeFile(join(fx.repoDir, "nested", "staged.txt"), "staged\n", "utf8");
    await fx.git(["add", "nested/staged.txt"]);
    await writeFile(join(fx.repoDir, "untracked.txt"), "untracked\n", "utf8");
    await writeFile(join(fx.tempDir, "extra-priv.toml"), "# extra\n", "utf8");
    await mkdir(join(fx.tempDir, "node_modules", "tmp"), { recursive: true });

    await fx.reset();

    expect(await fx.git(["rev-parse", "HEAD"])).toBe(baseSha);
    expect(await fx.git(["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    expect(await fx.git(["diff", "--cached", "--name-only"])).toBe("");
    expect((await readdir(fx.repoDir)).sort()).toEqual([
      ".git",
      ".gitleaks.toml",
      "node_modules",
      "packages",
      "tools",
    ]);
    expect((await readdir(fx.tempDir)).sort()).toEqual([
      "fake-home",
      "fake-private.toml",
      "repo",
      "runner-temp",
      "tool-bin",
    ]);
    expect((await lstat(join(fx.repoDir, "tools"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(fx.repoDir, "packages"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(fx.repoDir, "node_modules"))).isSymbolicLink()).toBe(true);
  } finally {
    await fx.cleanup();
  }
});
