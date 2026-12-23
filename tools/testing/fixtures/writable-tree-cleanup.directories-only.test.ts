import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, stat, writeFile } from "node:fs/promises";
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
