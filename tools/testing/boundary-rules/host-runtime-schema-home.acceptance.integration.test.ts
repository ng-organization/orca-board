import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import ts from "typescript";
import { expect, it } from "vitest";
import { z } from "zod";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const HOST_RUNTIME_DIR = "packages/host-runtime/";

const SCHEMA_NAMES = [
  "RoleEffortSchema",
  "ModelAssignmentSchema",
  "ModelAssignmentConfig",
  "KnownCommandRuleSchema",
  "KnownCommandRule",
  "ServerSectionSchema",
  "HerdrSectionSchema",
  "LoggingSectionSchema",
  "AgentsSectionSchema",
  "refineSharedHerdrSection",
  "SharedMergedConfigSchema",
  "SharedMergedConfig",
  "SharedOverrideConfigSchema",
  "OwnerCredentialFileSchema",
  "OwnerCredentialFile",
] as const;

const PRE_EXISTING = new Set(["apps/server/src/adapters/sqlite-role-runtime.ts::RoleEffortSchema"]);

function sourceFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "apps", "packages", "tools"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out
    .split("\0")
    .filter((rel) => /\.(?:[cm]?ts|tsx)$/u.test(rel) && !/(?:^|\/)node_modules\//u.test(rel))
    .filter((rel) => existsSync(join(REPO_ROOT, rel)));
}

function declaredNames(node: ts.Node): string[] {
  if (ts.isVariableDeclaration(node)) return ts.isIdentifier(node.name) ? [node.name.text] : [];
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isEnumDeclaration(node)
  ) {
    return node.name === undefined ? [] : [node.name.text];
  }
  return [];
}

function schemaDefinitions(files: readonly string[]): Map<string, string[]> {
  const wanted = new Set<string>(SCHEMA_NAMES);
  const found = new Map<string, string[]>(SCHEMA_NAMES.map((name) => [name, []]));
  for (const rel of files) {
    const text = readFileSync(join(REPO_ROOT, rel), "utf8");
    if (!SCHEMA_NAMES.some((name) => text.includes(name))) continue;
    const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const source = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, false, kind);
    const visit = (node: ts.Node): void => {
      for (const name of declaredNames(node)) {
        if (wanted.has(name)) found.get(name)?.push(`${rel}::${name}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

it('#257 3 host-runtime 仍只露一个入口（package.json 的 exports 只有 "."）', () => {
  const pkgFile = join(REPO_ROOT, HOST_RUNTIME_DIR, "package.json");
  expect(existsSync(pkgFile)).toBe(true);
  const pkg = parseJson(readFileSync(pkgFile, "utf8"), z.looseObject({ name: z.string(), exports: z.record(z.string(), z.unknown()) }));
  expect(pkg.name).toBe("@orca-board/host-runtime");
  expect(Object.keys(pkg.exports)).toEqual(["."]);
});

it("#257 3 两份 schema 只在一处定义：host-runtime 下不留副本，apps/packages/tools 的源码里每个名字恰好定义一处", () => {
  const files = sourceFiles();
  expect(files.length, "git ls-files 没列出源码").toBeGreaterThan(100);
  const definitions = schemaDefinitions(files);
  const all = [...definitions.values()].flat();
  expect(all.filter((where) => where.startsWith(HOST_RUNTIME_DIR)), "原位置（packages/host-runtime）不该再定义").toEqual([]);
  const notExactlyOnce = Object.fromEntries(
    [...definitions.entries()]
      .map(([name, where]) => [name, where.filter((w) => !PRE_EXISTING.has(w))] as const)
      .filter(([, where]) => where.length !== 1),
  );
  expect(notExactlyOnce, "每个名字应恰好定义一处").toEqual({});
});
