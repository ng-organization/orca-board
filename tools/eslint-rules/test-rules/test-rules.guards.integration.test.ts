import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { beforeAll, expect, it } from "vitest";
import {
  REPO_ROOT,
  cruiseTempWorkspace,
  initBaseCruiseOptions,
} from "../../testing/fixtures/check-deps-fixture.ts";
import {
  createSyntaxOnlyRepoEslint,
  lintRepoSnippetSyntaxOnly,
  warmRepoEslint,
} from "../../testing/fixtures/eslint-runner.ts";

const syntaxEslint = createSyntaxOnlyRepoEslint();

beforeAll(async () => {
  await Promise.all([initBaseCruiseOptions(), warmRepoEslint(syntaxEslint)]);
});

it("复现 PR #53 慢测试写法：未关闭整仓 projectService 的 new ESLint 在单元测试与集成测试中均被静态拦下，改为受控配置后通过", async () => {
  const pr53BadSnippet = [
    'import { ESLint } from "eslint";',
    'import { expect, it } from "vitest";',
    'it("slow repo eslint", async () => {',
    '  const eslint = new ESLint({ cwd: "." });',
    '  expect(eslint).toBeDefined();',
    "});",
    "",
  ].join("\n");

  const unitRules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    pr53BadSnippet,
    "tools/sample.test.ts",
  );
  expect(unitRules).toContain("orca/no-heavy-ops-in-unit-test");
  expect(unitRules).toContain("orca/no-unbounded-test-compile");

  const integrationRules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    pr53BadSnippet,
    "tools/sample.integration.test.ts",
  );
  expect(integrationRules).not.toContain("orca/no-heavy-ops-in-unit-test");
  expect(integrationRules).toContain("orca/no-unbounded-test-compile");

  const fixedIntegrationSnippet = [
    'import { ESLint } from "eslint";',
    'import tseslint from "typescript-eslint";',
    'import { expect, it } from "vitest";',
    'it("bounded eslint", () => {',
    '  const eslint = new ESLint({ cwd: ".", overrideConfig: [tseslint.configs.disableTypeChecked] });',
    "  expect(eslint).toBeDefined();",
    "});",
    "",
  ].join("\n");

  const fixedRules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    fixedIntegrationSnippet,
    "tools/sample.integration.test.ts",
  );
  expect(fixedRules).not.toContain("orca/no-unbounded-test-compile");
});

it("复现 PR #50 超时写法：单元测试起子进程与全仓 ts.createProgram(parsed.fileNames) 均被静态拦下，改为最小样例后通过", async () => {
  const badUnitChildProcess = [
    'import { execFile } from "node:child_process";',
    'import { expect, it } from "vitest";',
    'it("spawns in unit test", () => { expect(typeof execFile).toBe("function"); });',
    "",
  ].join("\n");
  const unitRules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    badUnitChildProcess,
    "packages/contract/src/sample.test.ts",
  );
  expect(unitRules).toContain("orca/no-heavy-ops-in-unit-test");

  const badFullCompile = [
    'import ts from "typescript";',
    "export function compileAll(parsed: ts.ParsedCommandLine, probe: string): ts.Program {",
    "  return ts.createProgram([...parsed.fileNames, probe], parsed.options);",
    "}",
    "",
  ].join("\n");
  const badCompileRules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    badFullCompile,
    "tools/sample-fixture.ts",
  );
  expect(badCompileRules).toContain("orca/no-unbounded-test-compile");

  const goodMinimalCompile = [
    'import ts from "typescript";',
    "export function compileMinimal(parsed: ts.ParsedCommandLine, probe: string): ts.Program {",
    "  return ts.createProgram([probe], parsed.options);",
    "}",
    "",
  ].join("\n");
  const goodCompileRules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    goodMinimalCompile,
    "tools/sample-fixture.ts",
  );
  expect(goodCompileRules).not.toContain("orca/no-unbounded-test-compile");
});

it("禁止测试私自覆盖超时，且 dependency-cruiser 拦下单元测试通过重型辅助模块绕过限制", async () => {
  const badTimeoutCode = [
    'import { beforeAll, expect, it, vi } from "vitest";',
    "beforeAll(() => {}, 15_000);",
    "vi.setConfig({ testTimeout: 30_000 });",
    'it("override", () => { expect(1).toBe(1); }, 30_000);',
    "",
  ].join("\n");

  const timeoutRules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    badTimeoutCode,
    "tools/sample.e2e.test.ts",
  );
  expect(
    timeoutRules.filter((rule) => rule === "orca/no-test-timeout-override"),
  ).toHaveLength(3);

  const depOutcome = await cruiseTempWorkspace(
    {
      "tools/sample.integration-helper.ts": "export const runHeavy = (): number => 1;\n",
      "tools/bad-unit.test.ts":
        'import { runHeavy } from "./sample.integration-helper.ts";\nexport const x = runHeavy();\n',
      "tools/good.integration.test.ts":
        'import { runHeavy } from "./sample.integration-helper.ts";\nexport const y = runHeavy();\n',
    },
    ["tools"],
  );
  expect(depOutcome.exitCode).not.toBe(0);
  const violations = depOutcome.result.summary.violations;
  expect(
    violations.some(
      (v) =>
        v.rule.name === "unit-test-no-heavy-test-helpers" &&
        v.from === "tools/bad-unit.test.ts",
    ),
  ).toBe(true);
  expect(
    violations.some((v) => v.from === "tools/good.integration.test.ts"),
  ).toBe(false);
});

it("vitest.config.ts 配置三层 projects（3s / 5s / 20s）且锁死 retry: 0 与 allowOnly: false", async () => {
  const rawConfig = await readFile(join(REPO_ROOT, "vitest.config.ts"), "utf8");
  expect(rawConfig).toMatch(/\bretry:\s*0\b/u);
  expect(rawConfig).toMatch(/\ballowOnly:\s*false\b/u);
  expect(rawConfig).toMatch(/name:\s*"unit"[\s\S]*?testTimeout:\s*3_000\b/u);
  expect(rawConfig).toMatch(/name:\s*"integration"[\s\S]*?testTimeout:\s*5_000\b/u);
  expect(rawConfig).toMatch(/name:\s*"e2e"[\s\S]*?testTimeout:\s*20_000\b/u);

  const badSubProjectRetry = rawConfig.replace(
    'name: "e2e",',
    'name: "e2e",\n          retry: 2,',
  );
  const retryRules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    badSubProjectRetry,
    "vitest.config.ts",
  );
  expect(retryRules).toContain("orca/no-test-retry");
});

it("testing/ 目录同样受测试 lint 规则约束（禁固定毫秒等待与禁 mock 自有模块）", async () => {
  const badTestDirSnippet = [
    'import { vi } from "vitest";',
    'vi.mock("./own-module.ts");',
    "export async function waitBriefly(): Promise<void> {",
    "  await new Promise((resolve) => setTimeout(resolve, 100));",
    "}",
    "",
  ].join("\n");

  for (const filePath of [
    "packages/contract/src/testing/fake-timer.ts",
  ]) {
    const rules = await lintRepoSnippetSyntaxOnly(syntaxEslint, badTestDirSnippet, filePath);
    expect(rules, filePath).toContain("orca/no-fixed-sleep-in-test");
    expect(rules, filePath).toContain("orca/no-mock-own-modules");
  }
});
