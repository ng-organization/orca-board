// #1654 / #1891：判纯文档之前的两道把关，按行为核真仓库的 .github/workflows/ci.yml。
//   - PR 的目标分支不是默认分支时不给基准（脚本就判 full）：必过检查只看同一提交上最新的一组结果，
//     对别的分支另开一张小 PR 不能让它借到轻量的绿。分支名按大小写区分。
//   - 头提交取事件里的 pull_request.head.sha，不用 pr-guard 现查到的：重跑旧的一遍时两者会错开。
//     错开时也不给基准：pr-guard 的合并基准是按现在的目标和头算的，可能正好落在这次要判的代码之后。
// #1891 起正式 PR 只跑 test-unit 与 test-integration（各 2 片，共 4 片），test-e2e 只在合并队列跑。
import { describe, expect, it } from "vitest";
import { SHA, loadCi, type ScenarioName } from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import { simulateWorkflow } from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { flagValue, hasToken, label } from "../testing/fixtures/ci-workflow-calls.e2e-helper.ts";
import { DOC_TESTS_ONLY_JOBS } from "../testing/fixtures/ci-workflow-plan.e2e-helper.ts";

const ci = loadCi();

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
  it.each(["pr-other-base", "pr-base-case"] as const)("%s：在 PR 上跑的两个测试任务（共 4 片，test-e2e 跳过）都不给基准", (scenario) => {
    expect(Object.keys(compared(scenario))).toHaveLength(4);
    expect(Object.keys(compared(scenario)).filter((k) => k.includes("test-e2e"))).toEqual([]);
    expect(compared(scenario)).toEqual(expected(scenario, ""));
  });
});

describe("#1654 判范围的头提交取事件里的", () => {
  it("pr-guard 现查到的头已经变了：在 PR 上跑的两个测试任务（共 4 片，test-e2e 跳过）比的仍是事件里的头，而且不给基准", () => {
    expect(Object.keys(compared("pr-head-moved"))).toHaveLength(4);
    expect(Object.keys(compared("pr-head-moved")).filter((k) => k.includes("test-e2e"))).toEqual([]);
    expect(compared("pr-head-moved")).toEqual(expected("pr-head-moved", ""));
  });
});
