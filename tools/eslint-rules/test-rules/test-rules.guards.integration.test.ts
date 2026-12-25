import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, expect, it } from "vitest";
import { z } from "zod";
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

const VitestEffectiveConfigSchema = z.object({
  test: z.object({
    retry: z.number(),
    allowOnly: z.boolean(),
    projects: z.array(z.object({
      test: z.object({
        name: z.string(),
        testTimeout: z.number(),
      }),
    })),
  }),
});

const syntaxEslint = createSyntaxOnlyRepoEslint();

function guardRules(rules: readonly string[]): readonly string[] {
  return rules.filter((rule) => rule.startsWith("orca/") || rule.startsWith("vitest/"));
}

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

it("vitest.config.ts 生效配置包含三层 projects（3s / 5s / 20s）且锁死 retry: 0 与 allowOnly: false", async () => {
  const loaded: unknown = await import(pathToFileURL(join(REPO_ROOT, "vitest.config.ts")).href);
  const config = VitestEffectiveConfigSchema.parse(Reflect.get(loaded ?? {}, "default"));
  expect(config.test.retry).toBe(0);
  expect(config.test.allowOnly).toBe(false);
  const projectTimeouts = Object.fromEntries(
    config.test.projects.map((project) => [project.test.name, project.test.testTimeout]),
  );
  expect(projectTimeouts).toEqual({
    unit: 3_000,
    integration: 5_000,
    e2e: 20_000,
  });

  const badSubProjectRetry = [
    'import { defineConfig } from "vitest/config";',
    "export default defineConfig({",
    "  test: {",
    "    retry: 0,",
    '    projects: [{ extends: true, test: { name: "e2e", retry: 2, testTimeout: 20_000 } }],',
    "  },",
    "});",
    "",
  ].join("\n");
  const retryRules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    badSubProjectRetry,
    "vitest.config.ts",
  );
  expect(retryRules).toContain("orca/no-test-retry");
});

it("拦截 it、test、describe 上的 skipIf、runIf、todo、fails 及其串接写法", async () => {
  const badCases = [
    'it.skipIf(process.platform !== "darwin")("only mac", () => { expect(1).toBe(1); });',
    'test.runIf(process.platform === "darwin")("only mac", () => { expect(1).toBe(1); });',
    'describe.skipIf(process.platform !== "darwin")("suite", () => { it("a", () => { expect(1).toBe(1); }); });',
    'describe.runIf(process.platform === "darwin")("suite", () => { it("a", () => { expect(1).toBe(1); }); });',
    'it.todo("pending");',
    'test.todo("pending");',
    'describe.todo("pending suite");',
    'it.fails("known broken", () => { expect(1).toBe(2); });',
    'test.fails("known broken", () => { expect(1).toBe(2); });',
    'describe.fails("known broken suite", () => { it("a", () => { expect(1).toBe(2); }); });',
    'it.concurrent.skipIf(process.platform !== "darwin")("chained skipIf", () => { expect(1).toBe(1); });',
    'test.sequential.fails("chained fails", () => { expect(1).toBe(2); });',
    'describe.concurrent.runIf(process.platform === "darwin")("chained runIf", () => { it("a", () => { expect(1).toBe(1); }); });',
    'it.each([1]).todo("each todo %s");',
  ];

  for (const line of badCases) {
    const snippet = ['import { describe, expect, it, test } from "vitest";', line, ""].join("\n");
    const rules = await lintRepoSnippetSyntaxOnly(syntaxEslint, snippet, "tools/sample.test.ts");
    expect(guardRules(rules), line).not.toEqual([]);
  }
});

it("skipIf、runIf、todo、fails 写明非空理由放行，没写理由或理由为空时拦截", async () => {
  const justifiedSnippet = [
    'import { describe, expect, it } from "vitest";',
    "// test-guard-reason: sandbox-exec is only available on macOS",
    'describe.skipIf(process.platform !== "darwin")("mac only", () => { it("a", () => { expect(1).toBe(1); }); });',
    "// test-guard-reason: macOS case-insensitive filesystem check",
    'it.skipIf(process.platform !== "darwin")("case fold", () => { expect(1).toBe(1); });',
    "// test-guard-reason: pending backend support in follow-up ticket",
    'it.todo("future behavior");',
    "// test-guard-reason: documents known failure before fix lands",
    'it.fails("reproduces bug", () => { expect(1).toBe(2); });',
    "",
  ].join("\n");
  const justifiedRules = await lintRepoSnippetSyntaxOnly(
    syntaxEslint,
    justifiedSnippet,
    "tools/sample.test.ts",
  );
  expect(guardRules(justifiedRules)).toEqual([]);

  const emptyReasonCases = [
    ["// test-guard-reason:", 'it.skipIf(process.platform !== "darwin")("empty", () => { expect(1).toBe(1); });'],
    ["// test-guard-reason:    ", 'describe.runIf(process.platform === "darwin")("spaces", () => { it("a", () => { expect(1).toBe(1); }); });'],
    ["", 'it.todo("no reason");'],
    ["", 'it.fails("no reason", () => { expect(1).toBe(2); });'],
  ] as const;

  for (const [comment, line] of emptyReasonCases) {
    const snippet = ['import { describe, expect, it } from "vitest";', comment, line, ""].join("\n");
    const rules = await lintRepoSnippetSyntaxOnly(syntaxEslint, snippet, "tools/sample.test.ts");
    expect(guardRules(rules), `${comment}\n${line}`).not.toEqual([]);
  }
});

it("拦截测试里的 page.waitForTimeout 与换了变量名的页面对象 waitForTimeout", async () => {
  const waitCases = [
    'await page.waitForTimeout(300);',
    'await win.page.waitForTimeout(2_500);',
    'await target.page.waitForTimeout(1_000);',
    'const tab = page; await tab.waitForTimeout(50);',
    'async function wait(view) { await view.waitForTimeout(50); } await wait(page);',
  ];

  for (const body of waitCases) {
    const snippet = [
      'import { expect, it } from "vitest";',
      'it("fixed page wait", async () => {',
      "  const page = { waitForTimeout: async (_ms: number) => {} };",
      "  const win = { page };",
      "  const target = { page };",
      `  ${body}`,
      "  expect(page).toBeDefined();",
      "});",
      "",
    ].join("\n");
    const rules = await lintRepoSnippetSyntaxOnly(syntaxEslint, snippet, "tools/sample.e2e.test.ts");
    expect(rules, body).toContain("orca/no-fixed-sleep-in-test");
  }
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
