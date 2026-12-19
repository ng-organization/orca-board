// #883 验收预写（单元测试，紧邻守卫）：lint-batches.acceptance.e2e.test.ts 里
// 「AC1 / AC3：干净仓库上不传参数……」偶发超过 20s 时限。
// 同一次运行里拆开计时：runLintScript(copy, "pass", []) 约 1.4s，filterLintedByEslintDot(copy.files) 约 0.1s，
// 紧跟着的 expected.filter((file) => !isCoveredByRuns(...)) 约 3.9s——isCoveredByRuns 对每个「文件 × 批次目标」
// 都调 node:path 的 matchesGlob（每次重新编译通配）；apps/server/src 直属文件两批共两百多个逐文件目标，
// 排在后面的 packages/、tools/ 文件每个都要先试完这些目标，全仓几十万次。
// AC-1：拿全仓真实分批计划逐个文件判覆盖，matchesGlob 调用次数随输入线性增长（不超过「文件数 + 目标数」），
//        不再是「文件数 × 目标数」；判定结果与生产代码的覆盖判定（findUncoveredLintFiles）逐个文件一致。
// AC-2：AC1 / AC3 这条用例的核心断言完整保留；isCoveredByRuns 对 "."、目录、文件、通配、--ignore-pattern 的判定不变。
// AC-3：不放宽：RUN_TIMEOUT_MS 不调大，e2e 时限 20s 与 retry 0 不变，验收文件里没有跳过、独跑、待办占位、重跑或超时参数。
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_LINT_BATCH_RULES, findUncoveredLintFiles, resolveLintBatches } from "../../quality/lint/lint-batches.ts";
import { isCoveredByRuns, type EslintRun } from "./lint-batches.acceptance.e2e-helper.ts";

const globCalls = vi.hoisted((): { count: number } => ({ count: 0 }));

vi.mock("node:path", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:path")>();
  return {
    ...actual,
    matchesGlob: (path: string, pattern: string): boolean => {
      globCalls.count += 1;
      return actual.matchesGlob(path, pattern);
    },
  };
});

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const ACCEPTANCE_FILE = "tools/testing/tools-tree/lint-batches.acceptance.e2e.test.ts";
const HELPER_FILE = "tools/testing/tools-tree/lint-batches.acceptance.e2e-helper.ts";
const FULL_REPO_TITLE = "AC1 / AC3：干净仓库上不传参数，覆盖校验通过、全部批次跑完退出 0，eslint . 会查的每个文件都落在某个批次里";
const LINTABLE_EXT_RE = /\.(?:[cm]?[jt]s|tsx)$/u;
const SKIPPED_WALK_DIRS: ReadonlySet<string> = new Set([".git", "node_modules", "dist", "coverage"]);
const ORIGINAL_RUN_TIMEOUT_MS = 17_000;
const ORIGINAL_E2E_TEST_TIMEOUT_MS = 20_000;
const ORIGINAL_ACCEPTANCE_CASE_COUNT = 10;

beforeEach(() => {
  globCalls.count = 0;
});

function readRepoFile(file: string): string {
  return readFileSync(join(REPO_ROOT, file), "utf8");
}

function listLintableCandidates(currentDir = REPO_ROOT, out: string[] = []): string[] {
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED_WALK_DIRS.has(entry.name)) listLintableCandidates(join(currentDir, entry.name), out);
    } else if (entry.isFile() && LINTABLE_EXT_RE.test(entry.name)) {
      out.push(relative(REPO_ROOT, join(currentDir, entry.name)).split("\\").join("/"));
    }
  }
  return out;
}

function run(targets: readonly string[], ignorePatterns: readonly string[] = []): EslintRun {
  return { pid: 1, args: ["--max-warnings=0", ...targets], targets, ignorePatterns };
}

function fullRepoCaseBody(source: string): string {
  const start = source.indexOf(`it("${FULL_REPO_TITLE}"`);
  if (start < 0) throw new Error(`验收文件里找不到用例「${FULL_REPO_TITLE}」`);
  const end = source.indexOf("\n});", start);
  if (end < 0) throw new Error("找不到这条用例的结尾 });");
  return source.slice(start, end + "\n});".length);
}

function parseNumberLiteral(raw: string | undefined): number {
  return Number((raw ?? "NaN").replaceAll("_", ""));
}

it("AC-1：用全仓真实分批计划逐个文件判覆盖时，isCoveredByRuns 调 matchesGlob 的次数不超过「文件数 + 目标数」，判定与生产代码一致", () => {
  const files = listLintableCandidates();
  const batches = resolveLintBatches(files, DEFAULT_LINT_BATCH_RULES);
  const runs = batches.map((batch) => run(batch.targets));
  const planUncovered = new Set(findUncoveredLintFiles(files, batches));
  const totalTargets = runs.reduce((sum, item) => sum + item.targets.length, 0);
  expect(files.length - planUncovered.size, "前提：全仓分批计划覆盖上千个文件").toBeGreaterThan(1000);

  const budget = files.length + totalTargets;
  const mismatched: string[] = [];
  let checked = 0;
  for (const file of files) {
    if (isCoveredByRuns(runs, file) === planUncovered.has(file)) mismatched.push(file);
    checked += 1;
    if (globCalls.count > budget) break;
  }
  const detail =
    `判完 ${String(checked)}/${String(files.length)} 个文件时 matchesGlob 已调用 ${String(globCalls.count)} 次，` +
    `超过线性上限 ${String(budget)}（文件 ${String(files.length)} + 目标 ${String(totalTargets)}）：isCoveredByRuns 仍按「文件 × 目标」逐对编译通配`;
  expect(globCalls.count, detail).toBeLessThanOrEqual(budget);
  expect(checked).toBe(files.length);
  expect(mismatched, "isCoveredByRuns 与生产代码 findUncoveredLintFiles 判定不一致的文件").toEqual([]);
});

it("AC-2：isCoveredByRuns 对 \".\"、空目标、目录、单个文件、通配的判定不变", () => {
  expect(isCoveredByRuns([run(["."])], "apps/board/src/a.ts")).toBe(true);
  expect(isCoveredByRuns([run([""])], "tools/x.mjs")).toBe(true);
  expect(isCoveredByRuns([run(["apps/board"])], "apps/board/src/a.ts")).toBe(true);
  expect(isCoveredByRuns([run(["apps/board"])], "apps/board")).toBe(true);
  expect(isCoveredByRuns([run(["apps/board"])], "apps/boardwalk/a.ts")).toBe(false);
  expect(isCoveredByRuns([run(["apps/server/src/a.ts"])], "apps/server/src/a.ts")).toBe(true);
  expect(isCoveredByRuns([run(["apps/server/src/a.ts"])], "apps/server/src/a.tsx")).toBe(false);
  expect(isCoveredByRuns([run(["apps/server/src/a.ts"])], "apps/server/src/b.ts")).toBe(false);
  expect(isCoveredByRuns([run(["tools/**/*.ts"])], "tools/x/y.ts")).toBe(true);
  expect(isCoveredByRuns([run(["tools/**/*.ts"])], "tools/x/y.mjs")).toBe(false);
  expect(isCoveredByRuns([run(["packages/*"])], "packages/contract/src/z.ts")).toBe(true);
  expect(isCoveredByRuns([run(["apps/*/src"])], "apps/board/src/x.ts")).toBe(true);
  expect(isCoveredByRuns([run(["apps/*/src"])], "apps/board/test/x.ts")).toBe(false);
  expect(isCoveredByRuns([run(["apps/board"]), run(["tools"])], "tools/x.ts")).toBe(true);
  expect(isCoveredByRuns([], "tools/x.ts")).toBe(false);
});

it("AC-2：isCoveredByRuns 仍按每批自己的 --ignore-pattern 排除文件", () => {
  expect(isCoveredByRuns([run(["tools"], ["tools/zz/**"])], "tools/zz/a.ts")).toBe(false);
  expect(isCoveredByRuns([run(["tools"], ["tools/zz"])], "tools/zz/a.ts")).toBe(false);
  expect(isCoveredByRuns([run(["tools"], ["tools/zz/**"])], "tools/ok/a.ts")).toBe(true);
  expect(isCoveredByRuns([run(["tools"], ["**/*.mjs"])], "tools/ok/a.mjs")).toBe(false);
  expect(isCoveredByRuns([run(["tools"], ["tools/zz"]), run(["tools/zz"])], "tools/zz/a.ts")).toBe(true);
});

it("AC-2：AC1 / AC3 这条用例仍跑整套 lint、要求退出 0、全仓清单超过 1000 个且每个都落在某个批次里", () => {
  const source = readRepoFile(ACCEPTANCE_FILE);
  const body = fullRepoCaseBody(source);
  expect(body).toContain('runLintScript(copy, "pass", [])');
  expect(body).toMatch(/expect\(\s*result\.exitCode\s*,\s*result\.output\s*\)\s*\.toBe\(\s*0\s*\)/u);
  expect(body).toMatch(/\.length\s*\)\s*\.toBeGreaterThan\(\s*1000\s*\)/u);
  expect(body).toMatch(/!\s*isCoveredByRuns\(\s*result\.eslintRuns\s*,/u);
  expect(body).toMatch(/\)\s*\.toEqual\(\s*\[\s*\]\s*\)/u);
  expect(source, "全仓清单仍须由 eslint . 同一套规则对副本里全部文件算出").toContain("filterLintedByEslintDot(copy.files)");
  expect(source).toContain("calculateConfigForFile(");
});

it("AC-3：夹具单次跑 lint 的强杀时限 RUN_TIMEOUT_MS 不调大", () => {
  const match = /const RUN_TIMEOUT_MS = ([\d_]+);/u.exec(readRepoFile(HELPER_FILE));
  expect(match, "夹具里找不到 const RUN_TIMEOUT_MS = <数字>;").not.toBeNull();
  expect(parseNumberLiteral(match?.[1])).toBeLessThanOrEqual(ORIGINAL_RUN_TIMEOUT_MS);
});

it("AC-3：vitest 配置里 e2e 时限仍是 20s、retry 仍是 0，没有新加 hookTimeout", () => {
  const config = readRepoFile("vitest.config.ts");
  const e2eBlock = /name:\s*"e2e"[\s\S]*?testTimeout:\s*([\d_]+)/u.exec(config);
  expect(e2eBlock, "vitest.config.ts 里找不到 e2e 项目的 testTimeout").not.toBeNull();
  expect(parseNumberLiteral(e2eBlock?.[1])).toBeLessThanOrEqual(ORIGINAL_E2E_TEST_TIMEOUT_MS);
  const retries = [...config.matchAll(/\bretry:\s*([\d_]+)/gu)].map((item) => parseNumberLiteral(item[1]));
  expect(retries.length).toBeGreaterThan(0);
  expect(retries.filter((value) => value !== 0)).toEqual([]);
  expect(config).not.toMatch(/\bhookTimeout\b/u);
});

it("AC-3：验收文件里没有跳过、独跑、重跑或超时参数，用例一条没少", () => {
  const source = readRepoFile(ACCEPTANCE_FILE);
  expect(source).not.toMatch(/\b(?:it|test|describe|suite)\s*\.\s*(?:skip|only|todo|fails|skipIf|runIf)\b/u);
  expect(source).not.toMatch(/\bretry\b/u);
  expect(source).not.toMatch(/\btimeout\b/iu);
  expect(source).not.toMatch(/\bsetConfig\b/u);
  expect(source, "it / 钩子末尾不许带超时数字").not.toMatch(/\}\s*,\s*[\d_]+\s*\)/u);
  expect(source.match(/\bit\(/gu)?.length ?? 0).toBeGreaterThanOrEqual(ORIGINAL_ACCEPTANCE_CASE_COUNT);
});
