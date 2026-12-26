import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect, it } from "vitest";

function findRepoRoot(start: string): string {
  let dir = start;
  while (!existsSync(join(dir, "pnpm-workspace.yaml"))) {
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`从 ${start} 往上找不到 pnpm-workspace.yaml`);
    dir = parent;
  }
  return dir;
}

const REPO_ROOT = findRepoRoot(import.meta.dirname);
const SELF = relative(REPO_ROOT, import.meta.filename);
const MOVED_PACKAGES = ["packages/contract", "packages/leak-scan", "packages/outbound-args"] as const;
const LITERAL = String.raw`(?:"[^"\\\n]*"|'[^'\\\n]*')`;
const DIRNAME_CALL = new RegExp(String.raw`\b(?:resolve|join)\(\s*import\.meta\.dirname\s*((?:,\s*${LITERAL}\s*)+),?\s*\)`, "gu");
const URL_CALL = new RegExp(String.raw`\bnew\s+URL\(\s*(${LITERAL})\s*,\s*import\.meta\.url\s*\)`, "gu");
const ANY_META = /\bimport\.meta\.(?:dirname|url|filename)\b/gu;

interface OwnLocationRef {
  readonly file: string;
  readonly line: number;
  readonly call: string;
  readonly target: string;
}

interface ScanResult {
  readonly refs: readonly OwnLocationRef[];
  readonly unrecognized: readonly string[];
}

function listCodeFiles(pkg: string): string[] {
  const src = join(REPO_ROOT, pkg, "src");
  return readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((rel) => /\.tsx?$/u.test(rel) && !/(?:^|\/)node_modules\//u.test(rel))
    .map((rel) => `${pkg}/src/${rel}`)
    .filter((rel) => rel !== SELF);
}

function lineAt(text: string, index: number): number {
  return text.slice(0, index).split("\n").length;
}

function literalsOf(group: string): string[] {
  return [...group.matchAll(new RegExp(LITERAL, "gu"))].map((match) => match[0].slice(1, -1));
}

function scanFile(rel: string): ScanResult {
  const text = readFileSync(join(REPO_ROOT, rel), "utf8");
  const dir = dirname(join(REPO_ROOT, rel));
  const covered: [number, number][] = [];
  const refs: OwnLocationRef[] = [];
  const record = (match: RegExpExecArray, parts: readonly string[]): void => {
    covered.push([match.index, match.index + match[0].length]);
    refs.push({ file: rel, line: lineAt(text, match.index), call: match[0].replace(/\s+/gu, " "), target: resolve(dir, ...parts) });
  };
  for (const match of text.matchAll(DIRNAME_CALL)) record(match, literalsOf(match[1] ?? ""));
  for (const match of text.matchAll(URL_CALL)) record(match, literalsOf(match[1] ?? ""));
  const unrecognized = [...text.matchAll(ANY_META)]
    .filter((match) => !covered.some(([start, end]) => match.index >= start && match.index < end))
    .map((match) => `${rel}:${String(lineAt(text, match.index))}`);
  return { refs, unrecognized };
}

function scanMovedPackages(): ScanResult {
  const results = MOVED_PACKAGES.flatMap(listCodeFiles).map(scanFile);
  return { refs: results.flatMap((r) => r.refs), unrecognized: results.flatMap((r) => r.unrecognized) };
}

function describeMissing(ref: OwnLocationRef): string | null {
  const where = `${ref.file}:${String(ref.line)} ${ref.call} → ${relative(REPO_ROOT, ref.target)}`;
  if (!existsSync(ref.target)) return `${where}（不存在）`;
  const stat = statSync(ref.target);
  if (stat.isDirectory()) return readdirSync(ref.target).length > 0 ? null : `${where}（空目录）`;
  return stat.size > 0 ? null : `${where}（空文件）`;
}

const SCAN = scanMovedPackages();

it("第 3 条：被搬的几个包里，按自身位置找文件的 import.meta 写法都认得出来（认不出就核对不了层数）", () => {
  expect(SCAN.unrecognized, "这些 import.meta 用法不是 resolve/join(import.meta.dirname, \"…\") 或 new URL(\"…\", import.meta.url)").toEqual([]);
  expect(SCAN.refs.length, "一处按自身位置找文件的写法都没扫到，扫描范围不对").toBeGreaterThan(0);
});

it("第 3 条：按自身位置找的文件都真实存在、内容非空", () => {
  const missing = SCAN.refs.map(describeMissing).filter((item) => item !== null);
  expect(missing).toEqual([]);
});

it("第 3 条：读 GLOSSARY.md 的测试（至少 3 个文件）照样读到仓库根的 GLOSSARY.md", () => {
  const glossaryRefs = SCAN.refs.filter((ref) => ref.call.includes("GLOSSARY.md"));
  expect(glossaryRefs.map((ref) => `${ref.file} → ${relative(REPO_ROOT, ref.target)}`)).toEqual(
    glossaryRefs.map((ref) => `${ref.file} → GLOSSARY.md`),
  );
  expect(new Set(glossaryRefs.map((ref) => ref.file)).size).toBeGreaterThanOrEqual(3);
  expect(readFileSync(join(REPO_ROOT, "GLOSSARY.md"), "utf8")).toMatch(/^_别说_：/mu);
});

it("第 3 条：读 i18n 词典的测试照样读到 packages/i18n 的 zh-CN、en 两份错误词典", () => {
  const dictionaryRefs = SCAN.refs.filter((ref) => /\bi18n\//u.test(ref.call));
  const targets = dictionaryRefs.map((ref) => relative(REPO_ROOT, ref.target));
  expect(targets.filter((target) => !/^packages\/i18n\/(?:zh-CN|en)\//u.test(target)), "读词典的写法指到了 packages/i18n 以外").toEqual([]);
  expect([...new Set(targets)]).toEqual(expect.arrayContaining(["packages/i18n/zh-CN/errors.ts", "packages/i18n/en/errors.ts"]));
});
