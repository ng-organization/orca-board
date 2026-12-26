import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";
import { checkI18n, createDefaultSource } from "./check-i18n.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function typecheckVirtualSnippet(snippet: string): readonly string[] {
  const typesPath = resolve(REPO_ROOT, "packages/i18n/src/types.ts");
  const virtualPath = resolve(REPO_ROOT, "packages/i18n/src/__virtual_type_check__.ts");
  const options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    rewriteRelativeImportExtensions: true,
    target: ts.ScriptTarget.ES2024,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    lib: ["lib.es2024.d.ts"],
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion) => {
    if (resolve(fileName) === virtualPath) {
      return ts.createSourceFile(fileName, snippet, languageVersion);
    }
    return originalGetSourceFile(fileName, languageVersion);
  };
  const program = ts.createProgram([typesPath, virtualPath], options, host);
  return ts
    .getPreEmitDiagnostics(program, program.getSourceFile(virtualPath))
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, " "));
}

it("真实仓库当前词典通过 checkI18n", async () => {
  const result = await checkI18n(createDefaultSource(REPO_ROOT), { checkDeadKeys: true });
  expect(result.ok).toBe(true);
  expect(result.featureFileCount).toBeGreaterThanOrEqual(2);
  expect(result.violations).toEqual([]);
});

it("类型检查（tsc）拦下英文漏键、多键、少占位符、多占位符以及普通 string 赋给 LocalizedText", () => {
  const validCase = [
    'import { defineTranslation, type LocalizedText } from "./types.ts";',
    'const zh = { "common.ok": "确定", "common.msg": "来自 {project} 共 {count} 条" } as const;',
    "export const en = defineTranslation<typeof zh>()({",
    '  "common.ok": "OK",',
    '  "common.msg": { one: "{count} item in {project}", other: "{count} items in {project}" },',
    "});",
    "export type Check = LocalizedText;",
  ].join("\n");
  expect(typecheckVirtualSnippet(validCase)).toEqual([]);

  const invalidCases: readonly string[] = [
    'import { defineTranslation } from "./types.ts"; const zh = { "a.x": "一", "a.y": "二" } as const; export const en = defineTranslation<typeof zh>()({ "a.x": "One" });',
    'import { defineTranslation } from "./types.ts"; const zh = { "a.x": "一" } as const; export const en = defineTranslation<typeof zh>()({ "a.x": "One", "a.extra": "Two" });',
    'import { defineTranslation } from "./types.ts"; const zh = { "a.x": "你好 {name}" } as const; export const en = defineTranslation<typeof zh>()({ "a.x": "Hello" });',
    'import { defineTranslation } from "./types.ts"; const zh = { "a.x": "你好" } as const; export const en = defineTranslation<typeof zh>()({ "a.x": "Hello {extra}" });',
    'import { defineTranslation } from "./types.ts"; const zh = { "a.x": "你好 {name}" } as const; export const en = defineTranslation<typeof zh>()({ "a.x": "Hello {user}" });',
    'import type { LocalizedText } from "./types.ts"; export const bad: LocalizedText = "Submit";',
  ];

  for (const snippet of invalidCases) {
    expect(typecheckVirtualSnippet(snippet).length).toBeGreaterThan(0);
  }

  const mismatchDiags = typecheckVirtualSnippet(
    'import { defineTranslation } from "./types.ts"; const zh = { "a.x": "你好 {name}" } as const; export const en = defineTranslation<typeof zh>()({ "a.x": "Hello {username}" });',
  );
  expect(mismatchDiags.join("\n")).toContain("__placeholderMismatch");
});
