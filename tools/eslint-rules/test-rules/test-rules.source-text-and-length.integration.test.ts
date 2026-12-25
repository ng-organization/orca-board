// 验收预写：用仓库真实 eslint.config.ts 查小片段：读源码规则管哪些文件、存量清单放行谁，以及去掉文件与函数行数上限（#1832）。
// 读源码的存量清单：docs/reference/legacy-tests/source-text-read-files.json（JSON 数组，约定见 tools/quality/legacy-tests/legacy-tests.layout-check.test.ts 开头）。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { beforeAll, expect, it } from "vitest";
import { z } from "zod";
import {
  REPO_ROOT,
  createSyntaxOnlyRepoEslint,
  lintRepoSnippetSyntaxOnly,
  warmRepoEslint,
} from "../../testing/fixtures/eslint-runner.ts";

const RULE = "orca/no-source-text-read-in-test";
const SOURCE_READ_LIST = "docs/reference/legacy-tests/source-text-read-files.json";
const READS_SOURCE = [
  'import { readFileSync } from "node:fs";',
  'import { join } from "node:path";',
  'export const text = readFileSync(join(import.meta.dirname, "queue.ts"), "utf8");',
  "",
].join("\n");

const TEST_PATHS = [
  "apps/server/src/service/work-groups/queue.test.ts",
  "apps/board/src/questions/QuestionCard.test.tsx",
  "packages/contract/src/quota/quota.test.ts",
  "tools/quality/lint/lint-batches.test.ts",
] as const;

const PROD_PATHS = [
  "apps/server/src/service/work-groups/queue.ts",
  "apps/board/src/questions/QuestionCard.tsx",
  "packages/contract/src/quota/quota.ts",
  "tools/quality/lint/lint-batches.ts",
] as const;

const FIXTURE_PATHS = [
  "apps/server/src/testing/queue-reader-test-fixture.ts",
  "apps/server/src/testing/queue-reader.e2e-helper.ts",
  "apps/board/src/testing/question-card-test-fixture.tsx",
  "packages/contract/src/testing/quota-test-fixture.ts",
  "tools/testing/fixtures/sample-test-fixture.ts",
] as const;

const eslint = createSyntaxOnlyRepoEslint();

beforeAll(async () => {
  await warmRepoEslint(eslint);
});

async function pathsReporting(rule: string, code: string, paths: readonly string[]): Promise<readonly string[]> {
  const rows = await Promise.all(paths.map(async (path) => ({ path, rules: await lintRepoSnippetSyntaxOnly(eslint, code, path) })));
  return rows.filter((row) => row.rules.includes(rule)).map((row) => row.path);
}

async function collectViolations(code: string, paths: readonly string[]): Promise<readonly string[]> {
  const rows = await Promise.all(
    paths.map(async (path) => ({ path, rules: await lintRepoSnippetSyntaxOnly(eslint, code, path) })),
  );
  return rows.filter((row) => row.rules.length > 0).map((row) => `${row.path}: ${row.rules.join(",")}`);
}

function buildFlatModule(nonBlankLines: number): string {
  const lines = Array.from(
    new Array<number>(nonBlankLines).keys(),
    (idx) => `export const item${String(idx)} = ${String(idx + 1)};`,
  );
  return `${lines.join("\n")}\n`;
}

function buildFlatTestModule(nonBlankLines: number): string {
  const stepCount = nonBlankLines - 5;
  const steps = Array.from(new Array<number>(stepCount).keys(), (idx) => `values.push(${String(idx + 1)});`);
  return [
    'import { expect, it } from "vitest";',
    "const values: number[] = [];",
    ...steps,
    'it("accumulates flat values", () => {',
    `  expect(values.length).toBe(${String(stepCount)});`,
    "});",
    "",
  ].join("\n");
}

function buildFlatFunctionModule(fnNonBlankLines: number, withVitestCase: boolean): string {
  const stepCount = fnNonBlankLines - 4;
  const steps = Array.from(new Array<number>(stepCount).keys(), (idx) => `  total += ${String(idx + 1)};`);
  const fnLines = [
    "export function accumulate(seed: number): number {",
    "  let total = seed;",
    ...steps,
    "  return total;",
    "}",
  ];
  if (!withVitestCase) return `${fnLines.join("\n")}\n`;
  return [
    'import { expect, it } from "vitest";',
    ...fnLines,
    'it("accumulates flat steps", () => {',
    "  expect(accumulate(1)).toBeGreaterThan(1);",
    "});",
    "",
  ].join("\n");
}

it("第 3、4 条：apps/、packages/ 下的测试和夹具读源码被拦；业务源码和 tools/ 下的检查器元测试不归它管", async () => {
  const guarded = [
    "apps/server/src/service/work-groups/queue.wiring.test.ts",
    "apps/server/src/testing/queue-reader-test-fixture.ts",
    "apps/server/src/testing/queue-reader.e2e-helper.ts",
    "apps/board/src/questions/QuestionCard.wiring.test.tsx",
    "packages/contract/src/quota/quota.wiring.integration.test.ts",
  ];
  const free = [
    "apps/server/src/service/work-groups/queue-reader.ts",
    "tools/quality/lint/lint-batches.meta.test.ts",
    "tools/testing/tools-tree/tools-tree.meta.test.ts",
  ];
  expect(await pathsReporting(RULE, READS_SOURCE, [...guarded, ...free])).toEqual(guarded);
});

it("第 3、4 条：读源码清单里的存量文件放过，清单只收 apps/、packages/ 下的文件", async () => {
  const listed = parseJson(await readFile(join(REPO_ROOT, SOURCE_READ_LIST), "utf8"), z.array(z.string()));
  expect(listed.filter((path) => !/^(?:apps|packages)\//u.test(path))).toEqual([]);
  expect(await pathsReporting(RULE, READS_SOURCE, listed.slice(0, 3))).toEqual([]);
});

it.each([120, 300, 301, 500, 501, 601, 850])(
  "去掉行数上限（永远成立，文件 %i 行）：不管文件多长，只要不复杂、不嵌套过深，业务源码、夹具与测试文件均零报错",
  async (fileLines) => {
    expect(await collectViolations(buildFlatModule(fileLines), [...PROD_PATHS, ...FIXTURE_PATHS])).toEqual([]);
    expect(await collectViolations(buildFlatTestModule(fileLines), TEST_PATHS)).toEqual([]);
  },
);

it.each([20, 60, 61, 120, 320])(
  "去掉行数上限（永远成立，函数 %i 行）：不管函数多长，只要不复杂、不嵌套过深，业务源码、夹具与测试文件均零报错",
  async (fnLines) => {
    expect(await collectViolations(buildFlatFunctionModule(fnLines, false), [...PROD_PATHS, ...FIXTURE_PATHS])).toEqual([]);
    expect(await collectViolations(buildFlatFunctionModule(fnLines, true), TEST_PATHS)).toEqual([]);
  },
);

it("去掉行数上限（具体例子）：601 行测试文件与夹具、301 行业务文件与夹具、61 行函数均放过", async () => {
  expect(await collectViolations(buildFlatTestModule(601), TEST_PATHS)).toEqual([]);
  expect(await collectViolations(buildFlatModule(601), FIXTURE_PATHS)).toEqual([]);
  expect(await collectViolations(buildFlatModule(301), PROD_PATHS)).toEqual([]);
  expect(await collectViolations(buildFlatModule(301), FIXTURE_PATHS)).toEqual([]);
  expect(await collectViolations(buildFlatFunctionModule(61, false), [...PROD_PATHS, ...FIXTURE_PATHS])).toEqual([]);
  expect(await collectViolations(buildFlatFunctionModule(61, true), TEST_PATHS)).toEqual([]);
});
