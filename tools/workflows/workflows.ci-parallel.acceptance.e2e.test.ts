import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CI_PATH,
  SCENARIOS,
  SHA,
  loadCi,
  needsOf,
  type ScenarioName,
} from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import {
  allTestFilesOnDisk,
  callsOf,
  expandCall,
  flagValue,
  groupE2eShards,
  hasToken,
  isParallelCompleteShardSet,
  label,
  looseningFlags,
  packageScriptNames,
  scriptsOf,
  vitestListFiles,
  vitestRunArgs,
  vitestRunsOf,
  type Call,
  type ListedFiles,
} from "../testing/fixtures/ci-workflow-calls.e2e-helper.ts";
import {
  checkJobIds,
  runGate,
  simulateWorkflow,
  type JobRun,
  type NeedResult,
} from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { FULL_SUITE_SCENARIOS, requiredResult } from "../testing/fixtures/ci-workflow-plan.e2e-helper.ts";
import { evaluateWorkflowFilePolicies, extractWorkflowTriggerEvents } from "./policy.ts";

const STATIC_SCRIPTS = [
  "typecheck", "lint", "check:decisions", "check:openapi", "check:layout", "check:deps", "check:dup", "check:unused",
  "check:stopgap", "check:external-scripts", "check:adr", "check:glossary", "check:i18n", "check:docs", "check:workflows", "check:style-tokens",
] as const;
const STATIC_SET: ReadonlySet<string> = new Set(STATIC_SCRIPTS);
const PROJECTS = ["unit", "integration", "e2e"] as const;
const ALL_RESULTS: readonly NeedResult[] = ["success", "failure", "cancelled", "skipped"];
const PR_SCENARIOS: ReadonlySet<ScenarioName> = new Set(["pr-normal", "pr-check-adjustment"]);
const PINNED_USES_RE = /^[^/\s@]+\/[^\s@]+@[0-9a-f]{40}$/u;
const HOOKS_VERIFY_RE = /\bgit\s+config\b[^\n]*core\.hooksPath[\s\S]*\.githooks/u;

const ci = loadCi();

const CHECK_ID = checkJobIds(ci)[0] ?? "check";
const simulations = new Map<ScenarioName, readonly JobRun[]>();
const listings = new Map<string, ListedFiles>();

function simulated(scenario: ScenarioName): readonly JobRun[] {
  const hit = simulations.get(scenario) ?? simulateWorkflow(ci, scenario);
  simulations.set(scenario, hit);
  return hit;
}

function listed(args: readonly string[]): ListedFiles {
  const key = JSON.stringify(args);
  const hit = listings.get(key) ?? vitestListFiles(args);
  listings.set(key, hit);
  return hit;
}

function reachableFrom(jobId: string): ReadonlySet<string> {
  const seen = new Set<string>();
  const queue = [...needsOf(ci.jobs[jobId])];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    if (!seen.has(next)) queue.push(...needsOf(ci.jobs[next]));
    seen.add(next);
  }
  return seen;
}

function usableCalls(scenario: ScenarioName): readonly Call[] {
  const reachable = reachableFrom(CHECK_ID);
  return simulated(scenario)
    .filter((run) => reachable.has(run.jobId))
    .flatMap((run) => callsOf(run, true));
}

const isStaticCall = (c: Call): boolean => scriptsOf(c).some((name) => STATIC_SET.has(name));
const isCheckCall = (c: Call): boolean =>
  isStaticCall(c) || vitestRunsOf(c).length > 0 || hasToken(c.call, "check-bug-regression.ts");

function stepFailures(scenario: ScenarioName): readonly string[] {
  return simulated(scenario).flatMap((run) =>
    run.steps
      .filter((s) => s.active && s.exitCode !== 0)
      .map((s) => `${scenario}：${label(run)} 的「${s.name}」退出码 ${String(s.exitCode)}：${s.stderr.trim().slice(-300)}`),
  );
}

function splitProblems(scenario: ScenarioName): readonly string[] {
  const kinds = simulated(scenario)
    .filter((run) => run.active)
    .map((run) => {
      const calls = callsOf(run, false);
      return { run, isStatic: calls.some(isStaticCall), isTest: calls.some((c) => vitestRunsOf(c).length > 0) };
    });
  const problems = kinds
    .filter((k) => k.isStatic && k.isTest)
    .map((k) => `${scenario}：${label(k.run)} 同时跑静态检查和测试，没拆开`);
  const staticJobs = new Set(kinds.filter((k) => k.isStatic).map((k) => k.run.jobId));
  const testJobs = new Set(kinds.filter((k) => k.isTest).map((k) => k.run.jobId));
  if (staticJobs.size === 0 || testJobs.size === 0) {
    problems.push(`${scenario}：check 之外跑静态检查的 job ${String(staticJobs.size)} 个、跑测试的 job ${String(testJobs.size)} 个，没拆成并行 job`);
  }
  for (const s of staticJobs) {
    const serial = [...testJobs].filter((t) => t !== s && (reachableFrom(t).has(s) || reachableFrom(s).has(t)));
    problems.push(...serial.map((t) => `${scenario}：job ${t} 与 job ${s} 之间有 needs 先后，测试和静态检查没并行跑`));
  }
  return problems;
}

function e2eShardProblems(scenario: ScenarioName): readonly string[] {
  const groups = groupE2eShards(usableCalls(scenario), listed);
  if ([...groups.values()].some(isParallelCompleteShardSet)) return [];
  const seen = [...groups.entries()].map(([key, g]) => `${key}：已有 ${[...g.combosByIndex.keys()].sort().join("、")} 片`);
  const shown = seen.length === 0 ? "无" : seen.join("；");
  return [
    `${scenario}：没有 job 用 strategy.matrix 把 e2e 拆成 ≥ 3 个并行分片（1/N..N/N 各占一个矩阵组合、max-parallel 不卡）；现有 e2e 矩阵分片：${shown}`,
  ];
}

function coverageProblems(scenario: ScenarioName, full: ReadonlySet<string>): readonly string[] {
  const runs = usableCalls(scenario).flatMap((c) => vitestRunsOf(c).map((args) => ({ c, args })));
  const problems = runs
    .filter(({ args }) => looseningFlags(args).length > 0)
    .map(({ c, args }) => `${scenario}：${label(c.run)} 的 vitest 带了放松测试的参数 ${looseningFlags(args).join(" ")}`);
  const covered = new Set<string>();
  for (const { args } of runs) {
    const result = listed(args);
    if (result.error !== null) problems.push(`${scenario}：${result.error}`);
    for (const file of result.files) covered.add(file);
  }
  const missing = [...full].filter((f) => !covered.has(f));
  if (missing.length > 0) {
    problems.push(`${scenario}：check 的上游 job 合起来漏跑 ${String(missing.length)} / ${String(full.size)} 个测试文件，例如 ${missing.slice(0, 5).join("、")}`);
  }
  return problems;
}

const DECISIONS_BASE: Readonly<Partial<Record<ScenarioName, string>>> = {
  "pr-normal": SHA.prMergeBase, "pr-check-adjustment": SHA.prMergeBase, "merge-group": SHA.mergeGroupBase,
};
const GLOSSARY_BASE: Readonly<Partial<Record<ScenarioName, string>>> = {
  "merge-group": SHA.mergeGroupBase,
};

function baseProblems(scenario: ScenarioName, calls: readonly Call[]): readonly string[] {
  const basesOf = (script: string): readonly (string | null)[] => [
    ...new Set(calls.flatMap((c) => c.expanded.scripts.filter((s) => s.name === script).map((s) => flagValue(s.args, "--base")))),
  ];
  const wanted: readonly [string, string | null][] = [
    ["check:decisions", DECISIONS_BASE[scenario] ?? null],
    ["check:glossary", GLOSSARY_BASE[scenario] ?? null],
  ];
  return wanted
    .filter(([script, base]) => JSON.stringify(basesOf(script)) !== JSON.stringify([base]))
    .map(([script, base]) => `${scenario}：${script} 收到的 --base 是 ${JSON.stringify(basesOf(script))}，应只为 ${JSON.stringify(base)}（null 即不带 --base 查全量）`);
}

function keptChecksProblems(scenario: ScenarioName): readonly string[] {
  const reachable = reachableFrom(CHECK_ID);
  const calls = usableCalls(scenario);
  const called = new Set(calls.flatMap(scriptsOf));
  const problems = [
    ...stepFailures(scenario),
    ...STATIC_SCRIPTS.filter((s) => !called.has(s)).map((s) => `${scenario}：check 的上游 job 里没有照跑 pnpm run ${s}（缺、被 if 跳过或带 continue-on-error）`),
    ...baseProblems(scenario, calls),
  ];
  const hooks = simulated(scenario).some(
    (run) =>
      reachable.has(run.jobId) &&
      run.active &&
      !run.continueOnError &&
      run.steps.some((s) => s.active && !s.continueOnError && HOOKS_VERIFY_RE.test(s.runText)),
  );
  if (!hooks) problems.push(`${scenario}：check 的上游 job 里没有照跑「Verify git hooks path enabled by install」（git config core.hooksPath = .githooks）`);
  const bugWired = calls.some(
    (c) =>
      hasToken(c.call, "check-bug-regression.ts") &&
      flagValue(c.call, "--merge-base") === SHA.prMergeBase &&
      flagValue(c.call, "--head") === SHA.prHead,
  );
  if (PR_SCENARIOS.has(scenario) && !bugWired) {
    problems.push(`${scenario}：bug 单 PR 下 check 的上游 job 里没有照跑「Verify bug regression tests fail on merge-base old code」（--merge-base / --head 取 PR 守卫输出）`);
  }
  return problems;
}

function runsCheckInText(run: string | undefined): boolean {
  const text = run ?? "";
  const testScripts = packageScriptNames().filter((name) =>
    expandCall(["pnpm", "run", name]).leaves.some((leaf) => vitestRunArgs(leaf) !== null),
  );
  const names = [...STATIC_SCRIPTS, ...testScripts].map((n) => n.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  const re = new RegExp(`\\bpnpm\\s+(?:run\\s+)?(?:${names.join("|")})(?=$|[\\s;&|)"'])|\\bvitest\\b|check-bug-regression`, "mu");
  return re.test(text);
}

describe("#617 验收标准 1：拆成并行 job，e2e 用矩阵分片，测试一个文件不漏", () => {
  it("ci.yml 仍只有一个检查名为 check 的汇总 job，needs 直接列出其余全部 job；静态检查和测试拆在互不依赖、并行跑的 job 里", () => {
    const problems: string[] = [];
    const checkIds = checkJobIds(ci);
    if (checkIds.length !== 1) problems.push(`ci.yml 里检查名为 check 的 job 应正好 1 个，实际 ${String(checkIds.length)} 个`);
    const check = ci.jobs[CHECK_ID];
    const needs = new Set(needsOf(check));
    if (needs.size < 2) problems.push(`check 的 needs 只有 ${String(needs.size)} 个 job，检查仍串在一处，没拆成并行 job`);
    for (const jobId of Object.keys(ci.jobs).filter((id) => id !== CHECK_ID && !needs.has(id))) {
      problems.push(`job ${jobId} 不在 check 的 needs 里，它失败了 check 也看不到`);
    }
    for (const [jobId, job] of Object.entries(ci.jobs).filter(([, j]) => j.uses !== undefined)) {
      problems.push(`job ${jobId} 用 uses 调可复用工作流（${job.uses ?? ""}），测试看不到里面的步骤`);
    }
    for (const step of (check?.steps ?? []).filter((s) => runsCheckInText(s.run))) {
      problems.push(`check 自己在跑检查或测试（「${step.name ?? "未命名步骤"}」），它应只做汇总`);
    }
    for (const scenario of FULL_SUITE_SCENARIOS) problems.push(...splitProblems(scenario));
    expect(problems).toEqual([]);
  });

  it("e2e 用 strategy.matrix 拆成 ≥ 3 个并行分片、1/N..N/N 一片不缺；除合进主干外，各触发下上游 job 合起来跑的测试文件与 vitest.config.ts 全部 project 一个不差", () => {
    const problems: string[] = [];
    const full = listed([]);
    if (full.error !== null) problems.push(full.error);
    const projects = new Set(full.files.map((f) => f.slice(0, f.indexOf(":"))));
    problems.push(...PROJECTS.filter((p) => !projects.has(p)).map((p) => `vitest.config.ts 里没有 project ${p}`));
    const fullFiles = new Set(full.files.map((f) => f.slice(f.indexOf(":") + 1)));
    for (const file of allTestFilesOnDisk().filter((f) => !fullFiles.has(f))) {
      problems.push(`测试文件 ${file} 不属于 vitest.config.ts 的任何 project，全量也不会跑`);
    }
    for (const scenario of FULL_SUITE_SCENARIOS) {
      problems.push(...coverageProblems(scenario, new Set(full.files)), ...e2eShardProblems(scenario));
    }
    expect(problems).toEqual([]);
  });
});

describe("#617 验收标准 2：检查不放松，check 汇总 fail-closed，ADR 0012 防改松与 #751 合并队列触发照旧", () => {
  it("check 设 if: always()：每个上游 job 的结果只要不是该触发下要求的那个（success / skipped）就照跑并判红（真跑 bash / node），全部符合才判绿（#1107 事件感知）", () => {
    const upstream = needsOf(ci.jobs[CHECK_ID]);
    const problems = upstream.length === 0 ? ["check 没有 needs，汇总不到任何上游 job"] : [];
    for (const scenario of upstream.length === 0 ? [] : SCENARIOS) {
      const required = Object.fromEntries(upstream.map((n): [string, NeedResult] => [n, requiredResult(scenario, n)]));
      const green = runGate(ci, scenario, required);
      if (!green.ran || green.red) problems.push(`${scenario}：上游结果全部符合要求时 check 没判绿（${green.trace.join("；")}）`);
      for (const [need, other] of upstream.flatMap((n) => ALL_RESULTS.filter((r) => r !== required[n]).map((r) => [n, r] as const))) {
        const gate = runGate(ci, scenario, { ...required, [need]: other });
        if (!gate.ran) problems.push(`${scenario}：上游 ${need} 为 ${other} 时 check 被跳过（跳过的必过检查会被当成通过）`);
        else if (!gate.red) problems.push(`${scenario}：上游 ${need} 为 ${other} 时 check 仍判绿（${gate.trace.length === 0 ? "没有步骤真跑" : gate.trace.join("；")}）`);
      }
    }
    expect(problems).toEqual([]);
  });

  it("原有 15 项静态检查、装依赖后钩子核对、bug 单旧代码回归核对都在 check 的上游 job 里，除合进主干外各触发下照跑、不带 continue-on-error，比较基准参数不变", () => {
    expect(FULL_SUITE_SCENARIOS.flatMap(keptChecksProblems)).toEqual([]);
  });

  it("普通 PR（mode=normal）下，每个跑检查或测试的上游 job 都先 sync-base-config --base <base_sha>，再 pnpm install --frozen-lockfile --force，之后才跑检查", () => {
    const problems: string[] = [];
    const checking = simulated("pr-normal")
      .map((run) => ({ run, calls: callsOf(run, false) }))
      .filter(({ calls }) => calls.some(isCheckCall));
    if (checking.length === 0) problems.push("普通 PR 下 check 之外没有任何 job 在跑检查或测试");
    for (const { run, calls } of checking) {
      const first = calls.findIndex(isCheckCall);
      const sync = calls.findIndex((c) => hasToken(c.call, "check-pr-guard.ts") && c.call.includes("sync-base-config"));
      const force = calls.findIndex(
        (c, i) => i > sync && c.call[0] === "pnpm" && ["install", "i"].includes(c.call[1] ?? "") && c.call.includes("--frozen-lockfile") && c.call.includes("--force"),
      );
      const firstName = calls[first]?.step.name ?? "";
      if (sync < 0 || sync > first) problems.push(`${label(run)}：跑「${firstName}」前没执行 sync-base-config`);
      else if (flagValue(calls[sync]?.call ?? [], "--base") !== SHA.prBase) problems.push(`${label(run)}：sync-base-config 的 --base 不是 PR 守卫给出的 base_sha`);
      if (force < 0 || force > first) problems.push(`${label(run)}：sync-base-config 之后、跑「${firstName}」之前没有 pnpm install --frozen-lockfile --force 重装生命周期钩子`);
    }
    expect(problems).toEqual([]);
  });

  it("ci.yml 仍在 merge_group、pull_request 和只限 main 的 push 上触发；工作流策略检查零违规，所有 action 钉死 40 位 SHA", () => {
    const triggers = extractWorkflowTriggerEvents(ci.root);
    const onMap = z.record(z.string(), z.unknown()).parse(ci.root["on"]);
    expect({ missing: ["merge_group", "pull_request", "push"].filter((e) => !triggers.includes(e)), push: onMap["push"] }).toEqual({
      missing: [],
      push: { branches: ["main"] },
    });
    expect(evaluateWorkflowFilePolicies({ path: CI_PATH, content: ci.content })).toEqual([]);
    const uses = Object.values(ci.jobs).flatMap((job) => [job.uses, ...job.steps.map((s) => s.uses)]);
    const unpinned = uses.filter((u): u is string => u !== undefined && !u.startsWith("./") && !PINNED_USES_RE.test(u.trim()));
    expect(unpinned).toEqual([]);
  });
});

describe("#617 验收标准 3：超时上限收紧回提速后的实测加余量，注释更新", () => {
  it("ci.yml 不再有 timeout-minutes: 30；每个 job 都写明数字的 timeout-minutes，并行 job ≤ 15 分钟、汇总的 check ≤ 5 分钟", () => {
    const problems = /timeout-minutes:\s*30\b/u.test(ci.content) ? ["ci.yml 里还有 timeout-minutes: 30（临时放宽值）"] : [];
    for (const [jobId, job] of Object.entries(ci.jobs)) {
      const limit = jobId === CHECK_ID ? 5 : 15;
      const minutes = job["timeout-minutes"];
      const shown = minutes === undefined ? "未写" : JSON.stringify(minutes);
      if (typeof minutes !== "number") problems.push(`job ${jobId} 没写明数字的 timeout-minutes（实际 ${shown}）`);
      else if (minutes <= 0 || minutes > limit) problems.push(`job ${jobId} 的 timeout-minutes 是 ${String(minutes)}，应在 1..${String(limit)} 分钟`);
    }
    expect(problems).toEqual([]);
  });

  it("ci.yml 注释不再留着「先设 30 分钟防卡死；提速并把上限调回去见 #617」", () => {
    expect(["先设 30 分钟防卡死", "把上限调回去见 #617"].filter((fragment) => ci.content.includes(fragment))).toEqual([]);
  });
});
