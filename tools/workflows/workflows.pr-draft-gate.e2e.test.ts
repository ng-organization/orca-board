// #1256 第 2 件 / #1891：草稿 PR 照旧跑守卫、静态检查、单元、集成，不跑浏览器测试（test-e2e）与 bug-regression；
// 转成正式时跑除 test-e2e 外的检查（守卫、静态检查、单元、集成，bug 单加 bug-regression），test-e2e 只在合并队列跑。
// 按「每种触发跑哪些任务」的表（tools/testing/fixtures/ci-workflow-plan.e2e-helper.ts）逐格核，只读真仓库的 .github/workflows/ci.yml。
// 约定：
//   - 草稿按事件里的 github.event.pull_request.draft 认；转正式靠 pull_request 的 ready_for_review 触发。
//   - 草稿的 check 照跑，而且一律判红：GitHub 把被跳过的必过检查当成通过，草稿留下绿的或跳过的 check，
//     转正式后新一遍还没建出来的那几分钟里就能凭它进队列。
//   - 草稿判红时印出的话要有四层意思：这是草稿、转成正式以后跑什么（不含 e2e）、e2e 在合并队列跑、不要重跑（不要求逐字照抄）。
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { loadCi, needsOf, type ScenarioName } from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import {
  checkJobIds,
  runGate,
  simulateWorkflow,
  type GateOutcome,
  type JobRun,
  type NeedResult,
  type SimulationOptions,
} from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { ALWAYS_RED_SCENARIO, PLANNED_JOBS, requiredResult } from "../testing/fixtures/ci-workflow-plan.e2e-helper.ts";

type Results = Readonly<Record<string, NeedResult>>;

const DRAFT = ALWAYS_RED_SCENARIO;
const FORMAL_SCENARIOS: readonly ScenarioName[] = ["pr-normal", "pr-ready"];
const ALL_RESULTS: readonly NeedResult[] = ["success", "failure", "cancelled", "skipped"];
const CODE_AND_DOCS: readonly SimulationOptions[] = [{}, { scopeOutput: "docs" }];
const PullRequestTriggerSchema = z.object({ pull_request: z.object({ types: z.array(z.string()) }) });

const READY_RUNS_WHAT_RE =
  /转(?:成|为)?正式[^]*?(?:快|静态|static|守卫|pr-guard|单元|unit|集成|integration|bug-regression|(?:不跑|不含|去掉|跳过|除)[^。；\n]*(?:e2e|浏览器))/iu;
const STALE_READY_FULL_RE = /转(?:成|为)?正式[^。；，,\n]*跑全套/u;
const READY_CLAIMS_E2E_RE = /转(?:成|为)?正式[^。；，,\n]*(?:e2e|浏览器)/iu;
const READY_NEGATES_E2E_RE = /(?:不跑|不含|没跑|跳过|去掉|除|(?:只|留)?在合并队列|进合并队列|合并队列(?:里|才))/iu;
const QUEUE_RUNS_E2E_RE =
  /(?:(?:e2e|浏览器|全套)[^。；\n]*(?:合并队列|merge_group)|(?:合并队列|merge_group)[^。；\n]*(?:e2e|浏览器|全套))/iu;

const ci = loadCi();
const UPSTREAM = needsOf(ci.jobs[checkJobIds(ci)[0] ?? ""]);

function planned(scenario: ScenarioName): Results {
  return Object.fromEntries(UPSTREAM.map((id) => [id, requiredResult(scenario, id)]));
}

function activeRuns(scenario: ScenarioName, options: SimulationOptions): readonly JobRun[] {
  return simulateWorkflow(ci, scenario, options).filter((run) => run.active);
}

/** 全部上游同一个结果、照表全部符合、照正式 PR 全部符合，以及从照表符合出发每次改一个任务的结果。 */
function draftCombinations(): readonly Results[] {
  const base = planned(DRAFT);
  const uniform = ALL_RESULTS.map((result) => Object.fromEntries(UPSTREAM.map((id) => [id, result])));
  const single = UPSTREAM.flatMap((id) => ALL_RESULTS.filter((r) => r !== base[id]).map((r) => ({ ...base, [id]: r })));
  return [base, planned("pr-normal"), ...uniform, ...single];
}

function readyClausesClaimE2e(output: string): boolean {
  return output
    .split(/[。；，,\n]/u)
    .some((clause) => READY_CLAIMS_E2E_RE.test(clause) && !READY_NEGATES_E2E_RE.test(clause));
}

function draftMessageProblems(output: string): readonly string[] {
  const withoutCannotEnter = output.replaceAll(/(?:不能进|进不了)合并队列/gu, "");
  const problems: string[] = [];
  if (!/草稿/u.test(output)) problems.push("缺少「这是草稿」的意思");
  if (!READY_RUNS_WHAT_RE.test(output) || STALE_READY_FULL_RE.test(output) || readyClausesClaimE2e(output)) {
    problems.push("缺少「转成正式以后跑什么（不含 e2e）」的意思，或仍写着转正式跑全套 / e2e");
  }
  if (!QUEUE_RUNS_E2E_RE.test(withoutCannotEnter)) problems.push("缺少「e2e 在合并队列跑」的意思");
  if (!/不要重跑/u.test(output)) problems.push("缺少「不要重跑」的意思");
  return problems;
}

const passes = (gate: GateOutcome): boolean => !gate.ran || !gate.red;

describe("#1256 第 2 件：草稿 PR 不跑浏览器测试", () => {
  it("表「PR 草稿」两行：跑的任务照表，test-e2e 和 bug-regression 跳过（是 bug 单也跳过）；照跑的任务跟正式 PR 一步不差，纯文档也一样", () => {
    const wantedJobs = PLANNED_JOBS.filter((id) => requiredResult(DRAFT, id) === "success");
    expect(wantedJobs).toEqual(["pr-guard", "static", "test-integration", "test-unit"]);
    for (const options of CODE_AND_DOCS) {
      const formal = activeRuns("pr-normal", options).filter((run) => wantedJobs.includes(run.jobId));
      expect(activeRuns(DRAFT, options)).toEqual(formal);
    }
  });

  it("转成正式（ready_for_review）跑的跟正式 PR 推新提交时完全一样：跳过 test-e2e，其余一步不少", () => {
    const readyRuns = simulateWorkflow(ci, "pr-ready");
    expect(readyRuns.filter((run) => run.active).map((run) => run.jobId)).not.toContain("test-e2e");
    expect(readyRuns).toEqual(simulateWorkflow(ci, "pr-normal"));
  });

  it("pull_request 的触发类型在原有四个之外多了 ready_for_review，一个不少", () => {
    const { types } = PullRequestTriggerSchema.parse(ci.root["on"]).pull_request;
    expect([...types].sort()).toEqual(["edited", "opened", "ready_for_review", "reopened", "synchronize"]);
  });
});

describe("#1256 第 2 件 / #1891：草稿 check 一律判红并说清转正式跑什么，正式 PR 跳过 e2e 其余全过才绿", () => {
  it("草稿的 check 在任何上游结果组合下都照跑并判红（包括全部成功、整遍被取消、is_bug 为 false），不留绿的或跳过的结果", () => {
    const combinations = draftCombinations();
    const leaked = combinations.filter((results) => passes(runGate(ci, DRAFT, results)));
    expect(leaked).toEqual([]);
    const nonBug = runGate(ci, DRAFT, planned(DRAFT), { is_bug: "false" });
    const cancelled = runGate(ci, DRAFT, planned(DRAFT), undefined, true);
    expect({ nonBug: passes(nonBug), cancelled: passes(cancelled) }).toEqual({ nonBug: false, cancelled: false });
  });

  it("草稿判红的报错说清：这是草稿、转成正式以后跑什么（不含 e2e）、e2e 在合并队列跑、不要重跑；正式 PR 判红时不提草稿", () => {
    for (const results of [planned(DRAFT), planned("pr-normal")]) {
      const { output } = runGate(ci, DRAFT, results);
      expect(draftMessageProblems(output), output).toEqual([]);
    }
    expect(runGate(ci, "pr-normal", { ...planned("pr-normal"), "test-unit": "failure" }).output).not.toContain("草稿");
  });

  it("正式 PR（推新提交、转成正式）该跑的全过且 test-e2e 跳过才绿；test-e2e 没跳过或单元、集成被跳过时 check 判红", () => {
    const verdicts = FORMAL_SCENARIOS.map((scenario) => ({
      scenario,
      fastAndUnitInt: passes(runGate(ci, scenario, planned(scenario))),
      withE2eRan: passes(runGate(ci, scenario, { ...planned(scenario), "test-e2e": "success" })),
      withoutUnit: passes(runGate(ci, scenario, { ...planned(scenario), "test-unit": "skipped" })),
      withoutIntegration: passes(runGate(ci, scenario, { ...planned(scenario), "test-integration": "skipped" })),
    }));
    expect(verdicts).toEqual(
      FORMAL_SCENARIOS.map((scenario) => ({
        scenario,
        fastAndUnitInt: true,
        withE2eRan: false,
        withoutUnit: false,
        withoutIntegration: false,
      })),
    );
  });
});
