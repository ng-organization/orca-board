import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { compareCodeUnitOrder, formatUnknownError, runCliIfMain } from "../../quality/check-shared.ts";
import { E2E_SHARD_DURATIONS_PATH, type E2eShardDurationsFile } from "./e2e-duration-sequencer.ts";
import { parseVitestLog } from "./slow-tests-log.ts";

const jobSchema = z.object({ id: z.number(), name: z.string(), conclusion: z.string().nullable() });
const jobsResponseSchema = z.object({ jobs: z.array(jobSchema) });

const execFileAsync = promisify(execFile);

const HELP_TEXT = `用法：
  node tools/testing/test-concurrency/update-e2e-shard-durations.ts --run <id> [--out <path>]

选项：
  --run <id>     必填，GitHub Actions merge_group 运行 ID（正整数）
  --out <path>   可选，输出文件路径（默认：tools/testing/test-concurrency/e2e-shard-durations.json）
  --help         显示此帮助并退出

示例（按 merge_group run ID 重新生成）：
  node tools/testing/test-concurrency/update-e2e-shard-durations.ts --run 51952431474
`;

function parseRunId(raw: string): number {
  if (!/^\d+$/u.test(raw)) {
    throw new Error(`非法 --run 参数：${raw}（必须是正整数）`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`非法 --run 参数：${raw}（必须是正整数）`);
  }
  return value;
}

async function ghApi(args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("gh", ["api", ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return stdout;
}

async function fetchE2eJobLogs(runId: number): Promise<string[]> {
  const jobsPath = `repos/{owner}/{repo}/actions/runs/${String(runId)}/jobs?per_page=100`;
  const { jobs } = parseJson(await ghApi([jobsPath]), jobsResponseSchema);
  const e2eJobs = jobs
    .filter((job) => job.name.startsWith("test-e2e") && (job.conclusion === "success" || job.conclusion === "failure"))
    .toSorted((a, b) => a.id - b.id);
  if (e2eJobs.length === 0) {
    throw new Error(`运行 ${String(runId)} 中没有已完成的 test-e2e 任务`);
  }
  return Promise.all(
    e2eJobs.map((job) =>
      ghApi([`repos/{owner}/{repo}/actions/jobs/${String(job.id)}/logs`, "--allow-escape-sequences"]),
    ),
  );
}

function writeFileAtomically(targetPath: string, content: string): void {
  const tmpPath = join(dirname(targetPath), `.${basename(targetPath)}.${String(process.pid)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, targetPath);
  } catch (err: unknown) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export function buildE2eShardDurationsFromLogs(runId: number, jobLogs: readonly string[]): E2eShardDurationsFile {
  if (!Number.isInteger(runId) || runId <= 0) {
    throw new Error(`非法 runId：${String(runId)}（必须是正整数）`);
  }

  const collected = new Map<string, number>();
  for (const log of jobLogs) {
    const files = parseVitestLog(log);
    for (const entry of files) {
      if (entry.project === "e2e" && entry.ms !== null) {
        collected.set(entry.file, entry.ms);
      }
    }
  }

  if (collected.size === 0) {
    throw new Error("日志中没有可记录用时的 e2e 测试文件");
  }

  const sortedEntries = [...collected.entries()].toSorted(([a], [b]) => compareCodeUnitOrder(a, b));
  return {
    runId,
    durationsMs: Object.fromEntries(sortedEntries),
  };
}

async function run(argv: readonly string[]): Promise<number> {
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        help: { type: "boolean" },
        run: { type: "string" },
        out: { type: "string" },
      },
    });
    if (values.help === true) {
      process.stdout.write(HELP_TEXT);
      return 0;
    }
    if (values.run === undefined) {
      throw new Error("缺少必填参数 --run <id>");
    }
    const runId = parseRunId(values.run);
    const outPath = resolve(values.out ?? E2E_SHARD_DURATIONS_PATH);
    const logs = await fetchE2eJobLogs(runId);
    const durationsFile = buildE2eShardDurationsFromLogs(runId, logs);
    writeFileAtomically(outPath, `${JSON.stringify(durationsFile, null, 2)}\n`);
    return 0;
  } catch (err: unknown) {
    process.stderr.write(`更新 e2e 分片用时表失败：${formatUnknownError(err)}\n`);
    return 1;
  }
}

runCliIfMain(import.meta.url, "e2e 分片用时表生成", async () => {
  process.exitCode = await run(process.argv.slice(2));
});
