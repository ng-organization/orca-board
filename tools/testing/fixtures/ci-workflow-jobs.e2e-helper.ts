// #617 验收测试用：在某种触发下把 ci.yml 里汇总 job（检查名 check）以外的每个 job、每个矩阵组合逐步走一遍，
// 记下哪些步骤会跑、跑时调了哪些 pnpm / node 命令；以及按给定的上游结果真跑汇总 job，看它判红还是判绿。
// 约定：只认直接写在 ci.yml job steps 里的 run 步骤（不展开本地 composite action、可复用工作流）；
//   steps.<id>.outputs 只模拟 tools/check-pr-guard.ts evaluate-local 写出的 mode / is_bug / base_sha /
//   merge_base_sha / head_sha，汇总 job 里则用步骤真写进 $GITHUB_OUTPUT 的值。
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
  type BashStep,
  type CiJob,
  type CiStep,
  type CiWorkflow,
  type ScenarioName,
  type Scope,
} from "./ci-workflow-scenario.e2e-helper.ts";

const CHECK_NAME = "check";

export interface StepRecord {
  readonly index: number;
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
  /** 上游结果：job 的 if 判假、一个组合都没跑时为 skipped，否则 success（模拟里上游都算成功跑完）。 */
  readonly result: NeedResult;
  readonly runs: readonly JobRun[];
  readonly outputs: Readonly<Record<string, unknown>>;
}

const EXEC_RE = /\b(?:pnpm|node|npx|vitest)\b/u;
const GUARD_EVALUATE_RE = /tools\/check-pr-guard\.ts\b[\s\S]*\bevaluate-local\b/u;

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

interface PlannedStep {
  readonly record: Omit<StepRecord, "calls" | "exitCode" | "stderr">;
  readonly exec: BashStep | null;
}

/** 先按上下文算出每步是否激活、展开后的 run 文本（PR 守卫的 outputs 用模拟值），再把含 pnpm / node 的步骤一次交给 bash 跑。 */
function simulateSteps(
  ci: CiWorkflow,
  job: CiJob,
  base: Omit<Scope, "steps" | "env" | "status">,
): { readonly records: readonly StepRecord[]; readonly steps: Readonly<Record<string, unknown>> } {
  let steps: Readonly<Record<string, unknown>> = {};
  const planned: PlannedStep[] = [];
  for (const [index, step] of job.steps.entries()) {
    const pre: Scope = { ...base, steps, env: {}, status: ALL_OK };
    const scope: Scope = { ...pre, env: layerEnv([ci.env, job.env, step.env], pre) };
    const active = isActive(step.if, scope);
    const runText = active ? interpolateIn(step.run ?? "", scope) : "";
    if (active && step.id !== undefined) {
      const outputs = GUARD_EVALUATE_RE.test(runText) ? (prGuardOutputs(base.scenario) ?? {}) : {};
      steps = { ...steps, [step.id]: { outputs, outcome: "success", conclusion: "success" } };
    }
    const shell = step.shell === undefined ? {} : { shell: step.shell };
    const record = { index, name: stepLabel(step, index), active, continueOnError: isOn(step["continue-on-error"], scope), runText };
    planned.push({ record, exec: EXEC_RE.test(runText) ? { script: runText, env: scope.env, ...shell } : null });
  }
  const execs = planned.flatMap((p) => (p.exec === null ? [] : [p.exec]));
  const results = [...runBashSteps(execs, { scenario: base.scenario, realNode: false })];
  const records = planned.map((p) => {
    const run = p.exec === null ? undefined : results.shift();
    return { ...p.record, calls: run?.calls ?? [], exitCode: run === undefined ? 0 : run.exitCode, stderr: run?.stderr ?? "" };
  });
  return { records, steps };
}

function simulateCombo(ci: CiWorkflow, jobId: string, job: CiJob, base: Scope, combo: MatrixCombo): {
  readonly run: Omit<JobRun, "comboIndex" | "comboCount">;
  readonly outputs: Readonly<Record<string, unknown>>;
} {
  const scope: Scope = { ...base, ...combo };
  const active = isActive(job.if, scope);
  const { records, steps } = active
    ? simulateSteps(ci, job, { scenario: base.scenario, needs: base.needs, ...combo })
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

function simulateJob(
  ci: CiWorkflow,
  jobId: string,
  scenario: ScenarioName,
  needs: Readonly<Record<string, unknown>>,
): SimulatedJob {
  const job = ci.jobs[jobId];
  if (job === undefined) return { result: "skipped", runs: [], outputs: {} };
  const base: Scope = { scenario, needs, matrix: {}, strategy: {}, steps: {}, env: {}, status: ALL_OK };
  const combos = expandMatrix(job, base);
  const simulated = combos.map((combo) => simulateCombo(ci, jobId, job, base, combo));
  return {
    result: simulated.some(({ run }) => run.active) ? "success" : "skipped",
    runs: simulated.map(({ run }, comboIndex) => ({ ...run, comboIndex, comboCount: combos.length })),
    outputs: simulated[0]?.outputs ?? {},
  };
}

/** 在某种触发下（上游全部成功）走一遍检查名 check 以外的全部 job；needs.<id>.outputs 取上游 job 的 outputs 求值结果。 */
export function simulateWorkflow(ci: CiWorkflow, scenario: ScenarioName): readonly JobRun[] {
  const memo = new Map<string, SimulatedJob>();
  const visit = (jobId: string, trail: readonly string[]): SimulatedJob => {
    const hit = memo.get(jobId);
    if (hit !== undefined) return hit;
    if (trail.includes(jobId)) throw new Error(`ci.yml 的 needs 成环：${[...trail, jobId].join(" → ")}`);
    const needs = Object.fromEntries(
      needsOf(ci.jobs[jobId]).map((n) => {
        const upstream = visit(n, [...trail, jobId]);
        return [n, { result: upstream.result, outputs: upstream.outputs }];
      }),
    );
    const simulated = simulateJob(ci, jobId, scenario, needs);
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
}

function gateBaseScope(
  scenario: ScenarioName,
  results: Readonly<Record<string, NeedResult>>,
  guardOutputsOverride?: Readonly<Record<string, string>>,
): Scope {
  const values = Object.values(results);
  // pr-guard 只有结果为 success（真跑过 evaluate-local）时才有输出；PR 触发下取模拟值（is_bug 为 true），check 的事件感知核对要读它（#1107）。
  const guardOutputs = results["pr-guard"] === "success" ? (guardOutputsOverride ?? prGuardOutputs(scenario) ?? {}) : {};
  const needs = Object.fromEntries(
    Object.entries(results).map(([n, result]) => [n, { result, outputs: n === "pr-guard" ? guardOutputs : {} }]),
  );
  const status = {
    success: values.every((v) => v === "success"),
    failure: values.includes("failure"),
    cancelled: values.includes("cancelled"),
  };
  return { scenario, needs, matrix: {}, strategy: {}, steps: {}, env: {}, status };
}

interface GateStepResult {
  readonly failed: boolean;
  readonly steps: Readonly<Record<string, unknown>>;
  readonly line: string | null;
}

function runGateStep(ci: CiWorkflow, job: CiJob, step: CiStep, index: number, pre: Scope): GateStepResult {
  const failedBefore = pre.status.failure;
  const scope: Scope = { ...pre, env: layerEnv([ci.env, job.env, step.env], pre) };
  if (!isActive(step.if, scope) || step.run === undefined) return { failed: failedBefore, steps: pre.steps, line: null };
  const shell = step.shell === undefined ? {} : { shell: step.shell };
  const [run] = runBashSteps([{ script: interpolateIn(step.run, scope), env: scope.env, ...shell }], {
    scenario: pre.scenario,
    realNode: true,
  });
  if (run === undefined) throw new Error("runBashSteps 没返回结果");
  const outcome = run.exitCode === 0 ? "success" : "failure";
  const tolerated = outcome === "failure" && isOn(step["continue-on-error"], scope);
  const steps =
    step.id === undefined
      ? pre.steps
      : { ...pre.steps, [step.id]: { outputs: run.outputs, outcome, conclusion: tolerated ? "success" : outcome } };
  const line = `「${stepLabel(step, index)}」退出码 ${String(run.exitCode)}`;
  return { failed: failedBefore || (outcome === "failure" && !tolerated), steps, line };
}

/** 按给定的上游结果真跑汇总 job（node 用真的，pnpm 等仍是替身），逐步按 if / continue-on-error 推进。 */
export function runGate(
  ci: CiWorkflow,
  scenario: ScenarioName,
  results: Readonly<Record<string, NeedResult>>,
  guardOutputsOverride?: Readonly<Record<string, string>>,
): GateOutcome {
  const job = ci.jobs[checkJobIds(ci)[0] ?? ""];
  if (job === undefined) return { ran: false, red: false, trace: ["ci.yml 没有检查名为 check 的 job"] };
  const base = gateBaseScope(scenario, results, guardOutputsOverride);
  if (!isActive(job.if, base)) return { ran: false, red: false, trace: ["check 的 if 判假，整个 job 被跳过"] };
  let state: GateStepResult = { failed: false, steps: {}, line: null };
  const trace: string[] = [];
  for (const [index, step] of job.steps.entries()) {
    const status = { success: !state.failed, failure: state.failed, cancelled: false };
    state = runGateStep(ci, job, step, index, { ...base, steps: state.steps, status });
    if (state.line !== null) trace.push(state.line);
  }
  return { ran: true, red: state.failed && !isOn(job["continue-on-error"], base), trace };
}
