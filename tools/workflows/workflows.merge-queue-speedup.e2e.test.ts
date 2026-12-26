// #1107 验收预写测试：覆盖 ADR、ci.yml 消除空转任务与解除串行阻塞、
// check 门禁事件感知 fail-closed、PR 并发去重，以及检查与测试一条不少、策略合规。
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ADR_RELATIVE_DIR, REQUIRED_SECTION_TITLE, checkAdrs, createDefaultSource } from "../docs/adr/check-adr.ts";
import {
  CI_PATH, REPO_ROOT, SCENARIOS, interpolateIn, isActive, isOn, layerEnv, loadCi, needsOf,
  prGuardOutputs, runBashSteps, unwrap, type CiJob, type ScenarioName, type Scope,
} from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import { checkJobIds, runGate, type GateOutcome, type NeedResult } from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { requiredResult } from "../testing/fixtures/ci-workflow-plan.e2e-helper.ts";
import { evaluateExpression, isTruthy, toText, type StatusFlags } from "./merge-queue-expression.acceptance.integration-helper.ts";
import { evaluateWorkflowFilePolicies } from "./policy.ts";

const ADR_NAME_RE = /^00\d{2}-merge-queue-speedup\.md$/u;
const PINNED_ACTION_RE = /^[^/\s@]+\/[^\s@]+@[0-9a-f]{40}$/u;
const HOOKS_CHECK_RE = /git\s+config\b[^\n]*core\.hooksPath[\s\S]*\.githooks/u;
const CORE_JOBS = ["static", "test-unit", "test-integration", "test-e2e"] as const;
const TEST_JOBS = ["test-unit", "test-integration", "test-e2e"] as const;
const ALL_RESULTS: readonly NeedResult[] = ["success", "failure", "cancelled", "skipped"];
const BAD_RESULTS: readonly NeedResult[] = ["failure", "cancelled", "skipped"];
const FAIL_OR_CANCEL: readonly NeedResult[] = ["failure", "cancelled"];
const STATIC_CHECK_SCRIPTS = [
  "typecheck", "lint", "check:decisions", "check:openapi", "check:layout", "check:deps", "check:dup", "check:unused",
  "check:stopgap", "check:external-scripts", "check:adr", "check:glossary", "check:i18n", "check:docs", "check:workflows", "check:style-tokens",
] as const;
const ADR_REQUIRED_TOKENS = [
  REQUIRED_SECTION_TITLE, "33.2", "46.8", "pr-guard", "bug-regression", "merge-group-guard.yml",
  "15", "unit", "integration", "e2e", "gitleaks", "guard",
  "https://docs.github.com/", "gh api", "max_entries_to_build", "git revert",
] as const;

const ConcurrencySchema = z.object({
  group: z.string().min(1),
  "cancel-in-progress": z.union([z.boolean(), z.string()]),
});
const E2eShardMatrixSchema = z.object({ shard: z.array(z.number().int().positive()).min(6) });
const ci = loadCi();
const CHECK_ID = checkJobIds(ci)[0] ?? "check";
const UPSTREAM_JOBS = needsOf(ci.jobs[CHECK_ID]);

function statusFromResults(results: readonly NeedResult[]): StatusFlags {
  return {
    success: results.every((r) => r === "success"),
    failure: results.includes("failure"),
    cancelled: results.includes("cancelled"),
  };
}

function makeScope(
  scenario: ScenarioName,
  needs: Readonly<Record<string, { readonly result: NeedResult; readonly outputs: Readonly<Record<string, string>> }>>,
): Scope {
  const results = Object.values(needs).map((entry) => entry.result);
  return { scenario, needs, matrix: {}, strategy: {}, steps: {}, env: {}, status: statusFromResults(results) };
}

/** 真跑 check 步骤，并允许注入 pr-guard.outputs（模拟 is_bug=true / false）。 */
function runGateWithOutputs(
  scenario: ScenarioName,
  results: Readonly<Record<string, NeedResult>>,
  prGuardOut: Readonly<Record<string, string>>,
): GateOutcome {
  const job = ci.jobs[CHECK_ID];
  if (job === undefined) return { ran: false, red: false, trace: ["ci.yml 缺少 check job"], output: "" };
  const needs = Object.fromEntries(
    Object.entries(results).map(([id, result]) => [id, { result, outputs: id === "pr-guard" ? prGuardOut : {} }]),
  );
  const base = makeScope(scenario, needs);
  if (!isActive(job.if, base)) return { ran: false, red: false, trace: ["check 的 if 判假"], output: "" };
  let failed = false;
  const trace: string[] = [];
  for (const step of job.steps) {
    const pre: Scope = { ...base, status: { success: !failed, failure: failed, cancelled: false } };
    const scope: Scope = { ...pre, env: layerEnv([ci.env, job.env, step.env], pre) };
    if (!isActive(step.if, scope) || step.run === undefined) continue;
    const shell = step.shell === undefined ? {} : { shell: step.shell };
    const [res] = runBashSteps([{ script: interpolateIn(step.run, scope), env: scope.env, ...shell }], { scenario, realNode: true });
    if (res === undefined) throw new Error("check 步骤未返回执行结果");
    trace.push(`${step.name ?? "step"}=${String(res.exitCode)}`);
    if (res.exitCode !== 0 && !isOn(step["continue-on-error"], scope)) failed = true;
  }
  return { ran: true, red: failed && !isOn(job["continue-on-error"], base), trace, output: "" };
}

function baselineResults(scenario: ScenarioName): Record<string, NeedResult> {
  return Object.fromEntries(UPSTREAM_JOBS.map((id): [string, NeedResult] => [id, requiredResult(scenario, id)]));
}

function assertGate(problems: string[], label: string, outcome: GateOutcome, expectRed: boolean): void {
  if (!outcome.ran) {
    problems.push(`${label}：check 未运行（${outcome.trace.join("；")}）`);
  } else if (outcome.red !== expectRed) {
    problems.push(`${label}：预期${expectRed ? "判红" : "判绿"}，实际${outcome.red ? "判红" : "判绿"}（${outcome.trace.join("；")}）`);
  }
}

function evalConcurrency(
  spec: z.infer<typeof ConcurrencySchema>,
  github: Readonly<Record<string, unknown>>,
): { readonly group: string; readonly cancelInProgress: boolean } {
  const ctx = { github: { workflow: "ci", repository: "ng-organization/orca-board", ...github } };
  const group = spec.group.replace(/\$\{\{([\s\S]*?)\}\}/gu, (slot: string) =>
    toText(evaluateExpression(slot.slice(3, -2), ctx)),
  );
  const raw = spec["cancel-in-progress"];
  const cancelInProgress = typeof raw === "boolean" ? raw : isTruthy(evaluateExpression(unwrap(raw), ctx));
  return { group, cancelInProgress };
}

function hasActiveStep(job: CiJob | undefined, matcher: RegExp): boolean {
  return job !== undefined && job.steps.some((step) => step["continue-on-error"] !== true && matcher.test(step.run ?? ""));
}

function jobPolicyProblems(jobId: string, job: CiJob): string[] {
  const out: string[] = [];
  const limit = jobId === CHECK_ID ? 5 : 15;
  const timeout = job["timeout-minutes"];
  if (typeof timeout !== "number" || timeout <= 0 || timeout > limit) {
    out.push(`job ${jobId} 的 timeout-minutes 应在 1..${String(limit)}（实测 ${JSON.stringify(timeout)}）`);
  }
  const unpinned = [job.uses, ...job.steps.map((s) => s.uses)].filter(
    (u): u is string => u !== undefined && !u.startsWith("./") && !PINNED_ACTION_RE.test(u.trim()),
  );
  return [...out, ...unpinned.map((u) => `job ${jobId} 存在未钉死 40 位 SHA 的 action：${u}`)];
}

describe("#1107 验收标准 1：合并队列提速 ADR 完整且合规", () => {
  it("验收标准 1：docs/adr/ 恰好存在 1 份 00*-merge-queue-speedup.md，通过 checkAdrs 且实证内容完整", async () => {
    const problems: string[] = [];
    const files = readdirSync(join(REPO_ROOT, ADR_RELATIVE_DIR)).filter((name) => ADR_NAME_RE.test(name));
    if (files.length !== 1) problems.push(`docs/adr/ 中匹配 00*-merge-queue-speedup.md 的文件应恰好 1 份，实际 ${String(files.length)} 份`);
    const adrCheck = await checkAdrs(createDefaultSource(REPO_ROOT));
    if (!adrCheck.ok) problems.push(...adrCheck.violations.map((v) => `checkAdrs 违规：${v.file}:${String(v.line)} ${v.message}`));
    const target = files[0];
    if (target !== undefined) {
      const text = readFileSync(join(REPO_ROOT, ADR_RELATIVE_DIR, target), "utf8");
      for (const token of ADR_REQUIRED_TOKENS) {
        if (!text.includes(token)) problems.push(`${target} 缺少关键内容「${token}」`);
      }
      if (!/40(?:\.0)?%/u.test(text)) problems.push(`${target} 缺少基线失败率（40% 或 40.0%）`);
    }
    expect(problems).toEqual([]);
  });
});

describe("#1107 验收标准 2：ci.yml 消除空转任务与解除串行阻塞", () => {
  it("验收标准 2：pr-guard 与 bug-regression 具 job 级 if，仅在对应 PR 条件下激活", () => {
    const problems: string[] = [];
    const prGuardIf = ci.jobs["pr-guard"]?.if;
    if (typeof prGuardIf !== "string" || prGuardIf.trim().length === 0) {
      problems.push("pr-guard 缺少 job 级 if");
    } else {
      const prCases: readonly [ScenarioName, boolean][] = [
        ["pr-normal", true], ["pr-check-adjustment", true], ["merge-group", false], ["push-main", false],
      ];
      for (const [scenario, expected] of prCases) {
        if (isActive(prGuardIf, makeScope(scenario, {})) !== expected) problems.push(`pr-guard 的 job 级 if 在 ${scenario} 下应为 ${String(expected)}`);
      }
    }
    const bugIf = ci.jobs["bug-regression"]?.if;
    if (typeof bugIf !== "string" || bugIf.trim().length === 0) {
      problems.push("bug-regression 缺少 job 级 if");
    } else {
      const bugCases: readonly [string, ScenarioName, NeedResult, string, boolean][] = [
        ["bug PR", "pr-normal", "success", "true", true],
        ["非 bug PR(false)", "pr-normal", "success", "false", false],
        ["非 bug PR(空)", "pr-normal", "success", "", false],
        ["merge_group", "merge-group", "skipped", "", false],
        ["push(main)", "push-main", "skipped", "", false],
      ];
      for (const [desc, scenario, res, isBug, expected] of bugCases) {
        const scope = makeScope(scenario, { "pr-guard": { result: res, outputs: { is_bug: isBug } } });
        if (isActive(bugIf, scope) !== expected) problems.push(`bug-regression 的 job 级 if 在 ${desc} 下应为 ${String(expected)}`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("验收标准 2：test-unit / test-integration / test-e2e 在 merge_group 下 pr-guard skipped 时激活、push(main) 下不激活，PR 下仅 pr-guard success 激活", () => {
    const problems: string[] = [];
    const matrix: readonly [ScenarioName, NeedResult, boolean][] = [
      ["merge-group", "skipped", true], ["push-main", "skipped", false],
      ["pr-normal", "success", true], ["pr-normal", "failure", false],
      ["pr-normal", "cancelled", false], ["pr-normal", "skipped", false],
    ];
    for (const jobId of TEST_JOBS) {
      const job = ci.jobs[jobId];
      if (!needsOf(job).includes("pr-guard")) problems.push(`${jobId} 应在 needs 中保留 pr-guard`);
      for (const [scenario, prResult, expected] of matrix) {
        const scope = makeScope(scenario, { "pr-guard": { result: prResult, outputs: {} } });
        if (isActive(job?.if, scope) !== expected) problems.push(`${jobId} 在 ${scenario}（pr-guard=${prResult}）下激活状态应为 ${String(expected)}`);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe("#1107 验收标准 3：check 门禁事件感知 fail-closed", () => {
  it("验收标准 3：core job（static / test-unit / test-integration / test-e2e）在 4 种场景任一不是该场景要求的结果时 check 判红", () => {
    const problems: string[] = [];
    const missing = Object.keys(ci.jobs).filter((id) => id !== CHECK_ID && !UPSTREAM_JOBS.includes(id));
    if (missing.length > 0) problems.push(`check 的 needs 缺少：${missing.join(", ")}`);
    for (const scenario of SCENARIOS) {
      const base = baselineResults(scenario);
      for (const jobId of CORE_JOBS) {
        for (const bad of ALL_RESULTS.filter((r) => r !== requiredResult(scenario, jobId))) {
          assertGate(problems, `${scenario}/${jobId}=${bad}`, runGate(ci, scenario, { ...base, [jobId]: bad }), true);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it("验收标准 3：pr-guard 在 PR 下非 success 判红，在 merge_group / push(main) 下 skipped 判绿且 failure / cancelled 判红", () => {
    const problems: string[] = [];
    for (const scenario of ["pr-normal", "pr-check-adjustment"] as const) {
      const base = baselineResults(scenario);
      assertGate(problems, `${scenario}/全成功`, runGate(ci, scenario, base), false);
      for (const bad of BAD_RESULTS) {
        assertGate(problems, `${scenario}/pr-guard=${bad}`, runGate(ci, scenario, { ...base, "pr-guard": bad }), true);
      }
    }
    for (const scenario of ["merge-group", "push-main"] as const) {
      const base = baselineResults(scenario);
      assertGate(problems, `${scenario}/双可选skipped`, runGate(ci, scenario, base), false);
      for (const bad of FAIL_OR_CANCEL) {
        assertGate(problems, `${scenario}/pr-guard=${bad}`, runGate(ci, scenario, { ...base, "pr-guard": bad }), true);
      }
    }
    expect(problems).toEqual([]);
  });

  it("验收标准 3：bug-regression 在 bug PR 下非 success 判红，在非 bug PR 与 merge_group / push(main) 下 skipped 判绿且 failure / cancelled 判红", () => {
    const problems: string[] = [];
    const prBase = baselineResults("pr-normal");
    const bugOut = { ...(prGuardOutputs("pr-normal") ?? {}), is_bug: "true" };
    const nonBugOut = { ...(prGuardOutputs("pr-normal") ?? {}), is_bug: "false" };
    assertGate(problems, "pr-normal(is_bug=true)/全成功", runGateWithOutputs("pr-normal", prBase, bugOut), false);
    for (const bad of BAD_RESULTS) {
      assertGate(problems, `pr-normal(is_bug=true)/bug-regression=${bad}`, runGateWithOutputs("pr-normal", { ...prBase, "bug-regression": bad }, bugOut), true);
    }
    assertGate(problems, "pr-normal(is_bug=false)/bug-regression=skipped", runGateWithOutputs("pr-normal", { ...prBase, "bug-regression": "skipped" }, nonBugOut), false);
    for (const bad of FAIL_OR_CANCEL) {
      assertGate(problems, `pr-normal(is_bug=false)/bug-regression=${bad}`, runGateWithOutputs("pr-normal", { ...prBase, "bug-regression": bad }, nonBugOut), true);
    }
    for (const scenario of ["merge-group", "push-main"] as const) {
      const base = baselineResults(scenario);
      assertGate(problems, `${scenario}/bug-regression=skipped`, runGate(ci, scenario, base), false);
      for (const bad of FAIL_OR_CANCEL) {
        assertGate(problems, `${scenario}/bug-regression=${bad}`, runGate(ci, scenario, { ...base, "bug-regression": bad }), true);
      }
    }
    expect(problems).toEqual([]);
  });
});

describe("#1107 验收标准 4：PR 并发去重不误杀队列与主干", () => {
  it("验收标准 4：顶层 concurrency 对同一 PR 启用取消并按 PR 号分组，对 merge_group 与 push(main) 禁用取消并按 ref 隔离", () => {
    const parsed = ConcurrencySchema.safeParse(ci.root["concurrency"]);
    const problems: string[] = [];
    if (!parsed.success) {
      problems.push("ci.yml 顶层缺少合法的 concurrency（需含 group 与 cancel-in-progress）");
    } else {
      const spec = parsed.data;
      const prA1 = evalConcurrency(spec, { event_name: "pull_request", ref: "refs/pull/4242/merge", sha: "a".repeat(40), event: { pull_request: { number: 4242 } } });
      const prA2 = evalConcurrency(spec, { event_name: "pull_request", ref: "refs/pull/4242/merge", sha: "b".repeat(40), event: { pull_request: { number: 4242 } } });
      const prB = evalConcurrency(spec, { event_name: "pull_request", ref: "refs/pull/4243/merge", sha: "c".repeat(40), event: { pull_request: { number: 4243 } } });
      const mg1 = evalConcurrency(spec, { event_name: "merge_group", ref: "refs/heads/gh-readonly-queue/main/pr-4242-aaaa", sha: "d".repeat(40), event: { merge_group: { head_ref: "refs/heads/gh-readonly-queue/main/pr-4242-aaaa" } } });
      const mg2 = evalConcurrency(spec, { event_name: "merge_group", ref: "refs/heads/gh-readonly-queue/main/pr-4243-bbbb", sha: "e".repeat(40), event: { merge_group: { head_ref: "refs/heads/gh-readonly-queue/main/pr-4243-bbbb" } } });
      const mainPush = evalConcurrency(spec, { event_name: "push", ref: "refs/heads/main", sha: "f".repeat(40), event: { ref: "refs/heads/main" } });
      const otherPush = evalConcurrency(spec, { event_name: "push", ref: "refs/heads/other", sha: "9".repeat(40), event: { ref: "refs/heads/other" } });
      if (!prA1.cancelInProgress || !prB.cancelInProgress) problems.push("pull_request 下 cancel-in-progress 应求值为 true");
      if (prA1.group !== prA2.group || !prA1.group.includes("4242") || prA1.group === prB.group) problems.push(`pull_request 的 group 应绑定 PR 号（实测 #4242=${prA1.group}, #4243=${prB.group}）`);
      if (mg1.cancelInProgress || mainPush.cancelInProgress) problems.push("merge_group 与 push(main) 下 cancel-in-progress 应求值为 false");
      if (mg1.group === mg2.group) problems.push(`不同 merge_group ref 应隔离 group（实测均为 ${mg1.group}）`);
      if (mainPush.group === otherPush.group || new Set([prA1.group, mg1.group, mainPush.group]).size !== 3) problems.push(`push(main) / merge_group / pull_request 的 group 应按各自 ref 隔离`);
    }
    expect(problems).toEqual([]);
  });
});

describe("#1107 验收标准 5：检查与测试一条不少、策略合规与超时上限", () => {
  it("验收标准 5：保留 15 项静态检查、git hooks 核对、unit / integration / e2e（分片矩阵），策略零违规且 action 钉 SHA 与超时受控", () => {
    const staticJob = ci.jobs["static"];
    const e2eJob = ci.jobs["test-e2e"];
    const problems: string[] = [
      ...STATIC_CHECK_SCRIPTS
        .filter((s) => !hasActiveStep(staticJob, new RegExp(`\\bpnpm\\s+run\\s+${s}\\b`, "u")))
        .map((s) => `static 缺少静态检查脚本 pnpm run ${s}`),
      ...CORE_JOBS
        .filter((id) => !hasActiveStep(ci.jobs[id], HOOKS_CHECK_RE))
        .map((id) => `${id} 缺少 git hooks 核对步骤`),
      ...evaluateWorkflowFilePolicies({ path: CI_PATH, content: ci.content })
        .map((v) => `工作流策略违规 [${v.rule}]：${v.message}`),
      ...Object.entries(ci.jobs).flatMap(([id, job]) => jobPolicyProblems(id, job)),
    ];
    if (!hasActiveStep(ci.jobs["test-unit"], /--project\s+unit\b/u)) problems.push("test-unit 缺少 --project unit");
    if (!hasActiveStep(ci.jobs["test-integration"], /--project\s+integration\b/u)) problems.push("test-integration 缺少 --project integration");
    const parsedMatrix = E2eShardMatrixSchema.safeParse(e2eJob?.strategy?.matrix);
    if (!parsedMatrix.success || !hasActiveStep(e2eJob, /--project\s+e2e\b[\s\S]*--shard=/u)) {
      problems.push("test-e2e 缺少合法分片矩阵或 --project e2e --shard=");
    } else {
      const expectedCount = parsedMatrix.data.shard.length;
      const baseScope: Scope = { scenario: "merge-group", needs: {}, matrix: {}, strategy: {}, steps: {}, env: {}, status: { success: true, failure: false, cancelled: false } };
      const env = layerEnv([ci.env, e2eJob?.env], baseScope);
      for (const step of e2eJob?.steps ?? []) {
        if (step.run?.includes("--shard=") !== true) continue;
        const rendered = interpolateIn(step.run, { ...baseScope, matrix: { shard: parsedMatrix.data.shard[0] ?? 1 }, env });
        const denoms = [...rendered.matchAll(/--shard=\d+\/(\d+)/gu)].map((match) => match[1]);
        if (denoms.length === 0 || denoms.some((denom) => denom !== String(expectedCount))) {
          problems.push(`test-e2e 步骤「${step.name ?? ""}」分片分母与矩阵长度 ${String(expectedCount)} 不一致：${rendered}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
