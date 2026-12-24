// #1360：打快照时，工作区包里没被用到名字的模块会整个摇掉，只为副作用的 `import "…"` 会悄悄失效。
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { WORKSPACE_PACKAGE_NAMES } from "../install-shims/shim-snapshot-bundle.ts";

const PACKAGES_DIR = resolve(import.meta.dirname, "..", "..", "..", "packages");

it.each(WORKSPACE_PACKAGE_NAMES)("%s 的源码里没有只为副作用的 import", async (pkg) => {
  const srcDir = join(PACKAGES_DIR, pkg, "src");
  const names = (await readdir(srcDir, { recursive: true })).filter(
    (name) => /\.tsx?$/u.test(name) && !/\.test\.|test-fixture|e2e-helper/u.test(name),
  );
  expect(names.length).toBeGreaterThan(0);
  const offenders = await Promise.all(
    names.map(async (name) => (/^\s*import\s*["']/mu.test(await readFile(join(srcDir, name), "utf8")) ? name : null)),
  );
  expect(offenders.filter((name) => name !== null)).toEqual([]);
});
