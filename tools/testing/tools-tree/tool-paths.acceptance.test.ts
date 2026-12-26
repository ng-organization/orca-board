import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, posix, relative, resolve, sep } from "node:path";
import { parseJson } from "@orca-board/contract";
import { expect, it } from "vitest";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const PackageScriptsSchema = z.object({ scripts: z.record(z.string(), z.string()) });

const TOOLS_PATH_RE = /(?<![\w.-])tools\/[\w./*{},-]*[\w*}]/gu;

interface PathRef {
  readonly where: string;
  readonly path: string;
}

function toolsPathsIn(where: string, text: string): PathRef[] {
  return text.split("\n").flatMap((line, index) =>
    [...line.matchAll(TOOLS_PATH_RE)].map((m) => ({ where: `${where}:${String(index + 1)}`, path: posix.normalize(m[0]) })),
  );
}

function globToRegExp(glob: string): RegExp {
  const source = glob
    .replace(/[.+^$()|[\]\\]/gu, "\\$&")
    .replaceAll("**/", "\u0000")
    .replaceAll("**", "\u0001")
    .replaceAll("*", "[^/]*")
    .replaceAll("\u0000", "(?:.*/)?")
    .replaceAll("\u0001", ".*")
    .replace(/\{[^}]*\}/gu, (group) => `(?:${group.slice(1, -1).split(",").join("|")})`);
  return new RegExp(`^${source}$`, "u");
}

async function toolsFiles(): Promise<string[]> {
  const entries = await readdir(join(REPO_ROOT, "tools"), { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => relative(REPO_ROOT, join(entry.parentPath, entry.name)).split(sep).join("/"));
}

async function brokenRefs(refs: readonly PathRef[]): Promise<string[]> {
  const files = await toolsFiles();
  return refs
    .filter((ref) => {
      if (/[*{]/u.test(ref.path)) {
        const re = globToRegExp(ref.path);
        return !files.some((file) => re.test(file));
      }
      return !existsSync(join(REPO_ROOT, ref.path));
    })
    .map((ref) => `${ref.where} ${ref.path}`);
}

async function readDirFiles(dir: string, filter: (name: string) => boolean): Promise<{ rel: string; text: string }[]> {
  const names = (await readdir(join(REPO_ROOT, dir), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && filter(entry.name))
    .map((entry) => entry.name)
    .sort();
  return Promise.all(names.map(async (name) => ({ rel: `${dir}/${name}`, text: await readFile(join(REPO_ROOT, dir, name), "utf8") })));
}

it("第 5 条：package.json 每个脚本里写的 tools/… 路径都指向真文件", async () => {
  const { scripts } = parseJson(await readFile(join(REPO_ROOT, "package.json"), "utf8"), PackageScriptsSchema);
  const refs = Object.entries(scripts).flatMap(([name, script]) => toolsPathsIn(`package.json scripts.${name}`, script));
  expect(refs.length, "package.json 脚本里应至少引用一个 tools/ 下的文件").toBeGreaterThan(0);
  expect(await brokenRefs(refs)).toEqual([]);
});

it("第 5 条：.github/workflows/*.yml 里写的 tools/… 路径都指向真文件", async () => {
  const workflows = await readDirFiles(".github/workflows", (name) => /\.ya?ml$/u.test(name));
  const refs = workflows.flatMap((file) => toolsPathsIn(file.rel, file.text));
  expect(refs.length, "工作流里应至少引用一个 tools/ 下的文件").toBeGreaterThan(0);
  expect(await brokenRefs(refs)).toEqual([]);
});

it("第 5 条：.githooks/* 里写的 tools/… 路径都指向真文件（提交前、推送前照常调到扫描）", async () => {
  const hooks = await readDirFiles(".githooks", () => true);
  const refs = hooks.flatMap((file) => toolsPathsIn(file.rel, file.text));
  expect(hooks.map((file) => file.rel)).toEqual(expect.arrayContaining([".githooks/pre-commit", ".githooks/pre-push"]));
  expect(refs.length, ".githooks 里应至少引用一个 tools/ 下的文件").toBeGreaterThan(0);
  expect(await brokenRefs(refs)).toEqual([]);
});
