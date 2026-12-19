// #635 / #657 验收（集成测试，调用真实 ESLint）：
// 1. 仓库根 package.json 的 devDependencies 同时包含 "eslint-plugin-better-tailwindcss" 与 "tailwindcss"。
// 2. 仓库根 eslint.config.ts 具名导出无参 createRepoEslintConfig(): readonly Linter.Config[]，
//    默认导出与 createRepoEslintConfig() 均对整个看板 apps/board/src/**/*.{ts,tsx} 开启 no-unknown-classes，
//    且不对看板以外目录（如 apps/server/src/）误开该规则。
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import type { Linter } from "eslint";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createSyntaxOnlyRepoEslint,
  lintRepoSnippetSyntaxOnly,
  warmRepoEslint,
} from "../fixtures/eslint-runner.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const REPO_ESLINT_CONFIG_PATH = join(REPO_ROOT, "eslint.config.ts");
const ROOT_PACKAGE_JSON_PATH = join(REPO_ROOT, "package.json");
const UNKNOWN_CLASS_RULE_FRAGMENT = "no-unknown-classes";
const repoRequire = createRequire(import.meta.url);

const RootPackageSchema = z.object({
  devDependencies: z.record(z.string(), z.string()),
});

type CreateRepoEslintConfigFn = () => unknown;

function isFlatConfigObject(value: unknown): value is Linter.Config {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFlatConfigList(value: unknown): value is readonly Linter.Config[] {
  return Array.isArray(value) && value.every(isFlatConfigObject);
}

function isCreateRepoEslintConfigFn(value: unknown): value is CreateRepoEslintConfigFn {
  return typeof value === "function";
}

function loadCreateRepoEslintConfig(): CreateRepoEslintConfigFn | null {
  const loaded: unknown = repoRequire(REPO_ESLINT_CONFIG_PATH);
  if (typeof loaded !== "object" || loaded === null || !("createRepoEslintConfig" in loaded)) {
    return null;
  }
  return isCreateRepoEslintConfigFn(loaded.createRepoEslintConfig)
    ? loaded.createRepoEslintConfig
    : null;
}

function tsxSnippet(className: string): string {
  return `export function Sample(): unknown {\n  return <div className="${className}" />;\n}\n`;
}

describe("#635 / #657 依赖与 eslint.config.ts 导出契约", () => {
  it("#635 根 package.json 的 devDependencies 包含 eslint-plugin-better-tailwindcss 和 tailwindcss", async () => {
    const pkg = parseJson(await readFile(ROOT_PACKAGE_JSON_PATH, "utf8"), RootPackageSchema);
    const depNames = Object.keys(pkg.devDependencies);
    expect(depNames).toContain("eslint-plugin-better-tailwindcss");
    expect(depNames).toContain("tailwindcss");
  });

  it("#635 / #657 eslint.config.ts 具名导出无参 createRepoEslintConfig 且返回非空 Flat Config 数组", () => {
    const factory = loadCreateRepoEslintConfig();
    expect(typeof factory).toBe("function");
    const rawConfig = factory?.();
    expect(isFlatConfigList(rawConfig) && rawConfig.length > 0).toBe(true);
  });
});

describe("#635 / #657 全看板开启 no-unknown-classes 且不影响非看板目录", () => {
  const defaultEslint = createSyntaxOnlyRepoEslint();

  beforeAll(async () => {
    await warmRepoEslint(defaultEslint);
  });

  it("看板任意目录写未知类 bg-nope 时，ESLint 报 no-unknown-classes 错误", async () => {
    const ruleIds = await lintRepoSnippetSyntaxOnly(
      defaultEslint,
      tsxSnippet("bg-nope"),
      "apps/board/src/agents/Sample.tsx",
    );
    expect(ruleIds).not.toContain("fatal");
    expect(ruleIds.filter((id) => id.includes(UNKNOWN_CLASS_RULE_FRAGMENT)).length).toBeGreaterThan(0);
  });

  it("看板目录写合法类（flex p-2 gap-1.5 text-accent bg-bg-page）时，ESLint 不报 no-unknown-classes", async () => {
    const ruleIds = await lintRepoSnippetSyntaxOnly(
      defaultEslint,
      tsxSnippet("flex p-2 gap-1.5 text-accent bg-bg-page"),
      "apps/board/src/agents/Sample.tsx",
    );
    expect(ruleIds).not.toContain("fatal");
    expect(ruleIds.filter((id) => id.includes(UNKNOWN_CLASS_RULE_FRAGMENT))).toEqual([]);
  });

  it("非看板目录（apps/server/src/）不受 better-tailwindcss 规则影响", async () => {
    const ruleIds = await lintRepoSnippetSyntaxOnly(
      defaultEslint,
      'export const serverLabel = "bg-nope";\n',
      "apps/server/src/service/agents/sample.ts",
    );
    expect(ruleIds).not.toContain("fatal");
    expect(ruleIds.filter((id) => id.includes(UNKNOWN_CLASS_RULE_FRAGMENT))).toEqual([]);
  });
});
