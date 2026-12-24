// 把认出的用时分快慢机器、挑出贴线的、写成给人看的文字（#1679）。纯计算，不读写任何东西。
import type { LoggedFile } from "./slow-tests-log.ts";

export interface Settings {
  readonly runs: number;
  readonly limit_ratio: number;
  readonly slow_factor: number;
  readonly baseline_floor_ms: number;
}

export interface JobRef {
  readonly runId: number;
  readonly jobId: number;
  readonly name: string;
}

export interface LoggedJob extends JobRef {
  readonly files: readonly LoggedFile[];
}

export interface SkippedJob extends JobRef {
  readonly reason: string;
}

interface TieredJob extends JobRef {
  readonly factor: number;
  readonly tier: "slow" | "fast";
}

interface SlowTest {
  readonly project: string;
  readonly file: string;
  readonly test: string;
  readonly limitMs: number;
  readonly slowMaxMs: number;
  readonly slowSamples: number;
  readonly overSamples: number;
  readonly fastMaxMs: number | null;
}

export interface Report {
  readonly runsUsed: readonly number[];
  readonly jobs: readonly TieredJob[];
  readonly skippedJobs: readonly SkippedJob[];
  readonly slowTests: readonly SlowTest[];
}

interface Samples {
  readonly project: string;
  readonly file: string;
  readonly test: string;
  readonly slow: number[];
  readonly fast: number[];
}

const fileKey = (entry: LoggedFile): string => JSON.stringify([entry.project, entry.file]);

/** 每个文件的基准：它在全部任务里的用时排序后靠下四分位那个。 */
function baselines(jobs: readonly LoggedJob[]): Map<string, number> {
  const seen = new Map<string, number[]>();
  for (const entry of jobs.flatMap((job) => job.files)) {
    if (entry.ms === null) continue;
    const list = seen.get(fileKey(entry)) ?? [];
    list.push(entry.ms);
    seen.set(fileKey(entry), list);
  }
  return new Map(
    [...seen].map(([key, list]) => {
      const sorted = list.toSorted((a, b) => a - b);
      return [key, sorted[Math.floor(0.25 * (sorted.length - 1))] ?? 0];
    }),
  );
}

function median(values: readonly number[]): number {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = (sorted.length - 1) / 2;
  return ((sorted[Math.floor(middle)] ?? 0) + (sorted[Math.ceil(middle)] ?? 0)) / 2;
}

function tierJob(job: LoggedJob, base: ReadonlyMap<string, number>, settings: Settings): TieredJob {
  const ratios = job.files.flatMap((entry) => {
    const floor = base.get(fileKey(entry)) ?? 0;
    return entry.ms !== null && floor >= settings.baseline_floor_ms ? [entry.ms / floor] : [];
  });
  if (ratios.length === 0) {
    throw new Error(
      `任务 ${String(job.jobId)}（${job.name}）没有一个基准用时 ≥ ${String(settings.baseline_floor_ms)}ms 的文件，认不出快慢`,
    );
  }
  const factor = Math.round(median(ratios) * 100) / 100;
  const { runId, jobId, name } = job;
  return { runId, jobId, name, factor, tier: factor >= settings.slow_factor ? "slow" : "fast" };
}

function collectSamples(jobs: readonly LoggedJob[], tiers: readonly TieredJob[]): Samples[] {
  const slowJobs = new Set(tiers.filter((job) => job.tier === "slow").map((job) => job.jobId));
  const byTest = new Map<string, Samples>();
  for (const job of jobs) {
    for (const { project, file, tests } of job.files) {
      for (const { test, ms } of tests) {
        const key = JSON.stringify([project, file, test]);
        const samples = byTest.get(key) ?? { project, file, test, slow: [], fast: [] };
        byTest.set(key, samples);
        (slowJobs.has(job.jobId) ? samples.slow : samples.fast).push(ms);
      }
    }
  }
  return [...byTest.values()];
}

function codeUnitOrder(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function closestFirst(a: SlowTest, b: SlowTest): number {
  const closer = b.slowMaxMs / b.limitMs - a.slowMaxMs / a.limitMs;
  if (closer !== 0) return closer;
  return codeUnitOrder(JSON.stringify([a.project, a.file, a.test]), JSON.stringify([b.project, b.file, b.test]));
}

function slowTest(samples: Samples, limitMs: number, settings: Settings): SlowTest[] {
  const line = limitMs * settings.limit_ratio;
  const slowMaxMs = samples.slow.reduce((max, ms) => Math.max(max, ms), 0);
  if (slowMaxMs <= line) return [];
  const { project, file, test, slow, fast } = samples;
  return [
    {
      project,
      file,
      test,
      limitMs,
      slowMaxMs,
      slowSamples: slow.length,
      overSamples: slow.filter((ms) => ms > line).length,
      fastMaxMs: fast.length === 0 ? null : fast.reduce((max, ms) => Math.max(max, ms), 0),
    },
  ];
}

export function buildReport(input: {
  readonly runsUsed: readonly number[];
  readonly jobs: readonly LoggedJob[];
  readonly skippedJobs: readonly SkippedJob[];
  readonly limits: (project: string) => number;
  readonly settings: Settings;
}): Report {
  const { runsUsed, jobs, skippedJobs, limits, settings } = input;
  const base = baselines(jobs);
  const tiers = jobs.map((job) => tierJob(job, base, settings));
  if (!tiers.some((job) => job.tier === "slow")) {
    throw new Error(
      `分不出慢机器：${String(tiers.length)} 个任务的倍数都不到 slow_factor = ${String(settings.slow_factor)}，不能当成没有慢测试`,
    );
  }
  const projects = new Set(jobs.flatMap((job) => job.files.map((entry) => entry.project)));
  const limitOf = new Map([...projects].toSorted(codeUnitOrder).map((name) => [name, limits(name)]));
  const slowTests = collectSamples(jobs, tiers)
    .flatMap((samples) => slowTest(samples, limitOf.get(samples.project) ?? limits(samples.project), settings))
    .toSorted(closestFirst);
  return { runsUsed, jobs: tiers, skippedJobs, slowTests };
}

export function renderText(report: Report, settings: Settings): string {
  const slowJobs = report.jobs.filter((job) => job.tier === "slow").length;
  const percent = `${String(Math.round(settings.limit_ratio * 100))}%`;
  const lines = [
    `取了 ${String(report.runsUsed.length)} 遍检查：慢机器任务 ${String(slowJobs)} 个、快机器任务 ${String(report.jobs.length - slowJobs)} 个。`,
    ...report.skippedJobs.map((job) => `跳过任务 ${String(job.jobId)}（${job.name}）：${job.reason}`),
    report.slowTests.length === 0
      ? `没有慢机器上用时超过时限 ${percent} 的测试。`
      : `慢机器上用时超过时限 ${percent} 的 ${String(report.slowTests.length)} 条，贴得近的在前：`,
    ...report.slowTests.map(
      (entry) =>
        `${String(entry.slowMaxMs)}ms / ${String(entry.limitMs)}ms  ${entry.project}  ${entry.file}  ${entry.test}  ` +
        `（慢机器过线 ${String(entry.overSamples)}/${String(entry.slowSamples)} 次，快机器最长 ${entry.fastMaxMs === null ? "没量到" : `${String(entry.fastMaxMs)}ms`}）`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}
