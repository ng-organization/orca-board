import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeTreeWritable, removeReadOnlyTree } from "./writable-tree-cleanup.ts";

const TEST_PREFIX = "orca-writable-tree-test-";
const cleanupPaths: string[] = [];

afterEach(async () => {
  for (const dir of cleanupPaths.splice(0).reverse()) {
    await removeReadOnlyTree(dir, TEST_PREFIX);
  }
});

async function makeTempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), TEST_PREFIX));
  cleanupPaths.push(dir);
  return dir;
}

describe("writable-tree-cleanup", () => {
  it("删除包含只读嵌套目录（0o555）与只读文件（0o444）的目录树时不报 EACCES", async () => {
    const root = await makeTempRoot();
    const prebuiltDir = join(root, "tmp", "orca-board-prebuilt-sim");
    const assetsDir = join(prebuiltDir, "assets");
    const iconFile = join(prebuiltDir, "apple-touch-icon.png");
    const bundleFile = join(assetsDir, "index.js");

    await mkdir(assetsDir, { recursive: true });
    await writeFile(iconFile, "icon", "utf8");
    await writeFile(bundleFile, "bundle", "utf8");
    await chmod(iconFile, 0o444);
    await chmod(bundleFile, 0o444);
    await chmod(assetsDir, 0o555);
    await chmod(prebuiltDir, 0o555);

    await removeReadOnlyTree(root, TEST_PREFIX);
    expect(existsSync(root)).toBe(false);
  });

  it("处理只读目录内的符号链接时不跟随修改外部目标文件权限也不误删外部文件", async () => {
    const outsideDir = await makeTempRoot();
    const outsideFile = join(outsideDir, "outside.txt");
    await writeFile(outsideFile, "keep", "utf8");
    await chmod(outsideFile, 0o444);

    const root = await makeTempRoot();
    const lockedDir = join(root, "locked");
    await mkdir(lockedDir, { recursive: true });
    await symlink(outsideFile, join(lockedDir, "link.txt"));
    await chmod(lockedDir, 0o555);

    await makeTreeWritable(root);
    expect((await stat(outsideFile)).mode & 0o777).toBe(0o444);

    await removeReadOnlyTree(root, TEST_PREFIX);
    expect(existsSync(root)).toBe(false);
    expect(existsSync(outsideFile)).toBe(true);
    expect((await stat(outsideFile)).mode & 0o777).toBe(0o444);
  });

  it("前缀不匹配或路径不是绝对路径时拒绝删除，目标不存在时静默返回", async () => {
    const root = await makeTempRoot();
    await removeReadOnlyTree(root, "other-prefix-");
    expect(existsSync(root)).toBe(true);

    await removeReadOnlyTree("relative/orca-writable-tree-test-dir", TEST_PREFIX);
    await expect(
      removeReadOnlyTree(join(tmpdir(), `${TEST_PREFIX}missing-${String(process.pid)}`), TEST_PREFIX),
    ).resolves.toBeUndefined();
  });
});
