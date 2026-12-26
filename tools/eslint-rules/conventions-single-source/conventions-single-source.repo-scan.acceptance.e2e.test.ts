import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { ESLint } from "eslint";
import { beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { REPO_ROOT } from "../../testing/fixtures/eslint-runner.ts";
import {
  OWNER_DIRS,
  PROBES,
  collectCaseOutcomes,
  createCheckOnlyEslint,
  lintAt,
} from "./conventions-single-source.acceptance-test-fixture.ts";

const REPO_DIRS = ["apps", "packages", "tools"] as const;

let checkRuleIds: ReadonlySet<string> = new Set();

beforeAll(async () => {
  ({ checkRuleIds } = await collectCaseOutcomes());
});

function isSourcePath(rel: string): boolean {
  return /\.tsx?$/u.test(rel) && !/(?:^|\/)(?:node_modules|dist|coverage)\//u.test(rel);
}

function listSourceFiles(dir: string): string[] {
  return readdirSync(join(REPO_ROOT, dir), { recursive: true, encoding: "utf8" })
    .map((rel) => `${dir}/${rel}`)
    .filter(isSourcePath);
}

function isTestOrFixture(rel: string): boolean {
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  return (
    /\.test\.tsx?$/u.test(base) ||
    /(?:^|[-.])(?:test-fixture|fixture|test-helpers?|test-utils|integration-helper|e2e-helper)\.tsx?$/u.test(base) ||
    rel === "tools/eslint-rules/rule-tester.ts" ||
    /(?:^|\/)(?:testing|acceptance)\//u.test(rel) ||
    /\/hub\/sim\//u.test(rel)
  );
}

function isCriterionSourceFile(rel: string): boolean {
  return isSourcePath(rel) && !rel.startsWith("tools/guard/") && !isTestOrFixture(rel);
}

function listCriterionSourceFiles(): string[] {
  return REPO_DIRS.flatMap(listSourceFiles).filter(isCriterionSourceFile);
}

function listAreaFiles(area: string): string[] {
  const absArea = join(REPO_ROOT, area);
  if (!statSync(absArea).isDirectory()) return [area];
  return readdirSync(absArea, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(REPO_ROOT, join(entry.parentPath, entry.name)))
    .filter((rel) => !/(?:^|\/)node_modules\//u.test(rel));
}

const ResolvedConfig = z.object({ rules: z.record(z.string(), z.unknown()).optional() });

function isRuleOn(setting: unknown): boolean {
  const severity: unknown = Array.isArray(setting) ? setting[0] : setting;
  return severity !== undefined && severity !== 0 && severity !== "off";
}

async function checkIsOnFor(eslint: ESLint, absPath: string): Promise<boolean> {
  const parsed = ResolvedConfig.safeParse(await eslint.calculateConfigForFile(absPath));
  const rules = parsed.success ? (parsed.data.rules ?? {}) : {};
  return [...checkRuleIds].some((ruleId) => isRuleOn(rules[ruleId]));
}

const SCAN_AREAS: readonly string[] = REPO_DIRS.flatMap((dir) =>
  dir === "tools"
    ? [dir]
    : readdirSync(join(REPO_ROOT, dir))
        .filter((name) => name !== "node_modules")
        .map((name) => `${dir}/${name}`),
);

function isInArea(rel: string, area: string): boolean {
  return rel === area || rel.startsWith(`${area}/`);
}

async function listFilesToScan(eslint: ESLint, area: string): Promise<string[]> {
  const picked: string[] = [];
  for (const rel of listAreaFiles(area)) {
    const absPath = join(REPO_ROOT, rel);
    if (await eslint.isPathIgnored(absPath)) continue;
    if (isCriterionSourceFile(rel) || (await checkIsOnFor(eslint, absPath))) picked.push(absPath);
  }
  return picked;
}

for (const area of SCAN_AREAS) {
  it(`第 2 条：在本仓库上跑这条检查零报错（${area}）`, async () => {
    expect([...checkRuleIds], "仓库 eslint 配置里找不到这条检查").not.toEqual([]);
    const eslint = createCheckOnlyEslint(checkRuleIds);
    const files = await listFilesToScan(eslint, area);
    const results = files.length === 0 ? [] : await eslint.lintFiles(files);
    const repoMessages = results.flatMap((r) =>
      r.messages.map((m) => `${relative(REPO_ROOT, r.filePath)}:${String(m.line)} ${m.ruleId ?? "fatal"} ${m.message}`),
    );
    expect(repoMessages, `仍有这些地方被拦：\n${repoMessages.join("\n")}`).toEqual([]);
  });
}

const COVERAGE_TITLE = "第 2 条：除了定它的那一处、tools/guard 登记、测试和夹具，仓库里每个源码文件都受这条检查管";

it(`${COVERAGE_TITLE}（要查的源码文件总数）`, () => {
  expect([...checkRuleIds], "仓库 eslint 配置里找不到这条检查").not.toEqual([]);
  expect(listCriterionSourceFiles().length).toBeGreaterThan(100);
});

for (const area of SCAN_AREAS) {
  it(`${COVERAGE_TITLE}（${area}）`, async () => {
    expect([...checkRuleIds], "仓库 eslint 配置里找不到这条检查").not.toEqual([]);
    const eslint = createCheckOnlyEslint(checkRuleIds);
    const files = listCriterionSourceFiles().filter((rel) => isInArea(rel, area));
    const unchecked: string[] = [];
    for (const rel of files) {
      for (const owner of ["host-runtime", "contract", "leak-scan"] as const) {
        if (rel.startsWith(OWNER_DIRS[owner])) continue;
        const messages = await lintAt(eslint, PROBES[owner], rel);
        if (messages.length === 0) unchecked.push(`${rel}（${owner} 的约定）`);
      }
    }
    expect(unchecked, `这些文件不受这条检查管：\n${unchecked.join("\n")}`).toEqual([]);
  });
}
