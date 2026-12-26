import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { expect, it } from "vitest";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

const SNAPSHOT_LISTS = ["REQUIRED_SNAPSHOT_FILES"] as const;
const MARKER_LISTS = ["GIT_WRAPPER_MARKERS", "GH_WRAPPER_MARKERS", "GIT_SHIM_MARKERS"] as const;

const EXPECTED_SNAPSHOT_NAMES = ["check-git-push.mjs", "check-outbound-github.mjs", "git-push-hooks/pre-push"] as const;
const EXPECTED_MARKER_NAMES = [
  "check-git-push.mjs",
  "check-git-push.ts",
  "check-outbound-github.mjs",
  "check-outbound-github.ts",
  "git-push-shim.sh",
] as const;

async function sourceFiles(): Promise<string[]> {
  const roots = [join(REPO_ROOT, "tools")];
  for (const pkg of await readdir(join(REPO_ROOT, "packages"))) {
    if (existsSync(join(REPO_ROOT, "packages", pkg, "src"))) roots.push(join(REPO_ROOT, "packages", pkg, "src"));
  }
  const files: string[] = [];
  for (const root of roots) {
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".ts") || entry.name.endsWith(".test.ts")) continue;
      const full = join(entry.parentPath, entry.name);
      if (!full.split(sep).includes("node_modules")) files.push(full);
    }
  }
  return files;
}

async function listedNames(constNames: readonly string[]): Promise<Map<string, string[]>> {
  const found = new Map<string, { file: string; names: string[] }[]>();
  for (const file of await sourceFiles()) {
    const text = await readFile(file, "utf8");
    for (const name of constNames) {
      const re = new RegExp(`\\bconst\\s+${name}\\b[^=]*=\\s*(?:new\\s+Set\\s*\\(\\s*)?\\[([^\\]]*)\\]`, "gu");
      for (const match of text.matchAll(re)) {
        const names = [...(match[1] ?? "").matchAll(/["'`]([^"'`]+)["'`]/gu)].map((m) => m[1] ?? "");
        found.set(name, [...(found.get(name) ?? []), { file, names }]);
      }
    }
  }
  const result = new Map<string, string[]>();
  for (const name of constNames) {
    const hits = found.get(name) ?? [];
    if (hits.length !== 1) {
      throw new Error(`常量 ${name} 应在 tools/ 或 packages/*/src 的非测试源码里恰好定义一处，实际 ${String(hits.length)} 处：${hits.map((h) => h.file).join("、")}`);
    }
    result.set(name, hits[0]?.names ?? []);
  }
  return result;
}

function entryPathFor(name: string): string | null {
  if (name === "manifest.json") return null;
  if (name.endsWith(".mjs")) return `tools/${name.slice(0, -".mjs".length)}.ts`;
  if (/\.(?:ts|sh)$/u.test(name) || name.includes("/")) return `tools/${name}`;
  return null;
}

function missingEntries(names: readonly string[]): string[] {
  return names
    .map((name) => ({ name, path: entryPathFor(name) }))
    .filter((item): item is { name: string; path: string } => item.path !== null && !existsSync(join(REPO_ROOT, item.path)))
    .map((item) => `${item.name} → ${item.path}`);
}

it("第 4 条：快照完整性检查认的文件都由 tools 根上原名原位的入口生成（入口名不变）", async () => {
  const lists = await listedNames(SNAPSHOT_LISTS);
  const names = [...lists.values()].flat();
  expect(names).toEqual(expect.arrayContaining([...EXPECTED_SNAPSHOT_NAMES]));
  expect(missingEntries(names), "快照认的文件在 tools 根上找不到对应入口").toEqual([]);
});

it("第 4 条：「这是替身不是真 git / gh」的标记认的文件名都还在 tools 根上存在（入口名不变）", async () => {
  const lists = await listedNames(MARKER_LISTS);
  const names = [...lists.values()].flat();
  expect(names).toEqual(expect.arrayContaining([...EXPECTED_MARKER_NAMES]));
  expect(missingEntries(names), "替身标记认的文件在 tools 根上找不到").toEqual([]);
});
