// #1107 补充守卫测试（与 #617 的验收测试分文件放，避免单文件超行数上限）：
// check 对 pr-guard 输出 is_bug 的显式校验，运行被取消时测试 job 不再起、check 照跑判红，以及任务名和超时上限不变。
// 只读真仓库的 .github/workflows/ci.yml。
import { describe, expect, it } from "vitest";
import {
  ALL_OK,
  SCENARIOS,
  isActive,
  loadCi,
  needsOf,
  type ScenarioName,
  type Scope,
} from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import { checkJobIds, runGate, type NeedResult } from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { PLANNED_JOBS, requiredResult } from "../testing/fixtures/ci-workflow-plan.e2e-helper.ts";

const PR_SCENARIOS: ReadonlySet<ScenarioName> = new Set(["pr-normal", "pr-check-adjustment"]);
const TEST_JOBS = ["test-unit", "test-integration", "test-e2e"] as const;

const ci = loadCi();
const CHECK_ID = checkJobIds(ci)[0] ?? "check";

/** 这几个任务的超时上限是照实测定的，改动触发条件时不许顺手放宽。 */
const TIMEOUT_MINUTES: Readonly<Record<string, number>> = {
  "pr-guard": 5, static: 10, "test-unit": 10, "test-integration": 10, "test-e2e": 12, "bug-regression": 12, check: 5,
};

const BAD_IS_BUG: readonly (string | undefined)[] = [undefined, "", "TRUE", "yes", "1"];

/** is_bug 异常时，bug-regression 无论 success 还是 skipped（真实绕过路径）check 都必须判红。 */
function badIsBugProblems(scenario: ScenarioName, required: Readonly<Record<string, NeedResult>>): string[] {
  const cases = BAD_IS_BUG.flatMap((isBug) => (["success", "skipped"] as const).map((bugResult) => ({ isBug, bugResult })));
  return cases.flatMap(({ isBug, bugResult }) => {
    const outputs = isBug === undefined ? {} : { is_bug: isBug };
    const gate = runGate(ci, scenario, { ...required, "bug-regression": bugResult }, outputs);
    return gate.ran && gate.red ? [] : [`${scenario}：is_bug 为 ${JSON.stringify(isBug)}、bug-regression 为 ${bugResult} 时 check 没判红（${gate.trace.join("；")}）`];
  });
}

describe("#1107 check 对 PR 守卫输出 is_bug 的显式校验", () => {
  it("PR 下 pr-guard 输出的 is_bug 不是 true / false（缺失、空、别的值）时，即使上游结果都「符合」也判红；is_bug 为 false 时 bug-regression 只能是 skipped（#1107）", () => {
    const upstream = needsOf(ci.jobs[CHECK_ID]);
    const problems: string[] = [];
    for (const scenario of PR_SCENARIOS) {
      const required = Object.fromEntries(upstream.map((n): [string, NeedResult] => [n, requiredResult(scenario, n)]));
      problems.push(...badIsBugProblems(scenario, required));
      const nonBug = runGate(ci, scenario, { ...required, "bug-regression": "skipped" }, { is_bug: "false" });
      if (!nonBug.ran || nonBug.red) problems.push(`${scenario}：is_bug 为 false 且 bug-regression 为 skipped 时 check 没判绿（${nonBug.trace.join("；")}）`);
      const mismatch = runGate(ci, scenario, required, { is_bug: "false" });
      if (!mismatch.ran || !mismatch.red) problems.push(`${scenario}：is_bug 为 false 但 bug-regression 为 success 时 check 没判红`);
    }
    expect(problems).toEqual([]);
  });
});

describe("#1410 check 对是不是草稿的显式校验", () => {
  it("PR 下读不到是不是草稿（draft 缺失、为空、别的值）时，即使上游结果都符合正式 PR 的要求也判红，不当成正式", () => {
    const required = Object.fromEntries(needsOf(ci.jobs[CHECK_ID]).map((n): [string, NeedResult] => [n, requiredResult("pr-normal", n)]));
    const redWhenDraftIs = (draft: string): boolean => {
      const jobs = Object.entries(ci.jobs).map(([jobId, job]) => {
        const steps = job.steps.map((step) => (step.env !== undefined && "IS_DRAFT" in step.env ? { ...step, env: { ...step.env, IS_DRAFT: draft } } : step));
        return [jobId, jobId === CHECK_ID ? { ...job, steps } : job] as const;
      });
      const gate = runGate({ ...ci, jobs: Object.fromEntries(jobs) }, "pr-normal", required);
      return gate.ran && gate.red;
    };
    const unreadable = ["${{ github.event.pull_request.no_such_field }}", "", "TRUE", "0"];
    expect(unreadable.filter((draft) => !redWhenDraftIs(draft))).toEqual([]);
    expect(redWhenDraftIs("false")).toBe(false);
  });
});

describe("#1654 check 读的草稿标记取值", () => {
  it("IS_DRAFT 取的正好是事件里的 draft：换成带缺省值的写法，读不到时就会被当成正式 PR", () => {
    const values = (ci.jobs[CHECK_ID]?.steps ?? []).flatMap((step) => (step.env !== undefined && "IS_DRAFT" in step.env ? [step.env["IS_DRAFT"]] : []));
    expect(values).toEqual(["${{ github.event.pull_request.draft }}"]);
  });
});

describe("#1107 运行被取消时不再起测试 job", () => {
  it("test-unit / test-integration / test-e2e 在四种触发下，运行被取消（cancelled()）时 job 级 if 判假；未取消且 PR 守卫结果符合时，照表该跑的判真、该跳过的判假", () => {
    const problems: string[] = [];
    const cancelledStatus = { success: false, failure: false, cancelled: true };
    for (const scenario of SCENARIOS) {
      const guard = requiredResult(scenario, "pr-guard");
      const needs = { "pr-guard": { result: guard, outputs: {} } };
      const scope: Scope = { scenario, needs, matrix: {}, strategy: {}, steps: {}, env: {}, status: ALL_OK };
      for (const jobId of TEST_JOBS) {
        const cond = ci.jobs[jobId]?.if;
        const wanted = requiredResult(scenario, jobId) === "success";
        if (isActive(cond, scope) !== wanted) problems.push(`${scenario}：${jobId} 未取消且 pr-guard=${guard} 时应${wanted ? "激活" : "跳过"}`);
        if (isActive(cond, { ...scope, status: cancelledStatus })) problems.push(`${scenario}：${jobId} 在运行被取消时仍会起（if 缺 !cancelled()）`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("整遍运行被取消、上游都是 cancelled 时，check 在四种触发下照跑并判红（被跳过的必过检查 GitHub 当成通过）", () => {
    const cancelled = Object.fromEntries(needsOf(ci.jobs[CHECK_ID]).map((n): [string, NeedResult] => [n, "cancelled"]));
    const outcomes = SCENARIOS.map((scenario) => {
      const { ran, red } = runGate(ci, scenario, cancelled, undefined, true);
      return { scenario, ran, red };
    });
    expect(outcomes).toEqual(SCENARIOS.map((scenario) => ({ scenario, ran: true, red: true })));
  });
});

describe("任务名、检查名和超时上限不变", () => {
  it("ci.yml 的任务正好是表里那些加 check，没有另起显示名（必过检查和偶发台账按名字认），原有任务的超时上限不变", () => {
    expect(Object.keys(ci.jobs).sort()).toEqual([...PLANNED_JOBS, "check"].sort());
    const renamed = Object.entries(ci.jobs).filter(([jobId, job]) => (job.name ?? jobId) !== jobId).map(([jobId]) => jobId);
    expect(renamed).toEqual([]);
    const limits = Object.keys(TIMEOUT_MINUTES).map((jobId) => [jobId, ci.jobs[jobId]?.["timeout-minutes"]] as const);
    expect(Object.fromEntries(limits)).toEqual(TIMEOUT_MINUTES);
  });
});
