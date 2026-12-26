import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeTreeWritable, removeReadOnlyTree } from "./writable-tree-cleanup.ts";

const TEST_PREFIX = "orca-writable-tree-dirs-test-";

/** 在被测代码动某个目录之前，先由「别人」把它删掉。 */
const vanish = vi.hoisted(() => ({ beforeChmod: "", beforeReaddir: "" }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    chmod: async (path: string, mode: number) => {
      if (path === vanish.beforeChmod) await actual.rm(path, { recursive: true });
      return actual.chmod(path, mode);
    },
    readdir: async (path: string) => {
      if (path === vanish.beforeReaddir) await actual.rm(path, { recursive: true });
      return actual.readdir(path);
    },
  };
});

let root = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), TEST_PREFIX));
});

afterEach(async () => {
  vanish.beforeChmod = "";
  vanish.beforeReaddir = "";
  await removeReadOnlyTree(root, TEST_PREFIX);
});

it("只给目录补写权限，普通文件的权限不动，只读文件照样删得掉", async () => {
  const locked = join(root, "locked");
  const file = join(locked, "readonly.txt");
  await mkdir(locked);
  await writeFile(file, "内容\n", "utf8");
  await chmod(file, 0o444);
  await chmod(locked, 0o555);

  await makeTreeWritable(root);
  expect((await stat(locked)).mode & 0o777).toBe(0o700);
  expect((await stat(file)).mode & 0o777).toBe(0o444);

  await removeReadOnlyTree(root, TEST_PREFIX);
  expect(existsSync(root)).toBe(false);
});

it.each(["beforeChmod", "beforeReaddir"] as const)(
  "子目录在处理途中被别人删掉（%s）时不报错，其余的照样删干净",
  async (moment) => {
    const vanishing = join(root, "a-vanishing");
    const locked = join(root, "b-locked");
    await mkdir(vanishing);
    await mkdir(locked);
    await writeFile(join(locked, "file.txt"), "内容\n", "utf8");
    await chmod(locked, 0o555);
    vanish[moment] = vanishing;

    await removeReadOnlyTree(root, TEST_PREFIX);

    expect(existsSync(root)).toBe(false);
  },
);

it("处理只读目录里指向外部只读目录的符号链接时，不跟随修改外部目录权限也不删外部文件", async () => {
  const outsideParent = await mkdtemp(join(tmpdir(), TEST_PREFIX));
  const outsideDir = join(outsideParent, "locked-outside");
  const outsideFile = join(outsideDir, "keep.txt");
  const locked = join(root, "locked");
  await mkdir(outsideDir);
  await writeFile(outsideFile, "内容\n", "utf8");
  await chmod(outsideFile, 0o444);
  await chmod(outsideDir, 0o555);
  await mkdir(locked);
  await symlink(outsideDir, join(locked, "dir-link"));
  await chmod(locked, 0o555);

  try {
    await removeReadOnlyTree(root, TEST_PREFIX);
    expect(existsSync(root)).toBe(false);
    expect(existsSync(outsideFile)).toBe(true);
    expect((await stat(outsideDir)).mode & 0o777).toBe(0o555);
    expect((await stat(outsideFile)).mode & 0o777).toBe(0o444);
  } finally {
    await removeReadOnlyTree(outsideParent, TEST_PREFIX);
  }
});
