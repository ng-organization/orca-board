import { SCENARIOS, type ScenarioName } from "./ci-workflow-scenario.e2e-helper.ts";
import type { NeedResult } from "./ci-workflow-jobs.e2e-helper.ts";

const JOBS_THAT_RUN: Readonly<Record<ScenarioName, readonly string[]>> = {
  "push-main": ["warm-cache"],
  "pr-normal": ["pr-guard", "static", "test-unit", "test-integration", "test-e2e", "bug-regression"],
  "pr-check-adjustment": ["pr-guard", "static", "test-unit", "test-integration", "test-e2e", "bug-regression"],
  "pr-draft": ["pr-guard", "static", "test-unit", "test-integration"],
  "pr-ready": ["pr-guard", "static", "test-unit", "test-integration", "test-e2e", "bug-regression"],
  "merge-group": ["static", "test-unit", "test-integration", "test-e2e"],
  "pr-other-base": ["pr-guard", "static", "test-unit", "test-integration", "test-e2e", "bug-regression"],
  "pr-base-case": ["pr-guard", "static", "test-unit", "test-integration", "test-e2e", "bug-regression"],
  "pr-head-moved": ["pr-guard", "static", "test-unit", "test-integration", "test-e2e", "bug-regression"],
};

export const ALWAYS_RED_SCENARIO: ScenarioName = "pr-draft";

export const PLANNED_JOBS: readonly string[] = [...new Set(Object.values(JOBS_THAT_RUN).flat())].sort();

export function requiredResult(scenario: ScenarioName, jobId: string): NeedResult {
  return JOBS_THAT_RUN[scenario].includes(jobId) ? "success" : "skipped";
}

export const FULL_SUITE_SCENARIOS: readonly ScenarioName[] = SCENARIOS.filter((s) => requiredResult(s, "static") === "success");

export const DOC_TESTS_ONLY_JOBS: Readonly<Partial<Record<string, string>>> = {
  "test-unit": "unit",
  "test-integration": "integration",
  "test-e2e": "e2e",
};
