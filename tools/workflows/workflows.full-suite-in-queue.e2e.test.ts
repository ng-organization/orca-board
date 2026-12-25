// #1891 验收预写 v2（决定第 195 条）：只把 test-e2e 挪到合并队列，test-unit 与 test-integration 留在草稿与正式 PR 上。
// 只读真仓库的 .github/workflows/*.yml，通过 ci-workflow-*.e2e-helper.ts 端到端模拟各事件下激活的任务与 check 汇总门禁。
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import {
  loadCi,
  needsOf,
  type CiJob,
  type CiWorkflow,
  type ContextOverrides,
  type ScenarioName,
} from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import { callsOf, hasToken, vitestListFiles, vitestRunsOf } from "../testing/fixtures/ci-workflow-calls.e2e-helper.ts";
import {
  checkJobIds,
  runGateBatch,
  simulateWorkflow,
  simulateWorkflowAndGate,
  type GateBatchCase,
  type GateOutcome,
  type JobRun,
  type NeedResult,
  type SimulationOptions,
} from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { PLANNED_JOBS, requiredResult } from "../testing/fixtures/ci-workflow-plan.e2e-helper.ts";
import { findJobsByCheckName, loadAllWorkflows, loadWorkflow } from "./merge-queue.acceptance.integration-helper.ts";
import { extractWorkflowTriggerEvents } from "./policy.ts";

const ALL_RESULTS: readonly NeedResult[] = ["success", "failure", "cancelled", "skipped"];
const FORMAL_PR_SCENARIOS: readonly ScenarioName[] = ["pr-normal", "pr-ready", "pr-check-adjustment"];
const TEST_SUITE_JOBS = [
  { jobId: "test-unit", project: "unit" },
  { jobId: "test-integration", project: "integration" },
  { jobId: "test-e2e", project: "e2e" },
] as const;
const PR_TEST_SUITE_JOBS = [
  { jobId: "test-unit", project: "unit" },
  { jobId: "test-integration", project: "integration" },
] as const;
const DOC_LIST_REPLIES = TEST_SUITE_JOBS.map(({ project }) => ({
  when: `tools/testing/runner-isolation/doc-reading-tests.ts --project ${project}`,
  stdout: `tools/sample/reads-docs.${project === "unit" ? "" : `${project}.`}test.ts\n`,
  exitCode: 0,
}));

const DRAFT_JOBS = ["pr-guard", "static", "test-integration", "test-unit"] as const;
const FORMAL_NON_BUG_JOBS = ["pr-guard", "static", "test-integration", "test-unit"] as const;
const FORMAL_BUG_JOBS = ["bug-regression", "pr-guard", "static", "test-integration", "test-unit"] as const;
const QUEUE_JOBS = ["static", "test-e2e", "test-integration", "test-unit"] as const;

const ci = loadCi();
const CHECK_ID = checkJobIds(ci)[0] ?? "check";
const UPSTREAM = needsOf(ci.jobs[CHECK_ID]);

type Results = Readonly<Record<string, NeedResult>>;

interface LabeledGateCase {
  readonly label: string;
  readonly expectRed: boolean;
  readonly spec: GateBatchCase;
}

interface TableCellSpec {
  readonly cell: string;
  readonly scenario: ScenarioName;
  readonly options: SimulationOptions;
  readonly expectedActiveJobs: readonly string[];
  readonly expectRed: boolean;
  readonly forbidBaseSync?: boolean;
}

const TABLE_CELLS: readonly TableCellSpec[] = [
  { cell: "草稿 PR（非 bug 单）", scenario: "pr-draft", options: { guardOutputs: { is_bug: "false" } }, expectedActiveJobs: DRAFT_JOBS, expectRed: true },
  { cell: "草稿 PR（bug 单）", scenario: "pr-draft", options: { guardOutputs: { is_bug: "true" } }, expectedActiveJobs: DRAFT_JOBS, expectRed: true },
  {
    cell: "草稿 PR（check-adjustment 单）",
    scenario: "pr-draft",
    options: { guardOutputs: { mode: "check-adjustment", is_bug: "false" } },
    expectedActiveJobs: DRAFT_JOBS,
    expectRed: true,
    forbidBaseSync: true,
  },
  {
    cell: "草稿 PR（纯文档）",
    scenario: "pr-draft",
    options: { guardOutputs: { is_bug: "false" }, scopeOutput: "docs", replies: DOC_LIST_REPLIES },
    expectedActiveJobs: DRAFT_JOBS,
    expectRed: true,
  },
  { cell: "正式 PR 推新提交（非 bug 单）", scenario: "pr-normal", options: { guardOutputs: { is_bug: "false" } }, expectedActiveJobs: FORMAL_NON_BUG_JOBS, expectRed: false },
  { cell: "正式 PR 推新提交（bug 单）", scenario: "pr-normal", options: { guardOutputs: { is_bug: "true" } }, expectedActiveJobs: FORMAL_BUG_JOBS, expectRed: false },
  { cell: "正式 PR 转成正式（非 bug 单）", scenario: "pr-ready", options: { guardOutputs: { is_bug: "false" } }, expectedActiveJobs: FORMAL_NON_BUG_JOBS, expectRed: false },
  { cell: "正式 PR 转成正式（bug 单）", scenario: "pr-ready", options: { guardOutputs: { is_bug: "true" } }, expectedActiveJobs: FORMAL_BUG_JOBS, expectRed: false },
  {
    cell: "正式 PR check-adjustment（非 bug 单）",
    scenario: "pr-check-adjustment",
    options: { guardOutputs: { is_bug: "false" } },
    expectedActiveJobs: FORMAL_NON_BUG_JOBS,
    expectRed: false,
    forbidBaseSync: true,
  },
  {
    cell: "正式 PR check-adjustment（bug 单）",
    scenario: "pr-check-adjustment",
    options: { guardOutputs: { is_bug: "true" } },
    expectedActiveJobs: FORMAL_BUG_JOBS,
    expectRed: false,
    forbidBaseSync: true,
  },
  {
    cell: "正式 PR 纯文档（非 bug 单）",
    scenario: "pr-normal",
    options: { guardOutputs: { is_bug: "false" }, scopeOutput: "docs", replies: DOC_LIST_REPLIES },
    expectedActiveJobs: FORMAL_NON_BUG_JOBS,
    expectRed: false,
  },
  {
    cell: "正式 PR 纯文档（bug 单）",
    scenario: "pr-normal",
    options: { guardOutputs: { is_bug: "true" }, scopeOutput: "docs", replies: DOC_LIST_REPLIES },
    expectedActiveJobs: FORMAL_BUG_JOBS,
    expectRed: false,
  },
  { cell: "合并队列（有代码）", scenario: "merge-group", options: {}, expectedActiveJobs: QUEUE_JOBS, expectRed: false },
  {
    cell: "合并队列（纯文档）",
    scenario: "merge-group",
    options: { scopeOutput: "docs", replies: DOC_LIST_REPLIES },
    expectedActiveJobs: QUEUE_JOBS,
    expectRed: false,
  },
  { cell: "合进主干", scenario: "push-main", options: {}, expectedActiveJobs: ["warm-cache"], expectRed: false },
];

function plannedResults(scenario: ScenarioName, isBug = true): Results {
  return Object.fromEntries(UPSTREAM.map((id): [string, NeedResult] => [id, requiredResult(scenario, id, isBug)]));
}

function activeJobNames(runs: readonly JobRun[]): readonly string[] {
  return [...new Set(runs.filter((run) => run.active).map((run) => run.jobId))].sort();
}

function ranSyncBaseConfig(runs: readonly JobRun[]): boolean {
  return runs.some((run) => callsOf(run, false).some((c) => hasToken(c.call, "check-pr-guard.ts") && c.call.includes("sync-base-config")));
}

function gateVerdictProblem(label: string, outcome: GateOutcome, expectRed: boolean): readonly string[] {
  if (!outcome.ran) return [`${label}：check 未运行（被跳过会被 GitHub 当成通过）`];
  if (outcome.red !== expectRed) return [`${label}：预期${expectRed ? "判红" : "判绿"}，实际${outcome.red ? "判红" : "判绿"}`];
  return [];
}

function evaluateTableCell(workflow: CiWorkflow, spec: TableCellSpec): readonly string[] {
  const { runs, results, gate } = simulateWorkflowAndGate(workflow, spec.scenario, spec.options);
  const problems: string[] = [...gateVerdictProblem(spec.cell, gate, spec.expectRed)];
  const active = activeJobNames(runs);
  if (JSON.stringify(active) !== JSON.stringify(spec.expectedActiveJobs)) {
    problems.push(`${spec.cell}：激活任务实际为 ${JSON.stringify(active)}，应为 ${JSON.stringify(spec.expectedActiveJobs)}`);
  }
  const wantedResults = Object.fromEntries(
    PLANNED_JOBS.map((id): [string, NeedResult] => [id, spec.expectedActiveJobs.includes(id) ? "success" : "skipped"]),
  );
  if (!isDeepStrictEqual(results, wantedResults)) {
    problems.push(`${spec.cell}：传给 check 的上游结果实际为 ${JSON.stringify(results)}，应为 ${JSON.stringify(wantedResults)}`);
  }
  if (spec.forbidBaseSync === true && ranSyncBaseConfig(runs)) {
    problems.push(`${spec.cell}：check-adjustment 单不应跑 sync-base-config 覆盖新检查配置`);
  }
  return problems;
}

interface CoreQuad {
  readonly staticRes: NeedResult;
  readonly unit: NeedResult;
  readonly integration: NeedResult;
  readonly e2e: NeedResult;
}

/** static / test-unit / test-integration / test-e2e 四项全部 4^4 = 256 种结果组合。 */
function coreResultQuads(): readonly CoreQuad[] {
  return ALL_RESULTS.flatMap((staticRes) =>
    ALL_RESULTS.flatMap((unit) =>
      ALL_RESULTS.flatMap((integration) =>
        ALL_RESULTS.map((e2e) => ({ staticRes, unit, integration, e2e })),
      ),
    ),
  );
}

function runLabeledBatch(workflow: CiWorkflow, entries: readonly LabeledGateCase[]): readonly string[] {
  const outcomes = runGateBatch(workflow, entries.map((e) => e.spec));
  return entries.flatMap((entry, idx) => {
    const outcome = outcomes[idx];
    return outcome === undefined ? [`${entry.label}：缺少批量运行结果`] : gateVerdictProblem(entry.label, outcome, entry.expectRed);
  });
}

function formalCoreQuadCases(isBug: boolean): readonly LabeledGateCase[] {
  const guardOut = { is_bug: isBug ? "true" : "false" };
  const base = plannedResults("pr-normal", isBug);
  return coreResultQuads().map(({ staticRes, unit, integration, e2e }): LabeledGateCase => ({
    label: `pr-normal(bug=${String(isBug)})/core=(${staticRes},${unit},${integration},${e2e})`,
    expectRed: !(staticRes === "success" && unit === "success" && integration === "success" && e2e === "skipped"),
    spec: {
      scenario: "pr-normal",
      results: { ...base, static: staticRes, "test-unit": unit, "test-integration": integration, "test-e2e": e2e },
      guardOutputsOverride: guardOut,
    },
  }));
}

function formalOtherJobsCases(scenario: ScenarioName, isBug: boolean): readonly LabeledGateCase[] {
  const guardOut = { is_bug: isBug ? "true" : "false" };
  const base = plannedResults(scenario, isBug);
  const guardCases = (["failure", "cancelled", "skipped"] as const).map((guardRes): LabeledGateCase => ({
    label: `${scenario}(bug=${String(isBug)})/pr-guard=${guardRes}`,
    expectRed: true,
    spec: { scenario, results: { ...base, "pr-guard": guardRes }, guardOutputsOverride: guardOut },
  }));
  const e2eCases = ALL_RESULTS.map((e2eRes): LabeledGateCase => ({
    label: `${scenario}(bug=${String(isBug)})/test-e2e=${e2eRes}`,
    expectRed: e2eRes !== "skipped",
    spec: { scenario, results: { ...base, "test-e2e": e2eRes }, guardOutputsOverride: guardOut },
  }));
  const bugCases = ALL_RESULTS.map((bugRes): LabeledGateCase => ({
    label: `${scenario}(bug=${String(isBug)})/bug-regression=${bugRes}`,
    expectRed: isBug ? bugRes !== "success" : bugRes !== "skipped",
    spec: { scenario, results: { ...base, "bug-regression": bugRes }, guardOutputsOverride: guardOut },
  }));
  const warmCases = (["success", "failure", "cancelled"] as const).map((warmRes): LabeledGateCase => ({
    label: `${scenario}(bug=${String(isBug)})/warm-cache=${warmRes}`,
    expectRed: true,
    spec: { scenario, results: { ...base, "warm-cache": warmRes }, guardOutputsOverride: guardOut },
  }));
  return [...guardCases, ...e2eCases, ...bugCases, ...warmCases];
}

describe("#1891 按新表逐格核对各事件激活的任务与端到端 check 结论", () => {
  it("草稿（非 bug、bug、check-adjustment、纯文档）：照旧跑 pr-guard、static、test-unit、test-integration，跳过 test-e2e 与 bug-regression，端到端 check 一律判红", () => {
    const draftCells = TABLE_CELLS.filter((c) => c.scenario === "pr-draft");
    expect(draftCells.flatMap((c) => evaluateTableCell(ci, c))).toEqual([]);
  });

  it("正式 PR（推新提交、转成正式、bug 单与非 bug 单、check-adjustment 单、纯文档）：跑守卫、静态检查、单元、集成（bug 单加 bug-regression），跳过 test-e2e，端到端 check 判绿", () => {
    const formalCells = TABLE_CELLS.filter((c) => FORMAL_PR_SCENARIOS.includes(c.scenario));
    expect(formalCells.flatMap((c) => evaluateTableCell(ci, c))).toEqual([]);
  });

  it("合并队列（有代码、纯文档）与合进主干：合并队列跑齐 static、单元、集成、e2e 全部，合进主干只跑 warm-cache，端到端 check 判绿", () => {
    const queueAndPushCells = TABLE_CELLS.filter((c) => c.scenario === "merge-group" || c.scenario === "push-main");
    expect(queueAndPushCells.flatMap((c) => evaluateTableCell(ci, c))).toEqual([]);
  });
});

describe("#1891 check 门禁不变量：对全部上游结果组合与上下文缺失均严格成立", () => {
  it("合并队列：static / test-unit / test-integration / test-e2e 全部 256 种组合里任一没成功就红，非队列任务结果非 skipped 也红", () => {
    const base = plannedResults("merge-group");
    const quadEntries = coreResultQuads().map(({ staticRes, unit, integration, e2e }): LabeledGateCase => ({
      label: `merge-group/core=(${staticRes},${unit},${integration},${e2e})`,
      expectRed: !(staticRes === "success" && unit === "success" && integration === "success" && e2e === "success"),
      spec: {
        scenario: "merge-group",
        results: { ...base, static: staticRes, "test-unit": unit, "test-integration": integration, "test-e2e": e2e },
      },
    }));
    const nonQueueEntries = (["pr-guard", "bug-regression", "warm-cache"] as const).flatMap((jobId) =>
      (["success", "failure", "cancelled"] as const).map((r): LabeledGateCase => ({
        label: `merge-group/${jobId}=${r}`,
        expectRed: true,
        spec: { scenario: "merge-group", results: { ...base, [jobId]: r } },
      })),
    );
    expect(runLabeledBatch(ci, [...quadEntries, ...nonQueueEntries])).toEqual([]);
  });

  it("正式 PR（非 bug 单、推新提交、转成正式、check-adjustment）：静态、单元、集成任一没成功就红，e2e 或 bug-regression 不是 skipped 也红", () => {
    const entries = [
      ...formalCoreQuadCases(false),
      ...FORMAL_PR_SCENARIOS.flatMap((scenario) => formalOtherJobsCases(scenario, false)),
    ];
    expect(runLabeledBatch(ci, entries)).toEqual([]);
  });

  it("正式 PR（bug 单、推新提交、转成正式、check-adjustment）：静态、单元、集成任一没成功就红，e2e 不是 skipped 也红，bug-regression 没成功就红", () => {
    const entries = [
      ...formalCoreQuadCases(true),
      ...FORMAL_PR_SCENARIOS.flatMap((scenario) => formalOtherJobsCases(scenario, true)),
    ];
    expect(runLabeledBatch(ci, entries)).toEqual([]);
  });

  it("草稿 PR：static / test-unit / test-integration / test-e2e 全部 256 种组合、bug 与非 bug、整遍取消下 check 一律照跑并判红", () => {
    const base = plannedResults("pr-draft");
    const entries: readonly LabeledGateCase[] = [
      ...coreResultQuads().map(({ staticRes, unit, integration, e2e }): LabeledGateCase => ({
        label: `pr-draft/core=(${staticRes},${unit},${integration},${e2e})`,
        expectRed: true,
        spec: {
          scenario: "pr-draft",
          results: { ...base, static: staticRes, "test-unit": unit, "test-integration": integration, "test-e2e": e2e },
          guardOutputsOverride: { is_bug: "false" },
        },
      })),
      { label: "pr-draft/按正式bug单画像", expectRed: true, spec: { scenario: "pr-draft", results: plannedResults("pr-normal", true), guardOutputsOverride: { is_bug: "true" } } },
      { label: "pr-draft/按合并队列画像", expectRed: true, spec: { scenario: "pr-draft", results: plannedResults("merge-group") } },
      { label: "pr-draft/按合进主干画像", expectRed: true, spec: { scenario: "pr-draft", results: plannedResults("push-main") } },
      { label: "pr-draft/整遍取消", expectRed: true, spec: { scenario: "pr-draft", results: base, runCancelled: true } },
    ];
    expect(runLabeledBatch(ci, entries)).toEqual([]);
  });

  it("读不到事件名、读不到是不是草稿时一律照跑并判红，且 check 自己在任何触发与取消状态下都不许被跳过", () => {
    const allSkipped = Object.fromEntries(UPSTREAM.map((id): [string, NeedResult] => [id, "skipped"]));
    const profiles: readonly { readonly name: string; readonly results: Results; readonly guardOut?: Readonly<Record<string, string>> }[] = [
      { name: "正式非bug画像", results: plannedResults("pr-normal", false), guardOut: { is_bug: "false" } },
      { name: "正式bug画像", results: plannedResults("pr-normal", true), guardOut: { is_bug: "true" } },
      { name: "草稿画像", results: plannedResults("pr-draft", false), guardOut: { is_bug: "false" } },
      { name: "合并队列画像", results: plannedResults("merge-group") },
      { name: "合进主干画像", results: plannedResults("push-main") },
      { name: "全success画像", results: Object.fromEntries(UPSTREAM.map((id): [string, NeedResult] => [id, "success"])), guardOut: { is_bug: "true" } },
      { name: "全skipped画像", results: allSkipped },
      { name: "未知事件实际画像", results: { ...allSkipped, static: "success", "test-unit": "success", "test-integration": "success" } },
    ];
    const badEvents = ["", "MERGE_GROUP", "pull_request_target", "workflow_dispatch"] as const;
    const eventEntries = badEvents.flatMap((eventName) =>
      profiles.map((p): LabeledGateCase => {
        const overrides: ContextOverrides = { eventName };
        return {
          label: `eventName=${JSON.stringify(eventName)}/${p.name}`,
          expectRed: true,
          spec: {
            scenario: "merge-group",
            results: p.results,
            ...(p.guardOut === undefined ? {} : { guardOutputsOverride: p.guardOut }),
            overrides,
          },
        };
      }),
    );
    const badDrafts: readonly unknown[] = [undefined, null, "", "TRUE", "FALSE", 0, 1];
    const draftEntries = badDrafts.flatMap((draft) =>
      ([true, false] as const).map((isBug): LabeledGateCase => {
        const overrides: ContextOverrides = { hasDraftOverride: true, draft };
        return {
          label: `draft=${JSON.stringify(draft)}/bug=${String(isBug)}`,
          expectRed: true,
          spec: {
            scenario: "pr-normal",
            results: plannedResults("pr-normal", isBug),
            guardOutputsOverride: { is_bug: isBug ? "true" : "false" },
            overrides,
          },
        };
      }),
    );
    const cancelScenarios: readonly ScenarioName[] = ["pr-draft", ...FORMAL_PR_SCENARIOS, "merge-group", "push-main"];
    const cancelEntries = cancelScenarios.map((scenario): LabeledGateCase => ({
      label: `cancelled/${scenario}`,
      expectRed: true,
      spec: {
        scenario,
        results: Object.fromEntries(UPSTREAM.map((id): [string, NeedResult] => [id, "cancelled"])),
        runCancelled: true,
      },
    }));
    expect(runLabeledBatch(ci, [...eventEntries, ...draftEntries, ...cancelEntries])).toEqual([]);
  });
});

// ---- 埋错必红（全部 8 种）与必过检查名守卫 ----

const projectFileCounts = new Map<string, number>();

function expectedProjectFileCount(project: string): number {
  const cached = projectFileCounts.get(project);
  if (cached !== undefined) return cached;
  const listed = vitestListFiles(["--project", project]);
  if (listed.error !== null) throw new Error(listed.error);
  projectFileCounts.set(project, listed.files.length);
  return listed.files.length;
}

function coveredFilesOfRuns(runs: readonly JobRun[]): ReadonlySet<string> {
  const files = runs
    .flatMap((run) => callsOf(run, true))
    .flatMap(vitestRunsOf)
    .flatMap((args) => vitestListFiles(args).files);
  return new Set(files);
}

function checkSuiteCoverage(workflow: CiWorkflow, scenario: ScenarioName, suites: readonly { readonly jobId: string; readonly project: string }[]): readonly string[] {
  const runs = simulateWorkflow(workflow, scenario);
  return suites.flatMap(({ jobId, project }) => {
    const active = runs.filter((run) => run.jobId === jobId && run.active);
    if (active.length === 0) return [`${scenario} 下 ${jobId} 未运行`];
    const covered = coveredFilesOfRuns(active);
    const wantCount = expectedProjectFileCount(project);
    return covered.size === wantCount ? [] : [`${scenario} 下 ${jobId} 实际覆盖 ${String(covered.size)} / ${String(wantCount)} 个文件`];
  });
}

function checkFormalPrRunsUnitAndIntegration(workflow: CiWorkflow): readonly string[] {
  const coverage = checkSuiteCoverage(workflow, "pr-normal", PR_TEST_SUITE_JOBS);
  const skipChecks = PR_TEST_SUITE_JOBS.flatMap(({ jobId }) => {
    const { gate } = simulateWorkflowAndGate(workflow, "pr-normal", { skippedJobs: new Set([jobId]) });
    return gate.ran && gate.red ? [] : [`正式 PR 下 ${jobId} 被跳过时 check 未判红`];
  });
  return [...coverage, ...skipChecks];
}

function checkFormalPrSkipsE2e(workflow: CiWorkflow): readonly string[] {
  const problems = FORMAL_PR_SCENARIOS.flatMap((scenario) => {
    const e2eActive = simulateWorkflow(workflow, scenario).some((run) => run.jobId === "test-e2e" && run.active);
    return e2eActive ? [`${scenario} 下仍在跑 test-e2e`] : [];
  });
  const e2eSuccessCases: readonly GateBatchCase[] = FORMAL_PR_SCENARIOS.map((scenario) => ({
    scenario,
    results: { ...plannedResults(scenario, true), "test-e2e": "success" },
  }));
  const gateProblems = runGateBatch(workflow, e2eSuccessCases).flatMap((gate, idx) =>
    gate.ran && gate.red ? [] : [`${FORMAL_PR_SCENARIOS[idx] ?? "pr"} 下 test-e2e=success 时 check 未判红`],
  );
  return [...problems, ...gateProblems];
}

function checkMergeQueueRejectsSkippedSuite(workflow: CiWorkflow): readonly string[] {
  return TEST_SUITE_JOBS.flatMap(({ jobId }) => {
    const { gate } = simulateWorkflowAndGate(workflow, "merge-group", { skippedJobs: new Set([jobId]) });
    return gate.ran && gate.red ? [] : [`merge-group 下 ${jobId} 被跳过时 check 未判红`];
  });
}

function checkFormalPrRequiresStatic(workflow: CiWorkflow): readonly string[] {
  const runs = simulateWorkflow(workflow, "pr-normal", { guardOutputs: { is_bug: "false" } });
  const staticActive = runs.some((run) => run.jobId === "static" && run.active);
  const { gate } = simulateWorkflowAndGate(workflow, "pr-normal", {
    guardOutputs: { is_bug: "false" },
    skippedJobs: new Set(["static"]),
  });
  const problems: string[] = [];
  if (!staticActive) problems.push("正式 PR 未运行 static");
  if (!gate.ran || !gate.red) problems.push("正式 PR static 被跳过时 check 未判红");
  return problems;
}

function checkBugPrRequiresBugRegression(workflow: CiWorkflow): readonly string[] {
  const runs = simulateWorkflow(workflow, "pr-normal", { guardOutputs: { is_bug: "true" } });
  const ranScript = runs
    .filter((run) => run.jobId === "bug-regression" && run.active)
    .some((run) => callsOf(run, true).some((c) => hasToken(c.call, "check-bug-regression.ts")));
  const { gate } = simulateWorkflowAndGate(workflow, "pr-normal", {
    guardOutputs: { is_bug: "true" },
    skippedJobs: new Set(["bug-regression"]),
  });
  const problems: string[] = [];
  if (!ranScript) problems.push("bug 单 PR 未运行 check-bug-regression.ts");
  if (!gate.ran || !gate.red) problems.push("bug 单 PR bug-regression 被跳过时 check 未判红");
  return problems;
}

function checkDraftNeverGreen(workflow: CiWorkflow): readonly string[] {
  const { gate } = simulateWorkflowAndGate(workflow, "pr-draft", { guardOutputs: { is_bug: "false" } });
  const batch = runGateBatch(workflow, [
    { scenario: "pr-draft", results: plannedResults("pr-draft", false), guardOutputsOverride: { is_bug: "false" } },
    { scenario: "pr-draft", results: plannedResults("pr-normal", true), guardOutputsOverride: { is_bug: "true" } },
  ]);
  return [gate, ...batch].every((g) => g.ran && g.red) ? [] : ["草稿 PR 存在能让 check 变绿或跳过的情况"];
}

function checkGateNeverSkipped(workflow: CiWorkflow): readonly string[] {
  const scenarios: readonly ScenarioName[] = ["pr-draft", "pr-normal", "pr-ready", "merge-group", "push-main"];
  const cases: readonly GateBatchCase[] = scenarios.flatMap((scenario) => [
    { scenario, results: plannedResults(scenario) },
    { scenario, results: Object.fromEntries(UPSTREAM.map((id): [string, NeedResult] => [id, "cancelled"])), runCancelled: true },
  ]);
  return runGateBatch(workflow, cases).every((g) => g.ran) ? [] : ["check 存在被跳过的情况"];
}

function withJob(workflow: CiWorkflow, jobId: string, patch: Partial<CiJob>): CiWorkflow {
  const current = workflow.jobs[jobId];
  if (current === undefined) throw new Error(`找不到任务 ${jobId}`);
  return { ...workflow, jobs: { ...workflow.jobs, [jobId]: { ...current, ...patch } } };
}

const ALWAYS_GREEN_CHECK_STEP = [{ name: "bad-green-gate", run: "node -e 'process.exit(0)'" }];

describe("#1891 埋错必红（全部 8 种）与防泄露、guard 必过检查守卫", () => {
  it("防泄露扫描（gitleaks）、guard 与 ci.yml 任务名、检查名均保持不变", () => {
    const secrets = loadWorkflow(".github/workflows/secrets.yml");
    const prPolicyGuard = loadWorkflow(".github/workflows/pr-policy-guard.yml");
    const mergeGroupGuards = loadAllWorkflows().filter(
      (wf) => extractWorkflowTriggerEvents(wf.root).includes("merge_group") && findJobsByCheckName(wf, "guard").length === 1,
    );
    expect(findJobsByCheckName(secrets, "gitleaks")).toHaveLength(1);
    expect(findJobsByCheckName(prPolicyGuard, "guard")).toHaveLength(1);
    expect(mergeGroupGuards).toHaveLength(1);
    expect(Object.keys(ci.jobs).sort()).toEqual([...PLANNED_JOBS, "check"].sort());
    expect(Object.entries(ci.jobs).filter(([id, job]) => (job.name ?? id) !== id)).toEqual([]);
  });

  // 一项一条：列测试文件要反复起 vitest，合成一条会贴着 e2e 的 20 秒上限，机器忙时误红。
  it.each<{ readonly name: string; readonly check: () => readonly string[] }>([
    { name: "合并队列跑齐三类测试", check: () => checkSuiteCoverage(ci, "merge-group", TEST_SUITE_JOBS) },
    { name: "正式 PR 跑齐单元、集成，少一类 check 就红", check: () => checkFormalPrRunsUnitAndIntegration(ci) },
    { name: "正式 PR 不跑 test-e2e，且 test-e2e=success 时判红", check: () => checkFormalPrSkipsE2e(ci) },
    { name: "合并队列里任一类测试被跳过就判红", check: () => checkMergeQueueRejectsSkippedSuite(ci) },
    { name: "正式 PR 必须跑静态检查", check: () => checkFormalPrRequiresStatic(ci) },
    { name: "bug 单必须跑 bug-regression", check: () => checkBugPrRequiresBugRegression(ci) },
    { name: "草稿的 check 绿不了", check: () => checkDraftNeverGreen(ci) },
    { name: "check 自己不会被跳过", check: () => checkGateNeverSkipped(ci) },
  ])("8 项守卫在真 ci.yml 上成立：$name", ({ check }) => {
    expect(check()).toEqual([]);
  });

  it.each(TEST_SUITE_JOBS)("埋错 1（合并队列少跑 $jobId）：任务在 merge_group 被跳过或少跑分片时必红", ({ jobId }) => {
    const skippedInQueue = withJob(ci, jobId, { if: "github.event_name == 'pull_request'" });
    const missingShard = withJob(ci, jobId, { strategy: { matrix: { shard: [1] } } });
    expect(checkSuiteCoverage(skippedInQueue, "merge-group", TEST_SUITE_JOBS).length).toBeGreaterThan(0);
    expect(checkSuiteCoverage(missingShard, "merge-group", TEST_SUITE_JOBS).length).toBeGreaterThan(0);
  });

  it.each(PR_TEST_SUITE_JOBS)("埋错 2（正式 PR 少跑 $jobId 却判绿）：正式 PR 跳过、少跑分片或 check 放行 skipped 时必红", ({ jobId }) => {
    const skippedOnPr = withJob(ci, jobId, { if: "github.event_name == 'merge_group'" });
    const missingShardOnPr = withJob(ci, jobId, { strategy: { matrix: { shard: [1] } } });
    const forgivingCheck = withJob(ci, CHECK_ID, { steps: ALWAYS_GREEN_CHECK_STEP });
    expect(checkFormalPrRunsUnitAndIntegration(skippedOnPr).length).toBeGreaterThan(0);
    expect(checkFormalPrRunsUnitAndIntegration(missingShardOnPr).length).toBeGreaterThan(0);
    expect(checkFormalPrRunsUnitAndIntegration(forgivingCheck)).toContain(`正式 PR 下 ${jobId} 被跳过时 check 未判红`);
  });

  it("埋错 3（正式 PR 照跑 e2e）：把已改为跳过 e2e 的工作流改回在 PR 激活 test-e2e 或 check 放行 test-e2e=success 时必红", () => {
    const compliantBase = withJob(
      withJob(ci, "test-e2e", { if: "always() && !cancelled() && github.event_name == 'merge_group'" }),
      CHECK_ID,
      {
        steps: [{
          name: "strict-e2e-skipped-on-pr",
          env: { NEEDS_JSON: "${{ toJSON(needs) }}", EVENT_NAME: "${{ github.event_name }}" },
          run: `node -e 'const n = JSON.parse(process.env.NEEDS_JSON); const want = process.env.EVENT_NAME === "merge_group" ? "success" : "skipped"; process.exit(n["test-e2e"]?.result === want ? 0 : 1)'`,
        }],
      },
    );
    expect(checkFormalPrSkipsE2e(compliantBase)).toEqual([]);
    const e2eRunsOnPr = withJob(compliantBase, "test-e2e", { if: "always() && !cancelled() && github.event_name != 'push'" });
    const checkAllowsE2eOnPr = withJob(compliantBase, CHECK_ID, { steps: ALWAYS_GREEN_CHECK_STEP });
    expect(checkFormalPrSkipsE2e(e2eRunsOnPr)).toContain("pr-normal 下仍在跑 test-e2e");
    expect(checkFormalPrSkipsE2e(checkAllowsE2eOnPr)).toContain("pr-normal 下 test-e2e=success 时 check 未判红");
  });

  it.each(TEST_SUITE_JOBS)("埋错 4（合并队列里 $jobId 被跳过却判绿）：check 放行 skipped 时必红", ({ jobId }) => {
    const forgivingCheck = withJob(ci, CHECK_ID, {
      steps: [{
        name: "forgive-skipped-test",
        env: { NEEDS_JSON: "${{ toJSON(needs) }}", TARGET: jobId },
        run: `node -e 'const n = JSON.parse(process.env.NEEDS_JSON); const r = n[process.env.TARGET]?.result; process.exit(r === "skipped" || r === "success" ? 0 : 1)'`,
      }],
    });
    expect(checkMergeQueueRejectsSkippedSuite(forgivingCheck)).toContain(`merge-group 下 ${jobId} 被跳过时 check 未判红`);
  });

  it("埋错 5（正式 PR 不跑静态检查却判绿）：static 不在 PR 跑或 check 放行 static=skipped 时必红", () => {
    const skipStaticOnPr = withJob(ci, "static", { if: "github.event_name == 'merge_group'" });
    const forgiveStaticSkipped = withJob(ci, CHECK_ID, { steps: ALWAYS_GREEN_CHECK_STEP });
    expect(checkFormalPrRequiresStatic(skipStaticOnPr)).toContain("正式 PR 未运行 static");
    expect(checkFormalPrRequiresStatic(forgiveStaticSkipped)).toContain("正式 PR static 被跳过时 check 未判红");
  });

  it("埋错 6（bug 单不跑 bug-regression 却判绿）：bug-regression 不在 bug PR 跑或 check 放行 bug-regression=skipped 时必红", () => {
    const skipBugRegression = withJob(ci, "bug-regression", { if: "false" });
    const forgiveBugSkipped = withJob(ci, CHECK_ID, { steps: ALWAYS_GREEN_CHECK_STEP });
    expect(checkBugPrRequiresBugRegression(skipBugRegression)).toContain("bug 单 PR 未运行 check-bug-regression.ts");
    expect(checkBugPrRequiresBugRegression(forgiveBugSkipped)).toContain("bug 单 PR bug-regression 被跳过时 check 未判红");
  });

  it("埋错 7（草稿的 check 能绿）：草稿下 check 不报错退出时必红", () => {
    const greenOnDraft = withJob(ci, CHECK_ID, { steps: ALWAYS_GREEN_CHECK_STEP });
    expect(checkDraftNeverGreen(greenOnDraft)).toEqual(["草稿 PR 存在能让 check 变绿或跳过的情况"]);
  });

  it("埋错 8（check 自己被跳过）：check 缺 always()、加了 !cancelled() 或跳过草稿时必红", () => {
    for (const badIf of [undefined, "!cancelled()", "always() && !cancelled()", "always() && !github.event.pull_request.draft"]) {
      const mut = withJob(ci, CHECK_ID, { if: badIf });
      expect(checkGateNeverSkipped(mut), String(badIf)).toEqual(["check 存在被跳过的情况"]);
    }
  });
});
