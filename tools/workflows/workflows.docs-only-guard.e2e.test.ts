// #1654：判纯文档之前的两道把关，按行为核真仓库的 .github/workflows/ci.yml。
//   - PR 的目标分支不是默认分支时不给基准（脚本就判 full）：必过检查只看同一提交上最新的一组结果，
//     对别的分支另开一张小 PR 不能让它借到轻量的绿。分支名按大小写区分。
//   - 头提交取事件里的 pull_request.head.sha，不用 pr-guard 现查到的：重跑旧的一遍时两者会错开。
//     错开时也不给基准：pr-guard 的合并基准是按现在的目标和头算的，可能正好落在这次要判的代码之后。
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { SHA, loadCi, type ScenarioName } from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import { simulateWorkflow } from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { flagValue, hasToken, label } from "../testing/fixtures/ci-workflow-calls.e2e-helper.ts";
import { DOC_TESTS_ONLY_JOBS } from "../testing/fixtures/ci-workflow-plan.e2e-helper.ts";

const ci = loadCi();
const ShardMatrixSchema = z.object({ shard: z.array(z.number().int().positive()).min(1) });
const EXPECTED_DOC_JOB_COUNT = Object.keys(DOC_TESTS_ONLY_JOBS).reduce(
  (sum, jobId) => sum + ShardMatrixSchema.parse(ci.jobs[jobId]?.strategy?.matrix).shard.length,
  0,
);

/** 各测试任务（含每个分片）的判范围步骤给脚本的 [--base, --head]。 */
function compared(scenario: ScenarioName): Readonly<Record<string, unknown>> {
  const runs = simulateWorkflow(ci, scenario).filter((run) => run.active && DOC_TESTS_ONLY_JOBS[run.jobId] !== undefined);
  return Object.fromEntries(runs.map((run) => {
    const calls = run.steps.find((step) => step.id === "scope")?.calls.filter((call) => hasToken(call, "decide-test-scope.ts")) ?? [];
    return [label(run), calls.map((call) => [flagValue(call, "--base"), flagValue(call, "--head")])];
  }));
}

function expected(scenario: ScenarioName, base: string): Readonly<Record<string, unknown>> {
  return Object.fromEntries(Object.keys(compared(scenario)).map((job) => [job, [[base, SHA.prHead]]]));
}

describe("#1654 目标分支不是默认分支时跑全套", () => {
  it.each(["pr-other-base", "pr-base-case"] as const)("%s：三个测试任务都不给基准", (scenario) => {
    expect(Object.keys(compared(scenario))).toHaveLength(EXPECTED_DOC_JOB_COUNT);
    expect(compared(scenario)).toEqual(expected(scenario, ""));
  });
});

describe("#1654 判范围的头提交取事件里的", () => {
  it("pr-guard 现查到的头已经变了：比的仍是事件里的头，而且不给基准", () => {
    expect(Object.keys(compared("pr-head-moved"))).toHaveLength(EXPECTED_DOC_JOB_COUNT);
    expect(compared("pr-head-moved")).toEqual(expected("pr-head-moved", ""));
  });
});
