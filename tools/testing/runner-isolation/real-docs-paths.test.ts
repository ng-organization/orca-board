// 验收预写：#1265 做什么第 1 条「什么算真实文档，只写在一处」。
// 接口：tools/testing/runner-isolation/real-docs-paths.ts 导出 isRealDocPath(repoRelativePath: string): boolean。
//   算：docs/ 下的 .md、仓库根目录的 .md。其余一律不算：openapi.json、docs/design/ 下的 .html、其他目录里的 .md、
//   带 .. 的路径、绝对路径、空串。没装依赖也能跑，由 doc-reading-tests.integration.test.ts 判。
import { expect, it } from "vitest";

const MODULE = "./real-docs-paths.ts";

async function loadIsRealDocPath(): Promise<(path: string) => unknown> {
  const mod: unknown = await import(new URL(MODULE, import.meta.url).href);
  const fn: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, "isRealDocPath") : undefined;
  if (typeof fn !== "function") throw new Error(`${MODULE} 没有导出 isRealDocPath`);
  return (path) => { const out: unknown = Reflect.apply(fn, undefined, [path]); return out; };
}

const REAL_DOCS = [
  "docs/decisions.md",
  "docs/adr/0031-merge-queue-speedup.md",
  "docs/guide/zh-CN/index.md",
  "docs/design/ui-v2/README.md",
  "docs/reference/third-party-notices.md",
  "README.zh-CN.md",
  "AGENTS.md",
];

const NOT_REAL_DOCS = [
  "docs/reference/openapi.json",
  "docs/design/quota-mockup.html",
  "packages/x/README.md",
  "tools/docs/decisions.md",
  "docs/../packages/a.md",
  "../README.md",
  "/docs/decisions.md",
  "/srv/repo/README.md",
  "docs",
  "docs/decisions.md.bak",
  "package.json",
  "",
];

it("#1265 第 1 条：docs/ 下和仓库根的 .md 算真实文档；openapi.json、样子图 .html、别处的 .md、带 .. 的、绝对路径、空串都不算", async () => {
  const isRealDocPath = await loadIsRealDocPath();
  const all = [...REAL_DOCS, ...NOT_REAL_DOCS];
  expect(all.map((path) => [path, isRealDocPath(path)])).toEqual(all.map((path) => [path, REAL_DOCS.includes(path)]));
});
