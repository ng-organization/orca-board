// #635 验收预写（集成测试，调用真实 ESLint）：
// 测试假定的极简契约：
// 1. 仓库根 package.json 的 devDependencies 同时包含 "eslint-plugin-better-tailwindcss" 与 "tailwindcss"。
// 2. 仓库根 eslint.config.ts 除默认导出外，具名导出：
//    createRepoEslintConfig(options?: { readonly tailwindCheckedDirsFile?: string }): readonly Linter.Config[]
//    默认读取仓库的 apps/board/tailwind-checked-dirs.json；传入 tailwindCheckedDirsFile 时读取该临时清单文件，
//    无需修改仓库任何真实文件即可验证清单生效与否。
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import eslintReact from "@eslint-react/eslint-plugin";
import { parseJson } from "@orca-board/contract";
import { ESLint, type Linter } from "eslint";
import tseslint from "typescript-eslint";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createSyntaxOnlyRepoEslint,
  lintRepoSnippetSyntaxOnly,
  warmRepoEslint,
} from "../fixtures/eslint-runner.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const REPO_ESLINT_CONFIG_PATH = join(REPO_ROOT, "eslint.config.ts");
const ROOT_PACKAGE_JSON_PATH = join(REPO_ROOT, "package.json");
const WORK_PREFIX = join(tmpdir(), "orca-acceptance-635-eslint-");
const UNKNOWN_CLASS_RULE_FRAGMENT = "no-unknown-classes";
const repoRequire = createRequire(import.meta.url);

const RootPackageSchema = z.object({
  devDependencies: z.record(z.string(), z.string()),
});

type CreateRepoEslintConfigFn = (options?: {
  readonly tailwindCheckedDirsFile?: string;
}) => unknown;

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

function requireCreateRepoEslintConfig(): CreateRepoEslintConfigFn {
  const factory = loadCreateRepoEslintConfig();
  if (factory === null) {
    throw new Error("eslint.config.ts 未具名导出 createRepoEslintConfig 函数");
  }
  return factory;
}

function createSyntaxOnlyEslintFromConfig(baseConfig: readonly Linter.Config[]): ESLint {
  return new ESLint({
    cwd: REPO_ROOT,
    overrideConfigFile: true,
    baseConfig: [...baseConfig],
    overrideConfig: [
      tseslint.configs.disableTypeChecked,
      {
        files: ["apps/**/*.{ts,tsx}", "packages/**/*.{ts,tsx}"],
        rules: { "orca/no-hardcoded-jsx-text": "off" },
      },
      {
        files: ["apps/board/**/*.{ts,tsx}"],
        ...eslintReact.configs["disable-type-checked"],
      },
      {
        languageOptions: {
          parserOptions: {
            program: null,
            project: false,
            projectService: false,
          },
        },
      },
    ],
  });
}

async function lintUnknownClassMessages(
  eslint: ESLint,
  code: string,
  relativePath: string,
): Promise<{ readonly ruleIds: readonly string[]; readonly unknownClassErrors: readonly string[] }> {
  const results = await eslint.lintText(code, {
    filePath: resolve(REPO_ROOT, relativePath),
  });
  const messages = results.flatMap((res) => res.messages);
  const ruleIds = messages.map((msg) => msg.ruleId ?? "fatal");
  const unknownClassErrors = messages
    .filter((msg) => msg.ruleId !== null && msg.ruleId.includes(UNKNOWN_CLASS_RULE_FRAGMENT) && msg.severity === 2)
    .map((msg) => msg.ruleId ?? "fatal");
  return { ruleIds, unknownClassErrors };
}

function tsxSnippet(className: string): string {
  return `export function Sample(): unknown {\n  return <div className="${className}" />;\n}\n`;
}

async function createTempManifestEslint(
  checkedDirs: readonly string[],
): Promise<{ readonly tempDir: string; readonly eslint: ESLint }> {
  const createConfig = requireCreateRepoEslintConfig();
  const tempDir = await mkdtemp(WORK_PREFIX);
  const checkedDirsFile = join(tempDir, "tailwind-checked-dirs.json");
  await writeFile(checkedDirsFile, JSON.stringify(checkedDirs), "utf8");
  const rawConfig = createConfig({ tailwindCheckedDirsFile: checkedDirsFile });
  if (!isFlatConfigList(rawConfig) || rawConfig.length === 0) {
    await rm(tempDir, { recursive: true, force: true });
    throw new Error("createRepoEslintConfig 未返回非空 ESLint Flat Config 数组");
  }
  const eslint = createSyntaxOnlyEslintFromConfig(rawConfig);
  await lintUnknownClassMessages(eslint, tsxSnippet("flex"), "apps/board/src/fixture-checked/Warm.tsx");
  return { tempDir, eslint };
}

function getReadyEslint(instance: ESLint | undefined): ESLint {
  if (instance === undefined) {
    throw new Error("fixtureEslint 未初始化");
  }
  return instance;
}

describe("#635 依赖与 eslint.config.ts 导出契约", () => {
  it("#635 根 package.json 的 devDependencies 包含 eslint-plugin-better-tailwindcss 和 tailwindcss", async () => {
    const pkg = parseJson(await readFile(ROOT_PACKAGE_JSON_PATH, "utf8"), RootPackageSchema);
    const depNames = Object.keys(pkg.devDependencies);
    expect(depNames).toContain("eslint-plugin-better-tailwindcss");
    expect(depNames).toContain("tailwindcss");
  });

  it("#635 eslint.config.ts 具名导出 createRepoEslintConfig 函数", () => {
    const factory = loadCreateRepoEslintConfig();
    expect(typeof factory).toBe("function");
  });
});

describe("#635 按清单目录启用 no-unknown-classes", () => {
  let tempDir: string | undefined;
  let fixtureEslint: ESLint | undefined;

  beforeAll(async () => {
    const setup = await createTempManifestEslint(["fixture-checked"]);
    tempDir = setup.tempDir;
    fixtureEslint = setup.eslint;
  });

  afterAll(async () => {
    if (tempDir !== undefined) {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("#635 清单内目录写未知类 bg-nope 时，ESLint 报 no-unknown-classes 错误", async () => {
    const outcome = await lintUnknownClassMessages(
      getReadyEslint(fixtureEslint),
      tsxSnippet("bg-nope"),
      "apps/board/src/fixture-checked/Sample.tsx",
    );
    expect(outcome.ruleIds).not.toContain("fatal");
    expect(outcome.unknownClassErrors.length).toBeGreaterThan(0);
  });

  it("#635 清单外目录写未知类 bg-nope 时，ESLint 不报 no-unknown-classes", async () => {
    const outcome = await lintUnknownClassMessages(
      getReadyEslint(fixtureEslint),
      tsxSnippet("bg-nope"),
      "apps/board/src/fixture-unchecked/Sample.tsx",
    );
    expect(outcome.ruleIds).not.toContain("fatal");
    expect(outcome.ruleIds.filter((id) => id.includes(UNKNOWN_CLASS_RULE_FRAGMENT))).toEqual([]);
  });

  it("#635 清单内目录写合法类（flex p-2 gap-1.5 text-accent bg-bg-page）时，ESLint 不报 no-unknown-classes", async () => {
    const outcome = await lintUnknownClassMessages(
      getReadyEslint(fixtureEslint),
      tsxSnippet("flex p-2 gap-1.5 text-accent bg-bg-page"),
      "apps/board/src/fixture-checked/Sample.tsx",
    );
    expect(outcome.ruleIds).not.toContain("fatal");
    expect(outcome.ruleIds.filter((id) => id.includes(UNKNOWN_CLASS_RULE_FRAGMENT))).toEqual([]);
  });
});

describe("#635 默认真实空清单不误伤未迁移目录", () => {
  const defaultEslint = createSyntaxOnlyRepoEslint();

  beforeAll(async () => {
    await warmRepoEslint(defaultEslint);
  });

  it("#635 默认清单下 apps/board/src/agents/Sample.tsx 写 bg-nope 不报 no-unknown-classes", async () => {
    const ruleIds = await lintRepoSnippetSyntaxOnly(
      defaultEslint,
      tsxSnippet("bg-nope"),
      "apps/board/src/agents/Sample.tsx",
    );
    expect(ruleIds).not.toContain("fatal");
    expect(ruleIds.filter((id) => id.includes(UNKNOWN_CLASS_RULE_FRAGMENT))).toEqual([]);
  });
});
