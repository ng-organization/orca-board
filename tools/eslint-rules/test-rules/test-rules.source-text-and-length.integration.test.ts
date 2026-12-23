// 验收预写：用仓库真实 eslint.config.ts 查小片段（目标第 1、3、4 条）：读源码规则管哪些文件、存量清单放行谁、测试文件 500 行上限。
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

const eslint = createSyntaxOnlyRepoEslint();

beforeAll(async () => {
  await warmRepoEslint(eslint);
});

async function pathsReporting(rule: string, code: string, paths: readonly string[]): Promise<readonly string[]> {
  const rows = await Promise.all(paths.map(async (path) => ({ path, rules: await lintRepoSnippetSyntaxOnly(eslint, code, path) })));
  return rows.filter((row) => row.rules.includes(rule)).map((row) => row.path);
}

function linesOfCode(count: number): string {
  return "globalThis.dispatchEvent(new Event(\"tick\"));\n".repeat(count);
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

it("第 1、4 条：测试文件 500 行放过、501 行拦下", async () => {
  const tests = [
    "apps/server/src/service/work-groups/queue.test.ts",
    "apps/board/src/questions/QuestionCard.test.tsx",
    "tools/quality/lint/lint-batches.test.ts",
  ];
  expect(await pathsReporting("max-lines", linesOfCode(500), tests)).toEqual([]);
  expect(await pathsReporting("max-lines", linesOfCode(501), tests)).toEqual(tests);
});

it("第 1、4 条：业务源码和夹具仍是 300 行，301 行拦下", async () => {
  const others = [
    "apps/server/src/service/work-groups/queue.ts",
    "apps/board/src/questions/QuestionCard.tsx",
    "apps/server/src/testing/queue-reader-test-fixture.ts",
    "apps/server/src/testing/queue-reader.e2e-helper.ts",
    "tools/quality/lint/lint-batches.ts",
  ];
  expect(await pathsReporting("max-lines", linesOfCode(300), others)).toEqual([]);
  expect(await pathsReporting("max-lines", linesOfCode(301), others)).toEqual(others);
});
