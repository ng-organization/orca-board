// #617 验收测试用：在某种触发下把 ci.yml 里汇总 job（检查名 check）以外的每个 job、每个矩阵组合逐步走一遍，
// 记下哪些步骤会跑、跑时调了哪些 pnpm / node 命令；以及按给定的上游结果真跑汇总 job，看它判红还是判绿。
// 约定：只认直接写在 ci.yml job steps 里的 run 步骤（不展开本地 composite action、可复用工作流）；
//   steps.<id>.outputs 只模拟 tools/check-pr-guard.ts evaluate-local 写出的 mode / is_bug / base_sha /
//   merge_base_sha / head_sha，以及 tools/testing/runner-isolation/decide-test-scope.ts 写出的 scope（由测试指定，不指定就没有这个输出）；
//   汇总 job 里则用步骤真写进 $GITHUB_OUTPUT 的值。
// 状态函数照 GitHub 的规则：job 级 success() 要全部上游（含上游的上游）都是 success，有一个被跳过就为假；
//   failure() 是上游有失败；cancelled() 只指整遍运行被取消，单个上游任务的结果是 cancelled 不算。
import { z } from "zod";
import {
  ALL_OK,
  evaluateIn,
  interpolateIn,
  isActive,
  isOn,
  layerEnv,
  needsOf,
  prGuardOutputs,
  runBashSteps,
  unwrap,
  type BashRun,
  type BashStep,
  type CiJob,
  type CiStep,
  type CiWorkflow,
  type ScenarioName,
  type Scope,
  type StubReply,
} from "./ci-workflow-scenario.e2e-helper.ts";

const CHECK_NAME = "check";

export interface StepRecord {
  readonly index: number;
  readonly id: string | null;
  readonly name: string;
  readonly active: boolean;
  readonly continueOnError: boolean;
  /** 按当时上下文展开 ${{ }} 后的 run 文本；未激活或不是 run 步骤时为空。 */
  readonly runText: string;
  /** 真跑过才有：替身记下的调用；没跑（不含 pnpm / node / npx / vitest）时为空。 */
  readonly calls: readonly (readonly string[])[];
  readonly exitCode: number | null;
  readonly stderr: string;
}

export interface JobRun {
  readonly jobId: string;
  readonly comboIndex: number;
  readonly comboCount: number;
  readonly matrix: Readonly<Record<string, unknown>>;
  readonly hasMatrix: boolean;
  readonly maxParallel: unknown;
  readonly active: boolean;
  readonly continueOnError: boolean;
  readonly steps: readonly StepRecord[];
}

interface SimulatedJob {
  /** 自己和全部上游（含上游的上游）的结果，供下游求 success() / failure()。 */
  readonly chain: readonly NeedResult[];
  /** 上游结果：job 的 if 判假、一个组合都没跑时为 skipped，否则 success（模拟里上游都算成功跑完）。 */
  readonly result: NeedResult;
  readonly runs: readonly JobRun[];
  readonly outputs: Readonly<Record<string, unknown>>;
}

/** 一遍模拟里可以指定的外部结果。 */
interface SimulationOptions {
  /** 判范围那一步写进 $GITHUB_OUTPUT 的 scope；不给就是没写出来。 */
  readonly scopeOutput?: string;
  readonly replies?: readonly StubReply[];
}

const EXEC_RE = /\b(?:pnpm|node|npx|vitest)\b/u;
const GUARD_EVALUATE_RE = /tools\/check-pr-guard\.ts\b[\s\S]*\bevaluate-local\b/u;
const DECIDE_SCOPE_RE = /tools\/testing\/runner-isolation\/decide-test-scope\.ts\b/u;

const RecordSchema = z.record(z.string(), z.unknown());

/** strategy.matrix 展开出的一个组合，以及 GitHub 给它的 strategy 上下文。 */
interface MatrixCombo {
  readonly matrix: Readonly<Record<string, unknown>>;
  readonly strategy: Readonly<Record<string, unknown>>;
}

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function cartesian(keys: readonly string[], spec: Readonly<Record<string, unknown>>): Record<string, unknown>[] {
  let combos: Record<string, unknown>[] = [{}];
  for (const key of keys) {
    const values = z.array(z.unknown()).parse(spec[key]);
    combos = combos.flatMap((combo) => values.map((value) => ({ ...combo, [key]: value })));
  }
  return combos;
}

/** include 只往原始组合上加（不改原始键的值，可改前面 include 加的值）；一个都加不上才另成新组合。 */
function applyIncludes(base: Record<string, unknown>[], keys: readonly string[], includes: readonly unknown[]): void {
  const originals = [...base];
  for (const raw of includes) {
    const entry = RecordSchema.parse(raw);
    const fits = originals.filter((combo) => keys.every((k) => !(k in entry) || sameValue(combo[k], entry[k])));
    for (const combo of fits) Object.assign(combo, entry);
    if (fits.length === 0) base.push({ ...entry });
  }
}

/** 按 GitHub 规则展开 strategy.matrix（含 include / exclude）；没有矩阵时是一个空组合。 */
function expandMatrix(job: CiJob, scope: Scope): readonly MatrixCombo[] {
  const rawMatrix = job.strategy?.matrix;
  const value = typeof rawMatrix === "string" ? evaluateIn(unwrap(rawMatrix), scope) : rawMatrix;
  let combos: Record<string, unknown>[] = [{}];
  if (value !== undefined) {
    const spec = RecordSchema.parse(value);
    const keys = Object.keys(spec).filter((k) => k !== "include" && k !== "exclude");
    const excludes = z.array(RecordSchema).parse(spec["exclude"] ?? []);
    combos = (keys.length > 0 ? cartesian(keys, spec) : []).filter(
      (combo) => !excludes.some((ex) => Object.entries(ex).every(([k, v]) => sameValue(combo[k], v))),
    );
    applyIncludes(combos, keys, z.array(z.unknown()).parse(spec["include"] ?? []));
  }
  const maxParallel = job.strategy?.["max-parallel"] ?? combos.length;
  return combos.map((matrix, index) => ({
    matrix,
    strategy: { "job-index": index, "job-total": combos.length, "fail-fast": true, "max-parallel": maxParallel },
  }));
}

export function checkJobIds(ci: CiWorkflow): readonly string[] {
  return Object.entries(ci.jobs)
    .filter(([jobId, job]) => (job.name ?? jobId) === CHECK_NAME)
    .map(([jobId]) => jobId);
}

function stepLabel(step: CiStep, index: number): string {
  return step.name ?? step.uses ?? `第 ${String(index + 1)} 步`;
}

function simulatedOutputs(runText: string, scenario: ScenarioName, options: SimulationOptions): Readonly<Record<string, string>> {
  if (GUARD_EVALUATE_RE.test(runText)) return prGuardOutputs(scenario) ?? {};
  return DECIDE_SCOPE_RE.test(runText) && options.scopeOutput !== undefined ? { scope: options.scopeOutput } : {};
}

interface PlannedStep {
  readonly record: Omit<StepRecord, "calls" | "exitCode" | "stderr">;
  readonly exec: BashStep | null;
}

/** 先按上下文算出每步是否激活、展开后的 run 文本（PR 守卫的 outputs 用模拟值），再把含 pnpm / node 的步骤一次交给 bash 跑。 */
function simulateSteps(
  ci: CiWorkflow,
  job: CiJob,
  base: Omit<Scope, "steps" | "env" | "status">,
  options: SimulationOptions,
): { readonly records: readonly StepRecord[]; readonly steps: Readonly<Record<string, unknown>> } {
  let steps: Readonly<Record<string, unknown>> = {};
  const planned: PlannedStep[] = [];
  for (const [index, step] of job.steps.entries()) {
    const pre: Scope = { ...base, steps, env: {}, status: ALL_OK };
    const scope: Scope = { ...pre, env: layerEnv([ci.env, job.env, step.env], pre) };
    const active = isActive(step.if, scope);
    const runText = active ? interpolateIn(step.run ?? "", scope) : "";
    if (active && step.id !== undefined) {
      const outputs = simulatedOutputs(runText, base.scenario, options);
      steps = { ...steps, [step.id]: { outputs, outcome: "success", conclusion: "success" } };
    }
    const shell = step.shell === undefined ? {} : { shell: step.shell };
    const record = { index, id: step.id ?? null, name: stepLabel(step, index), active, continueOnError: isOn(step["continue-on-error"], scope), runText };
    planned.push({ record, exec: EXEC_RE.test(runText) ? { script: runText, env: scope.env, ...shell } : null });
  }
  const execs = planned.flatMap((p) => (p.exec === null ? [] : [p.exec]));
  const results = [...runBashSteps(execs, { scenario: base.scenario, realNode: false, replies: options.replies ?? [] })];
  const records = planned.map((p) => {
    const run = p.exec === null ? undefined : results.shift();
    return { ...p.record, calls: run?.calls ?? [], exitCode: run === undefined ? 0 : run.exitCode, stderr: run?.stderr ?? "" };
  });
  return { records, steps };
}

function simulateCombo(ci: CiWorkflow, jobId: string, job: CiJob, base: Scope, combo: MatrixCombo, options: SimulationOptions): {
  readonly run: Omit<JobRun, "comboIndex" | "comboCount">;
  readonly outputs: Readonly<Record<string, unknown>>;
} {
  const scope: Scope = { ...base, ...combo };
  const active = isActive(job.if, scope);
  const { records, steps } = active
    ? simulateSteps(ci, job, { scenario: base.scenario, needs: base.needs, ...combo }, options)
    : { records: [], steps: {} };
  const outputScope: Scope = { ...scope, steps };
  const outputs = Object.fromEntries(
    Object.entries(job.outputs ?? {}).map(([key, value]) => [key, interpolateIn(value, outputScope)]),
  );
  const run = {
    jobId,
    matrix: combo.matrix,
    hasMatrix: job.strategy?.matrix !== undefined,
    maxParallel: job.strategy?.["max-parallel"],
    active,
    continueOnError: isOn(job["continue-on-error"], scope),
    steps: records,
  };
  return { run, outputs: active ? outputs : {} };
}

function jobStatus(upstream: readonly NeedResult[], runCancelled: boolean): Scope["status"] {
  return { success: !runCancelled && upstream.every((r) => r === "success"), failure: upstream.includes("failure"), cancelled: runCancelled };
}

function simulateJob(
  ci: CiWorkflow,
  jobId: string,
  scenario: ScenarioName,
  needs: Readonly<Record<string, unknown>>,
  upstream: readonly NeedResult[],
  options: SimulationOptions,
): SimulatedJob {
  const job = ci.jobs[jobId];
  if (job === undefined) return { chain: ["skipped"], result: "skipped", runs: [], outputs: {} };
  const base: Scope = { scenario, needs, matrix: {}, strategy: {}, steps: {}, env: {}, status: jobStatus(upstream, false) };
  const combos = expandMatrix(job, base);
  const simulated = combos.map((combo) => simulateCombo(ci, jobId, job, base, combo, options));
  const result = simulated.some(({ run }) => run.active) ? "success" : "skipped";
  return {
    chain: [...upstream, result],
    result,
    runs: simulated.map(({ run }, comboIndex) => ({ ...run, comboIndex, comboCount: combos.length })),
    outputs: simulated[0]?.outputs ?? {},
  };
}

/** 在某种触发下（上游全部成功）走一遍检查名 check 以外的全部 job；needs.<id>.outputs 取上游 job 的 outputs 求值结果。 */
export function simulateWorkflow(ci: CiWorkflow, scenario: ScenarioName, options: SimulationOptions = {}): readonly JobRun[] {
  const memo = new Map<string, SimulatedJob>();
  const visit = (jobId: string, trail: readonly string[]): SimulatedJob => {
    const hit = memo.get(jobId);
    if (hit !== undefined) return hit;
    if (trail.includes(jobId)) throw new Error(`ci.yml 的 needs 成环：${[...trail, jobId].join(" → ")}`);
    const upstream = needsOf(ci.jobs[jobId]).map((n) => ({ id: n, job: visit(n, [...trail, jobId]) }));
    const needs = Object.fromEntries(upstream.map(({ id, job }) => [id, { result: job.result, outputs: job.outputs }]));
    const simulated = simulateJob(ci, jobId, scenario, needs, upstream.flatMap(({ job }) => job.chain), options);
    memo.set(jobId, simulated);
    return simulated;
  };
  const checkIds = new Set(checkJobIds(ci));
  return Object.keys(ci.jobs)
    .filter((jobId) => !checkIds.has(jobId))
    .flatMap((jobId) => visit(jobId, []).runs);
}

export type NeedResult = "success" | "failure" | "cancelled" | "skipped";

export interface GateOutcome {
  /** 汇总 job 的 if 判真、真跑了。 */
  readonly ran: boolean;
  /** 汇总 job 结论是失败（有步骤非 0 退出且没被 continue-on-error 放过）。 */
  readonly red: boolean;
  readonly trace: readonly string[];
  /** 汇总 job 各步骤印出的全部文字（stdout 加 stderr）。 */
  readonly output: string;
}

function gateBaseScope(
  scenario: ScenarioName,
  results: Readonly<Record<string, NeedResult>>,
  guardOutputsOverride: Readonly<Record<string, string>> | undefined,
  runCancelled: boolean,
): Scope {
  // pr-guard 只有结果为 success（真跑过 evaluate-local）时才有输出；PR 触发下取模拟值（is_bug 为 true），check 的事件感知核对要读它（#1107）。
  const guardOutputs = results["pr-guard"] === "success" ? (guardOutputsOverride ?? prGuardOutputs(scenario) ?? {}) : {};
  const needs = Object.fromEntries(
    Object.entries(results).map(([n, result]) => [n, { result, outputs: n === "pr-guard" ? guardOutputs : {} }]),
  );
  const status = jobStatus(Object.values(results), runCancelled);
  return { scenario, needs, matrix: {}, strategy: {}, steps: {}, env: {}, status };
}

export interface StepResult {
  readonly failed: boolean;
  readonly steps: Readonly<Record<string, unknown>>;
  readonly line: string | null;
  readonly output: string;
}

/** 照 GitHub 的规则推进一步：判 if、跑 run、记 steps.<id> 和任务是否已经失败；脚本怎么跑由 exec 定。 */
export function runStep(
  ci: CiWorkflow,
  job: CiJob,
  step: CiStep,
  index: number,
  pre: Scope,
  exec: (bash: BashStep) => BashRun,
): StepResult {
  const failedBefore = pre.status.failure;
  const scope: Scope = { ...pre, env: layerEnv([ci.env, job.env, step.env], pre) };
  if (!isActive(step.if, scope) || step.run === undefined) {
    const skipped = { outputs: {}, outcome: "skipped", conclusion: "skipped" };
    const steps = step.id === undefined ? pre.steps : { ...pre.steps, [step.id]: skipped };
    return { failed: failedBefore, steps, line: null, output: "" };
  }
  const shell = step.shell === undefined ? {} : { shell: step.shell };
  const run = exec({ script: interpolateIn(step.run, scope), env: scope.env, ...shell });
  const outcome = run.exitCode === 0 ? "success" : "failure";
  const tolerated = outcome === "failure" && isOn(step["continue-on-error"], scope);
  const steps =
    step.id === undefined
      ? pre.steps
      : { ...pre.steps, [step.id]: { outputs: run.outputs, outcome, conclusion: tolerated ? "success" : outcome } };
  const line = `「${stepLabel(step, index)}」退出码 ${String(run.exitCode)}`;
  return { failed: failedBefore || (outcome === "failure" && !tolerated), steps, line, output: `${run.stdout}${run.stderr}` };
}

function runOne(bash: BashStep, scenario: ScenarioName): BashRun {
  const [run] = runBashSteps([bash], { scenario, realNode: true });
  if (run === undefined) throw new Error("runBashSteps 没返回结果");
  return run;
}

/** 按给定的上游结果真跑汇总 job（node 用真的，pnpm 等仍是替身），逐步按 if / continue-on-error 推进。 */
export function runGate(
  ci: CiWorkflow,
  scenario: ScenarioName,
  results: Readonly<Record<string, NeedResult>>,
  guardOutputsOverride?: Readonly<Record<string, string>>,
  runCancelled = false,
): GateOutcome {
  const job = ci.jobs[checkJobIds(ci)[0] ?? ""];
  if (job === undefined) return { ran: false, red: false, trace: ["ci.yml 没有检查名为 check 的 job"], output: "" };
  const base = gateBaseScope(scenario, results, guardOutputsOverride, runCancelled);
  if (!isActive(job.if, base)) return { ran: false, red: false, trace: ["check 的 if 判假，整个 job 被跳过"], output: "" };
  // 整遍被取消后，写了 always() 的任务照样起、步骤照常跑，所以步骤这一级不受 runCancelled 影响。
  let state: StepResult = { failed: false, steps: {}, line: null, output: "" };
  const trace: string[] = [];
  const output: string[] = [];
  for (const [index, step] of job.steps.entries()) {
    const status = { success: !state.failed, failure: state.failed, cancelled: false };
    state = runStep(ci, job, step, index, { ...base, steps: state.steps, status }, (bash) => runOne(bash, scenario));
    if (state.line !== null) trace.push(state.line);
    output.push(state.output);
  }
  return { ran: true, red: state.failed && !isOn(job["continue-on-error"], base), trace, output: output.join("") };
}
