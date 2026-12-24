// 验收预写：ci.yml 的 static 里有一项检查红了，后面的照样跑完，最后把红的几项一起列出来；准备步骤失败马上停。
// 只读真仓库的 ci.yml，按行为核：逐步走一遍 static，pnpm 换成替身，让指定的检查或准备步骤失败。
// 约定：
//   - 「结尾」指最后一个检查步骤之后各步骤印出的字，加上写进 GITHUB_STEP_SUMMARY 的字。
//   - 结尾里认一项检查用它的步骤名（如 Check directory layout）或脚本名（如 check:layout）；只列红的，绿的不出现。
//   - 结尾里认一个准备步骤用它的步骤名；没起名的 uses 步骤用 action 名（如 actions/setup-node）。
import { describe, expect, it } from "vitest";
import { isActive, loadCi, ALL_OK, type ScenarioName } from "../../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import { runJob, type JobResult, type JobStep } from "./ci-workflow-run-job.e2e-helper.ts";

const JOB = "static";
/** 改之前 static 里的检查，一项都不能少。 */
const EXISTING_CHECKS = [
  "typecheck", "lint", "check:decisions", "check:openapi", "check:layout", "check:deps", "check:dup", "check:unused",
  "check:stopgap", "check:external-scripts", "check:adr", "check:glossary", "check:i18n", "check:docs",
  "check:workflows", "check:style-tokens",
] as const;
const PLANTED = ["typecheck", "lint", "check:layout"] as const;
/** static 要跑的全部触发；草稿 PR、正式 PR、合并队列在内。 */
const RUNNING: readonly ScenarioName[] = ["pr-normal", "pr-check-adjustment", "pr-draft", "pr-ready", "merge-group"];
const CHECK_SCRIPT_RE = /^(?:typecheck|lint|check:[\w-]+)$/u;

const ci = loadCi();

interface Check {
  readonly script: string;
  readonly index: number;
  readonly labels: readonly string[];
}

const scriptsCalled = (step: JobStep): readonly string[] =>
  step.calls.flatMap(([cmd, verb, script]) => (cmd === "pnpm" && verb === "run" && CHECK_SCRIPT_RE.test(script ?? "") ? [script ?? ""] : []));

/** 全绿走一遍，调了检查脚本的步骤就是检查步骤；以后新加的检查自动算进来。 */
const CHECKS: readonly Check[] = runJob(ci, JOB, "pr-normal").steps.flatMap((step) =>
  scriptsCalled(step).map((script) => ({ script, index: step.index, labels: [script, ...step.labels] })),
);
const FIRST_CHECK = Math.min(...CHECKS.map((c) => c.index));
const LAST_CHECK = Math.max(...CHECKS.map((c) => c.index));

const run = (scenario: ScenarioName, red: readonly string[] = [], failStep?: number): JobResult =>
  runJob(ci, JOB, scenario, {
    replies: red.map((script) => ({ when: `run ${script}`, stdout: "", exitCode: 1 })),
    realNodeFrom: FIRST_CHECK,
    ...(failStep === undefined ? {} : { failStep }),
  });

/** 各检查步骤实际调的命令（含参数）。 */
const checkCalls = (result: JobResult): readonly string[] =>
  result.steps.flatMap((step) => (scriptsCalled(step).length > 0 ? step.calls.map((call) => call.join(" ")) : []));

const endingAfter = (result: JobResult, index: number): string =>
  [...result.steps.filter((step) => step.index > index).map((step) => step.output), result.summary].join("\n");

const escaped = (text: string): string => text.replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const mentions = (text: string, label: string): boolean => new RegExp(`(?<![\\w:-])${escaped(label)}(?![\\w:-])`, "u").test(text);

/** 结尾里点了名的检查。 */
const listedIn = (text: string): readonly string[] =>
  CHECKS.filter((check) => check.labels.some((label) => mentions(text, label))).map((check) => check.script);

const green = new Map<ScenarioName, readonly string[]>();
function greenCalls(scenario: ScenarioName): readonly string[] {
  const calls = green.get(scenario) ?? checkCalls(run(scenario));
  green.set(scenario, calls);
  return calls;
}

/** 让这几项红着走一遍：该看到什么、实际看到什么。 */
function redRun(scenario: ScenarioName, red: readonly string[]): { readonly actual: unknown; readonly wanted: unknown } {
  const result = run(scenario, red);
  return {
    actual: { scenario, calls: checkCalls(result), red: result.red, listed: listedIn(endingAfter(result, LAST_CHECK)) },
    wanted: { scenario, calls: greenCalls(scenario), red: true, listed: CHECKS.map((c) => c.script).filter((s) => red.includes(s)) },
  };
}

describe("验收标准 1：一遍把红的几项都报出来", () => {
  it.each(RUNNING)("验收标准 1、4：%s 下类型、lint、目录布局三处同时红，每项检查照全绿时的命令跑完，static 红，结尾正好列出这三项", (scenario) => {
    const { actual, wanted } = redRun(scenario, PLANTED);
    expect(actual).toEqual(wanted);
  });

  it.each(CHECKS.map((c) => c.script))("验收标准 1：只有 %s 红时，别的检查照样全跑，static 红，结尾只列这一项", (script) => {
    const { actual, wanted } = redRun("pr-normal", [script]);
    expect(actual).toEqual(wanted);
  });

  it("验收标准 1：每一项都红时，每项都跑到、结尾一项不漏", () => {
    const { actual, wanted } = redRun("merge-group", CHECKS.map((c) => c.script));
    expect(actual).toEqual(wanted);
  });
});

describe("验收标准 2：全绿照旧绿", () => {
  it.each(RUNNING)("验收标准 2、4：%s 下全绿时 static 绿，原有的检查一项不少、每项只跑一次", (scenario) => {
    const result = run(scenario);
    const scripts = result.steps.flatMap(scriptsCalled);
    expect({
      red: result.red,
      missing: EXISTING_CHECKS.filter((script) => !scripts.includes(script)),
      repeated: scripts.filter((script, i) => scripts.indexOf(script) !== i),
    }).toEqual({ red: false, missing: [], repeated: [] });
  });
});

/** 准备步骤 at 失败时的问题；没有问题是空表。 */
function stopProblems(scenario: ScenarioName, step: JobStep): readonly string[] {
  const result = run(scenario, [], step.index);
  const where = `${scenario}：「${step.labels[0] ?? String(step.index)}」失败时`;
  const ran = result.steps.flatMap(scriptsCalled);
  const ending = endingAfter(result, step.index);
  return [
    ...(ran.length === 0 ? [] : [`${where}还是跑了检查 ${ran.join("、")}`]),
    ...(result.red ? [] : [`${where} static 没红`]),
    ...(step.labels.some((label) => mentions(ending, label)) ? [] : [`${where}结尾没写明停在哪一步`]),
  ];
}

describe("验收标准 3：准备步骤失败马上停", () => {
  it.each(RUNNING)("验收标准 3：%s 下任何一个准备步骤失败，一项检查都不跑，static 红，结尾写明停在这一步", (scenario) => {
    const preparation = run(scenario).steps.filter((step) => step.index < FIRST_CHECK && step.ran);
    expect(preparation.length).toBeGreaterThan(0);
    expect(preparation.flatMap((step) => stopProblems(scenario, step))).toEqual([]);
  });
});

describe("验收标准 4 和「不做」：跑在哪、什么时候跑都不变", () => {
  it("验收标准 4：合进主干时 static 整个跳过；仍是一台 ubuntu-24.04，不分片", () => {
    const job = ci.jobs[JOB];
    const onPush = isActive(job?.if, { scenario: "push-main", needs: {}, matrix: {}, strategy: {}, steps: {}, env: {}, status: ALL_OK });
    expect({ onPush, runsOn: job?.["runs-on"], strategy: job?.strategy }).toEqual({ onPush: false, runsOn: "ubuntu-24.04", strategy: undefined });
  });
});
