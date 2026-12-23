// #883 验收预写（单元测试，紧邻守卫）：lint-batches.acceptance.e2e.test.ts 里
// 「AC1 / AC3：干净仓库上不传参数……」偶发超过 20s 时限。
// 同一次运行里拆开计时：runLintScript(copy, "pass", []) 约 1.4s，filterLintedByEslintDot(copy.files) 约 0.1s，
// 紧跟着的 expected.filter((file) => !isCoveredByRuns(...)) 约 3.9s——isCoveredByRuns 对每个「文件 × 批次目标」
// 都调 node:path 的 matchesGlob（每次重新编译通配）；apps/server/src 直属文件两批共两百多个逐文件目标，
// 排在后面的 packages/、tools/ 文件每个都要先试完这些目标，全仓几十万次。
// AC-1：拿全仓真实分批计划逐个文件判覆盖，matchesGlob 调用次数随输入线性增长（不超过「文件数 + 目标数」），
//        不再是「文件数 × 目标数」；判定结果与生产代码的覆盖判定（findUncoveredLintFiles）逐个文件一致。
// AC-2：isCoveredByRuns 对 "."、目录、文件、通配、--ignore-pattern 的判定不变。
// AC-3：vitest 配置不放宽：三个项目的时限、retry 0、没有 hookTimeout。全仓只在这里断言一次（#1264），读的是加载进来的配置对象。
import { readdirSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { loadConfigFromFile } from "vite";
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
const LINTABLE_EXT_RE = /\.(?:[cm]?[jt]s|tsx)$/u;
const SKIPPED_WALK_DIRS: ReadonlySet<string> = new Set([".git", "node_modules", "dist", "coverage"]);

beforeEach(() => {
  globCalls.count = 0;
});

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

it("AC-3：vitest 配置里三个项目的时限仍是 3 / 5 / 20 秒，retry 只有一处且是 0，没有 hookTimeout", async () => {
  const loaded = await loadConfigFromFile({ command: "serve", mode: "test" }, join(REPO_ROOT, "vitest.config.ts"), REPO_ROOT, "silent", undefined, "native");
  expect(loaded?.config).toMatchObject({
    test: {
      projects: [
        { test: { name: "unit", testTimeout: 3_000 } },
        { test: { name: "integration", testTimeout: 5_000 } },
        { test: { name: "e2e", testTimeout: 20_000 } },
      ],
    },
  });
  const relaxing: unknown[] = [];
  JSON.stringify(loaded?.config, (key: string, value: unknown) => {
    if (key === "retry" || key === "hookTimeout") relaxing.push({ [key]: value });
    return value;
  });
  expect(relaxing, "整份配置里的 retry 和 hookTimeout").toEqual([{ retry: 0 }]);
});
