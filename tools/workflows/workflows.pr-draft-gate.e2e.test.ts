// #1256 第 2 件：草稿 PR 不跑浏览器那一类；转成正式时自动跑一遍全套；没跑过全套的提交进不了合并队列。
// 按「每种触发跑哪些任务」的表（tools/testing/fixtures/ci-workflow-plan.e2e-helper.ts）逐格核，只读真仓库的 .github/workflows/ci.yml。
// 约定：
//   - 草稿按事件里的 github.event.pull_request.draft 认；转正式靠 pull_request 的 ready_for_review 触发。
//   - 草稿的 check 照跑，而且一律判红：GitHub 把被跳过的必过检查当成通过，草稿留下绿的或跳过的 check，
//     转正式后新一遍还没建出来的那几分钟里就能凭它进队列。
//   - 草稿判红时印出的话里要有：「草稿」「转正式」（或「转成正式」「转为正式」）「自动」「全套」「不要重跑」。
//     重跑沿用旧事件，永远是草稿。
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
} from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { ALWAYS_RED_SCENARIO, PLANNED_JOBS, requiredResult } from "../testing/fixtures/ci-workflow-plan.e2e-helper.ts";

type SimulationOptions = Parameters<typeof simulateWorkflow>[2];
type Results = Readonly<Record<string, NeedResult>>;

const DRAFT = ALWAYS_RED_SCENARIO;
const FORMAL_SCENARIOS: readonly ScenarioName[] = ["pr-normal", "pr-ready"];
const ALL_RESULTS: readonly NeedResult[] = ["success", "failure", "cancelled", "skipped"];
const CODE_AND_DOCS: readonly SimulationOptions[] = [{}, { scopeOutput: "docs" }];
const DRAFT_HINTS = [/草稿/u, /转(?:成|为)?正式/u, /自动/u, /全套/u, /不要重跑/u] as const;
const PullRequestTriggerSchema = z.object({ pull_request: z.object({ types: z.array(z.string()) }) });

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

  it("转成正式（ready_for_review）跑的跟正式 PR 推新提交时完全一样：全套，一步不少", () => {
    expect(simulateWorkflow(ci, "pr-ready")).toEqual(simulateWorkflow(ci, "pr-normal"));
  });

  it("pull_request 的触发类型在原有三个之外多了 ready_for_review，一个不少（edited 改由 sync-pr-edit-ci.yml 按需处理）", () => {
    const { types } = PullRequestTriggerSchema.parse(ci.root["on"]).pull_request;
    expect([...types].sort()).toEqual(["opened", "ready_for_review", "reopened", "synchronize"]);
  });
});

describe("#1256 第 2 件：没跑过全套的提交进不了合并队列", () => {
  it("草稿的 check 在任何上游结果组合下都照跑并判红（包括全部成功、整遍被取消、is_bug 为 false），不留绿的或跳过的结果", () => {
    const combinations = draftCombinations();
    const leaked = combinations.filter((results) => passes(runGate(ci, DRAFT, results)));
    expect(leaked).toEqual([]);
    const nonBug = runGate(ci, DRAFT, planned(DRAFT), { is_bug: "false" });
    const cancelled = runGate(ci, DRAFT, planned(DRAFT), undefined, true);
    expect({ nonBug: passes(nonBug), cancelled: passes(cancelled) }).toEqual({ nonBug: false, cancelled: false });
  });

  it("草稿判红的报错看得懂：是草稿、转正式会自动跑全套、不要重跑这一遍；正式 PR 判红时不提草稿", () => {
    for (const results of [planned(DRAFT), planned("pr-normal")]) {
      const { output } = runGate(ci, DRAFT, results);
      expect(DRAFT_HINTS.filter((hint) => !hint.test(output)).map(String), output).toEqual([]);
    }
    expect(runGate(ci, "pr-normal", { ...planned("pr-normal"), "test-unit": "failure" }).output).not.toContain("草稿");
  });

  it("正式 PR（推新提交、转成正式）全部符合才绿；test-e2e 被跳过时 check 判红", () => {
    const verdicts = FORMAL_SCENARIOS.map((scenario) => ({
      scenario,
      full: passes(runGate(ci, scenario, planned(scenario))),
      withoutE2e: passes(runGate(ci, scenario, { ...planned(scenario), "test-e2e": "skipped" })),
    }));
    expect(verdicts).toEqual(FORMAL_SCENARIOS.map((scenario) => ({ scenario, full: true, withoutE2e: false })));
  });
});
