// 「每种触发跑哪些任务」的表，验收测试的唯一依据：每行一种触发，列出该跑（结果必须是 success）的任务；
// 没列的任务在这种触发下必须被跳过（结果必须是 skipped）。检查名 check 的汇总任务每种触发都跑，不列在这里。
// 模拟的 PR 守卫默认输出 is_bug 为 true，所以正式 PR 行里都有 bug-regression；不是 bug 单时它必须被跳过（传 isBug = false 或另核）。
// #1891（决定第 195 条）：test-e2e 只在合并队列跑；草稿照旧跑守卫、静态检查、单元、集成且 check 一律判红；正式 PR（含转成正式）跑守卫、静态检查、单元、集成（bug 单加 bug-regression），跳过 test-e2e。
import { SCENARIOS, type ScenarioName } from "./ci-workflow-scenario.e2e-helper.ts";
import type { NeedResult } from "./ci-workflow-jobs.e2e-helper.ts";

const JOBS_THAT_RUN: Readonly<Record<ScenarioName, readonly string[]>> = {
  "push-main": ["warm-cache"],
  "pr-normal": ["pr-guard", "static", "test-unit", "test-integration", "bug-regression"],
  "pr-check-adjustment": ["pr-guard", "static", "test-unit", "test-integration", "bug-regression"],
  "pr-draft": ["pr-guard", "static", "test-unit", "test-integration"],
  "pr-ready": ["pr-guard", "static", "test-unit", "test-integration", "bug-regression"],
  "merge-group": ["static", "test-unit", "test-integration", "test-e2e"],
  "pr-other-base": ["pr-guard", "static", "test-unit", "test-integration", "bug-regression"],
  "pr-base-case": ["pr-guard", "static", "test-unit", "test-integration", "bug-regression"],
  "pr-head-moved": ["pr-guard", "static", "test-unit", "test-integration", "bug-regression"],
};

/** 草稿的 check 不看上游结果，一律判红：被跳过的必过检查 GitHub 当成通过，防止草稿留下绿结果或跳过，转正式后新一遍（例如 bug 单要补跑的 bug-regression）还没跑完就能进合并队列。 */
export const ALWAYS_RED_SCENARIO: ScenarioName = "pr-draft";

/** 表里出现过的全部任务名（不含 check）。 */
export const PLANNED_JOBS: readonly string[] = [...new Set(Object.values(JOBS_THAT_RUN).flat())].sort();

/** check 判绿时，这个任务在这种触发下必须是什么结果（isBug 为 false 时 bug-regression 必须 skipped）。 */
export function requiredResult(scenario: ScenarioName, jobId: string, isBug = true): NeedResult {
  if (!isBug && jobId === "bug-regression") return "skipped";
  return JOBS_THAT_RUN[scenario].includes(jobId) ? "success" : "skipped";
}

/** 跑静态检查与单元、集成测试的触发（正式 PR 与合并队列；其中合并队列还跑 test-e2e）。 */
export const FULL_SUITE_SCENARIOS: readonly ScenarioName[] = SCENARIOS.filter((s) => requiredResult(s, "static") === "success");

/** 改动全是真实文档时只跑读文档测试的任务，及各自的 vitest project；表里别的任务照常跑，跳过的照常跳过。 */
export const DOC_TESTS_ONLY_JOBS: Readonly<Partial<Record<string, string>>> = {
  "test-unit": "unit",
  "test-integration": "integration",
  "test-e2e": "e2e",
};
