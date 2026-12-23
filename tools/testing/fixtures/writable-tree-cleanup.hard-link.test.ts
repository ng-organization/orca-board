import { existsSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { removeReadOnlyTree } from "./writable-tree-cleanup.ts";

const TEST_PREFIX = "orca-writable-tree-link-test-";
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await removeReadOnlyTree(root, TEST_PREFIX);
  }
});

async function makeTempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), TEST_PREFIX));
  roots.push(root);
  return root;
}

// 安装替身时会把本机的 node 硬链接进临时目录；硬链接共用权限，清理时改了它，本机的 node 就不能执行了。
it("只读目录里有外部文件的硬链接时，删掉目录但不改外部文件的权限", async () => {
  const outside = join(await makeTempRoot(), "node");
  await writeFile(outside, "binary", "utf8");
  await chmod(outside, 0o755);
  const root = await makeTempRoot();
  const locked = join(root, "releases");
  await mkdir(locked);
  await link(outside, join(locked, "node"));
  await chmod(locked, 0o555);

  await removeReadOnlyTree(root, TEST_PREFIX);

  expect(existsSync(root)).toBe(false);
  expect((await stat(outside)).mode & 0o777).toBe(0o755);
});
