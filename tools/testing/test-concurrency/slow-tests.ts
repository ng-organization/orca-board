// 从最近几遍检查的日志里取每条测试的用时，按机器快慢分开，列出慢机器上贴着时限的（#1679）。只读。
// 命令：node tools/testing/test-concurrency/slow-tests.ts [--json] [--config <toml>] [--vitest-config <文件>]
// 接口、取法、分档办法见 slow-tests.acceptance.test.ts 头部；要调的数在 slow-tests.toml。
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
  /** ci.yml 的运行，从新到旧；空数组 = 没有更多。 */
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
  // 日志带颜色码，不带这个开关 gh 拒绝打印。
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

/** 每一类的单条时限，只从 vitest 配置读。 */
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

/** 从新到旧逐遍给出运行号，翻页到空页为止。 */
async function* candidateRuns(source: CheckSource): AsyncGenerator<number> {
  // 翻页时有新运行完成，后面的整体下移，同一遍会出现两次。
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

/** 分片号在任务名末尾的括号里；没分片的任务算第 1 片。 */
const SHARD_SUFFIX = / \((\d+)\)$/u;

interface ReadJob {
  readonly docsOnly: boolean;
  readonly job: LoggedJob | SkippedJob;
}

/** 没跑 vitest 也说得通的原因；说不通返回 null，交给解析去报错。 */
function notRunReason(name: string, conclusion: string, docsOnly: boolean): string | null {
  if (conclusion === "failure") return "任务失败，日志里没有 vitest 开跑那行（测试没起来）";
  // 照 ci.yml：纯文档的改动只有第 1 片跑读文档的测试。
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
    // 纯文档的那一遍只跑了几份测试，算进要凑的遍数慢测试会漏；量到的用时照收。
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

/** 返回退出码。整份报告算完才写标准输出，出任何错都只写标准错误。 */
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
