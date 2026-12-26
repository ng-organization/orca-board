import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";
import { parseJson } from "@orca-board/contract";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { formatUnknownError, runCliIfMain } from "../../quality/check-shared.ts";
import { hasVitestRun, isDocsOnlyRun, parseVitestLog } from "./slow-tests-log.ts";
import { buildReport, renderText, type JobRef, type LoggedJob, type Report, type Settings, type SkippedJob } from "./slow-tests-report.ts";

const settingsSchema = z.strictObject({
  runs: z.number().int().positive(),
  limit_ratio: z.number().positive().max(1),
  slow_factor: z.number().gt(1),
  baseline_floor_ms: z.number().positive(),
});

const runSchema = z.object({ id: z.number(), event: z.string(), conclusion: z.string().nullable() });
const jobSchema = z.object({ id: z.number(), name: z.string(), conclusion: z.string().nullable() });

interface CheckSource {
  listRuns: (page: number) => Promise<z.infer<typeof runSchema>[]>;
  listJobs: (runId: number) => Promise<z.infer<typeof jobSchema>[]>;
  jobLog: (jobId: number) => Promise<string>;
}

const execFileAsync = promisify(execFile);

async function ghApi(args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

const ghSource: CheckSource = {
  listRuns: async (page) => {
    const path = `repos/{owner}/{repo}/actions/workflows/ci.yml/runs?status=completed&per_page=100&page=${String(page)}`;
    return parseJson(await ghApi([path]), z.object({ workflow_runs: z.array(runSchema) })).workflow_runs;
  },
  listJobs: async (runId) => {
    const path = `repos/{owner}/{repo}/actions/runs/${String(runId)}/jobs?per_page=100`;
    return parseJson(await ghApi([path]), z.object({ jobs: z.array(jobSchema) })).jobs;
  },
  // https://cli.github.com/manual/gh_api
  jobLog: (jobId) => ghApi([`repos/{owner}/{repo}/actions/jobs/${String(jobId)}/logs`, "--allow-escape-sequences"]),
};

function readSettings(path: string): Settings {
  const parsed = settingsSchema.safeParse(parseToml(readFileSync(path, "utf8")));
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues.map((issue) => `键 ${issue.path.join(".")}：${issue.message}`);
  throw new Error(`配置 ${path} 无效：${problems.join("；")}`);
}

const vitestSchema = z.object({
  default: z.object({
    test: z.object({ projects: z.array(z.object({ test: z.object({ name: z.string(), testTimeout: z.unknown().optional() }) })) }),
  }),
});

async function readLimits(path: string): Promise<(project: string) => number> {
  let loaded: unknown;
  try {
    loaded = await import(pathToFileURL(path).href);
  } catch (err: unknown) {
    throw new Error(`读不了 vitest 配置 ${path}：${formatUnknownError(err)}`, { cause: err });
  }
  const { projects } = vitestSchema.parse(loaded).default.test;
  return (name) => {
    const limit = projects.find((project) => project.test.name === name)?.test.testTimeout;
    if (typeof limit !== "number" || !(limit > 0)) {
      throw new Error(`时限读不出：类别 ${name} 在 ${path} 里没有，或没写正数 testTimeout`);
    }
    return limit;
  };
}

async function* candidateRuns(source: CheckSource): AsyncGenerator<number> {
  const seen = new Set<number>();
  for (let page = 1; ; page += 1) {
    const runs = await source.listRuns(page);
    if (runs.length === 0) return;
    for (const { id, event, conclusion } of runs) {
      if (seen.has(id) || event === "push" || (conclusion !== "success" && conclusion !== "failure")) continue;
      seen.add(id);
      yield id;
    }
  }
}

const SHARD_SUFFIX = / \((\d+)\)$/u;

interface ReadJob {
  readonly docsOnly: boolean;
  readonly job: LoggedJob | SkippedJob;
}

function notRunReason(name: string, conclusion: string, docsOnly: boolean): string | null {
  if (conclusion === "failure") return "任务失败，日志里没有 vitest 开跑那行（测试没起来）";
  const shard = Number(SHARD_SUFFIX.exec(name)?.[1] ?? 1);
  return docsOnly && shard > 1 ? "纯文档的改动，只有第 1 片跑测试，这一片本来就不跑" : null;
}

async function readJob(source: CheckSource, ref: JobRef, conclusion: string): Promise<ReadJob> {
  try {
    const log = await source.jobLog(ref.jobId);
    const docsOnly = isDocsOnlyRun(log);
    const reason = hasVitestRun(log) ? null : notRunReason(ref.name, conclusion, docsOnly);
    return { docsOnly, job: reason === null ? { ...ref, files: parseVitestLog(log) } : { ...ref, reason } };
  } catch (err: unknown) {
    throw new Error(`任务 ${String(ref.jobId)}（运行 ${String(ref.runId)}，${ref.name}）：${formatUnknownError(err)}`, { cause: err });
  }
}

async function readRun(source: CheckSource, runId: number): Promise<ReadJob[]> {
  const jobs = await source.listJobs(runId);
  const wanted = jobs
    .filter((job) => job.name.startsWith("test-") && (job.conclusion === "success" || job.conclusion === "failure"))
    .toSorted((a, b) => a.id - b.id);
  return Promise.all(wanted.map((job) => readJob(source, { runId, jobId: job.id, name: job.name }, job.conclusion ?? "")));
}

async function collect(source: CheckSource, wantedRuns: number): Promise<{ runsUsed: number[]; jobs: LoggedJob[]; skippedJobs: SkippedJob[] }> {
  const runsUsed: number[] = [];
  const jobs: LoggedJob[] = [];
  const skippedJobs: SkippedJob[] = [];
  for await (const runId of candidateRuns(source)) {
    const read = await readRun(source, runId);
    const logged = read.flatMap(({ job }) => ("files" in job ? [job] : []));
    skippedJobs.push(...read.flatMap(({ job }) => ("reason" in job ? [job] : [])));
    jobs.push(...logged);
    if (logged.length > 0 && !read.some((entry) => entry.docsOnly)) runsUsed.push(runId);
    if (runsUsed.length >= wantedRuns) break;
  }
  if (runsUsed.length === 0) throw new Error("一遍跑过全套测试的检查运行都没有");
  return { runsUsed, jobs, skippedJobs };
}

interface Io {
  readonly source?: CheckSource;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

async function produce(argv: readonly string[], source: CheckSource): Promise<string> {
  const { values } = parseArgs({
    args: [...argv],
    options: { json: { type: "boolean" }, config: { type: "string" }, "vitest-config": { type: "string" } },
  });
  const settings = readSettings(resolve(values.config ?? join(import.meta.dirname, "slow-tests.toml")));
  const limits = await readLimits(resolve(values["vitest-config"] ?? join(import.meta.dirname, "../../../vitest.config.ts")));
  const report: Report = buildReport({ ...(await collect(source, settings.runs)), limits, settings });
  return values.json === true ? `${JSON.stringify(report, null, 2)}\n` : renderText(report, settings);
}

export async function main(argv: readonly string[], io: Io): Promise<number> {
  try {
    io.stdout(await produce(argv, io.source ?? ghSource));
    return 0;
  } catch (err: unknown) {
    io.stderr(`慢测试清单生成失败：${formatUnknownError(err)}\n`);
    return 1;
  }
}

runCliIfMain(import.meta.url, "慢测试清单", async () => {
  process.exitCode = await main(process.argv.slice(2), {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
});
