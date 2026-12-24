// 验收预写：单元测试、集成测试各拆成 2 片并行跑，写法同 test-e2e 的分片。
// 只读真仓库的 ci.yml，按行为核：模拟各触发下每一片实际调的命令，跑到哪些文件用仓库自己的 vitest list 算。
// 约定：任务名仍是 test-unit / test-integration，分片用 strategy.matrix 加 vitest 的 --shard i/2。
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { loadCi, needsOf, type ScenarioName } from "../testing/fixtures/ci-workflow-scenario.e2e-helper.ts";
import {
  callsOf,
  label,
  looseningFlags,
  vitestListFiles,
  vitestRunsOf,
  type ListedFiles,
} from "../testing/fixtures/ci-workflow-calls.e2e-helper.ts";
import {
  checkJobIds,
  runGate,
  simulateWorkflow,
  type JobRun,
  type NeedResult,
} from "../testing/fixtures/ci-workflow-jobs.e2e-helper.ts";
import { requiredResult } from "../testing/fixtures/ci-workflow-plan.e2e-helper.ts";

const SPLIT_JOBS = [
  { jobId: "test-unit", project: "unit" },
  { jobId: "test-integration", project: "integration" },
] as const;
const SHARD_NUMBERS = [1, 2] as const;
const SHARDS = SHARD_NUMBERS.length;
/** 合并和放行看的三种触发；草稿 PR 也跑单元和集成测试。 */
const GATED_SCENARIOS = ["pr-normal", "pr-check-adjustment", "merge-group"] as const;
const TESTING_SCENARIOS: readonly ScenarioName[] = [...GATED_SCENARIOS, "pr-draft"];

const ci = loadCi();
const CHECK_ID = checkJobIds(ci)[0] ?? "check";
const listings = new Map<string, ListedFiles>();

function listed(args: readonly string[]): ListedFiles {
  const key = JSON.stringify(args);
  const hit = listings.get(key) ?? vitestListFiles(args);
  listings.set(key, hit);
  return hit;
}

const activeRuns = (runs: readonly JobRun[], jobId: string): readonly JobRun[] =>
  runs.filter((run) => run.jobId === jobId && run.active);

const vitestArgsOf = (run: JobRun): readonly (readonly string[])[] => callsOf(run, true).flatMap(vitestRunsOf);

function isRed(run: JobRun): boolean {
  return !run.continueOnError && run.steps.some((s) => s.active && !s.continueOnError && s.exitCode !== 0);
}

/** 一个任务在一种触发下各片合起来跑的文件，跟不分片时的全部文件比。 */
function coverageProblems(scenario: ScenarioName, jobId: string, project: string): readonly string[] {
  const full = listed(["--project", project]);
  const runs = activeRuns(simulateWorkflow(ci, scenario), jobId);
  const problems = runs.length === SHARDS ? [] : [`${scenario}：${jobId} 应分 ${String(SHARDS)} 片，实际 ${String(runs.length)} 片`];
  const covered: string[] = [];
  for (const run of runs) {
    const args = vitestArgsOf(run);
    const results = args.map(listed);
    const files = results.flatMap((r) => r.files);
    if (files.length === 0) problems.push(`${scenario}：${label(run)} 一个测试文件都没跑`);
    problems.push(...results.flatMap((r) => (r.error === null ? [] : [`${scenario}：${r.error}`])));
    problems.push(...args.flatMap(looseningFlags).map((flag) => `${scenario}：${label(run)} 带了放松测试的参数 ${flag}`));
    covered.push(...files);
  }
  const unique = new Set(covered);
  const missing = full.files.filter((f) => !unique.has(f));
  const extra = [...unique].filter((f) => !full.files.includes(f));
  if (full.files.length === 0) problems.push(`${project} 不分片时列不出任何文件：${full.error ?? ""}`);
  if (covered.length !== unique.size) problems.push(`${scenario}：${jobId} 有 ${String(covered.length - unique.size)} 个文件被重复跑`);
  if (missing.length > 0) problems.push(`${scenario}：${jobId} 漏跑 ${String(missing.length)} 个文件，例如 ${missing.slice(0, 3).join("、")}`);
  if (extra.length > 0) problems.push(`${scenario}：${jobId} 多跑了别的文件，例如 ${extra.slice(0, 3).join("、")}`);
  return problems;
}

const StrategySchema = z.object({
  matrix: z.unknown().optional(),
  "fail-fast": z.unknown().optional(),
  "max-parallel": z.number().optional(),
});
const RawJobsSchema = z.object({
  jobs: z.record(z.string(), z.object({ strategy: StrategySchema.optional(), "timeout-minutes": z.unknown().optional() })),
});

describe("要求 1：两片加起来等于不分片时的全部文件，一份不漏也不重复", () => {
  it.each(SPLIT_JOBS)("$jobId 分 2 片，两片不重叠、合起来正好是 $project 的全部文件（少跑一片必红）", ({ jobId, project }) => {
    expect(TESTING_SCENARIOS.flatMap((scenario) => coverageProblems(scenario, jobId, project))).toEqual([]);
  });

  it.each(SPLIT_JOBS)("$jobId 跟 test-e2e 同一种分片写法：矩阵、fail-fast 相同、两片同时跑，时限仍是 10 分钟", ({ jobId }) => {
    const { jobs } = RawJobsSchema.parse(ci.root);
    const strategy = jobs[jobId]?.strategy;
    expect({
      hasMatrix: strategy?.matrix !== undefined,
      failFast: strategy?.["fail-fast"],
      parallel: (strategy?.["max-parallel"] ?? SHARDS) >= SHARDS,
      timeout: jobs[jobId]?.["timeout-minutes"],
    }).toEqual({ hasMatrix: true, failFast: jobs["test-e2e"]?.strategy?.["fail-fast"], parallel: true, timeout: 10 });
  });
});

const LIST_SCRIPT = "tools/testing/runner-isolation/doc-reading-tests.ts";
const DOC_FILE: Readonly<Record<string, string>> = {
  unit: "tools/sample/reads-docs.test.ts",
  integration: "tools/sample/reads-docs.integration.test.ts",
};
const DOC_REPLIES = Object.entries(DOC_FILE).map(([project, file]) => ({
  when: `${LIST_SCRIPT} --project ${project}`,
  stdout: `${file}\n`,
  exitCode: 0,
}));

/** 纯文档时一片的样子：判范围之后还跑了哪些步骤、把哪些文件交给了 vitest、带没带分片、红没红。 */
function lightShard(run: JobRun): { readonly stepsAfterScope: number; readonly files: readonly string[]; readonly sharded: boolean; readonly red: boolean } {
  const scopeAt = run.steps.findIndex((s) => s.id === "scope" && s.active);
  const args = vitestArgsOf(run).flat();
  return {
    stepsAfterScope: scopeAt < 0 ? -1 : run.steps.filter((s) => s.active && s.index > scopeAt).length,
    files: args.filter((a) => a.endsWith(".test.ts")),
    sharded: args.some((a) => a === "--shard" || a.startsWith("--shard=")),
    red: isRed(run),
  };
}

describe("要求 2：纯文档改动走轻量检查，两片里只有一片干活", () => {
  it.each(SPLIT_JOBS)("$jobId 纯文档时一片跑全部读文档的测试（不分片），另一片判完范围就结束（两片都空跑必红）", ({ jobId, project }) => {
    for (const scenario of GATED_SCENARIOS) {
      const runs = activeRuns(simulateWorkflow(ci, scenario, { scopeOutput: "docs", replies: DOC_REPLIES }), jobId);
      const shards = runs.map(lightShard);
      const idle = shards.filter((s) => s.files.length === 0);
      const working = shards.filter((s) => s.files.length > 0);
      expect({ scenario, shards: runs.length, idle, working: working.map(({ files, sharded, red }) => ({ files, sharded, red })) }).toEqual({
        scenario,
        shards: SHARDS,
        idle: [{ stepsAfterScope: 0, files: [], sharded: false, red: false }],
        working: [{ files: [DOC_FILE[project]], sharded: false, red: false }],
      });
    }
  });
});

/** 只让第 n 片的测试命令失败。 */
const failShard = (n: number) =>
  [`--shard=${String(n)}/${String(SHARDS)}`, `--shard ${String(n)}/${String(SHARDS)}`].map((when) => ({ when, stdout: "", exitCode: 1 }));

describe("要求 3：两片都过 check 才过", () => {
  it.each(SPLIT_JOBS)("$jobId 任何一片测试失败，这一片就红、check 不绿（一片红了 check 还绿必红）", ({ jobId }) => {
    for (const scenario of GATED_SCENARIOS) {
      for (const shard of SHARD_NUMBERS) {
        const runs = activeRuns(simulateWorkflow(ci, scenario, { replies: failShard(shard) }), jobId);
        expect({ scenario, shard, shards: runs.length, red: runs.filter(isRed).length }).toEqual({ scenario, shard, shards: SHARDS, red: 1 });
      }
      // 矩阵任务的结果由各片汇总：有一片红、被取消，整项就不是 success。
      const required = Object.fromEntries(needsOf(ci.jobs[CHECK_ID]).map((n): [string, NeedResult] => [n, requiredResult(scenario, n)]));
      expect(runGate(ci, scenario, required).red).toBe(false);
      for (const bad of ["failure", "cancelled", "skipped"] as const) {
        const gate = runGate(ci, scenario, { ...required, [jobId]: bad });
        expect({ scenario, bad, ran: gate.ran, red: gate.red }).toEqual({ scenario, bad, ran: true, red: true });
      }
    }
  });
});
