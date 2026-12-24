// #1679 验收测试：经真命令跑 slow-tests.ts，取数用 PATH 上的假 gh，时限读仓库真实的 vitest.config.ts。
// 接口和取法写在 slow-tests.acceptance.test.ts 头部。
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseJson } from "@orca-board/contract";
import { afterEach, beforeEach, expect, it } from "vitest";
import { z } from "zod";
import { fakeConfigs, job, run, type FakeConfigs, type FakeRun } from "./slow-tests.acceptance-helper.ts";

const PROGRAM = join(import.meta.dirname, "slow-tests.ts");

let configs: FakeConfigs;

beforeEach(() => {
  configs = fakeConfigs();
});

afterEach(() => {
  configs.dispose();
});

/** 只认接口里写的那三种网址；取日志不带 --allow-escape-sequences 时照真 gh 那样拒绝。 */
function writeFakeGh(runs: readonly FakeRun[], options: { brokenLogs?: boolean } = {}): string {
  const bin = join(configs.dir, "bin");
  mkdirSync(bin, { recursive: true });
  const data = (name: string, text: string): void => {
    writeFileSync(join(configs.dir, name), text, "utf8");
  };
  data("runs.json", JSON.stringify({ workflow_runs: runs.map(({ id, event, conclusion }) => ({ id, event, conclusion })) }));
  for (const entry of runs) {
    data(`jobs-${String(entry.id)}.json`, JSON.stringify({ jobs: entry.jobs.map(({ id, name, conclusion }) => ({ id, name, conclusion })) }));
    if (options.brokenLogs !== true) for (const item of entry.jobs) data(`log-${String(item.id)}.txt`, item.log);
  }
  const script = `#!/bin/sh
[ "$1" = "--version" ] && { echo "gh version 2.103.2 (test)"; exit 0; }
[ "$1" = "api" ] || { echo "假 gh 只认 api" >&2; exit 2; }
path=""; allow=0
for arg in "$@"; do
  case "$arg" in
    --allow-escape-sequences) allow=1 ;;
    *repos/*) path="$arg" ;;
  esac
done
data='${configs.dir}'
case "$path" in
  *"repos/{owner}/{repo}/actions/workflows/ci.yml/runs"*)
    case "$path" in
      *[?\\&]page=1 | *[?\\&]page=1\\&*) cat "$data/runs.json" ;;
      *[?\\&]page=*) echo '{"workflow_runs":[]}' ;;
      *) cat "$data/runs.json" ;;
    esac ;;
  *"repos/{owner}/{repo}/actions/runs/"*"/jobs"*)
    id=\${path#*actions/runs/}; cat "$data/jobs-\${id%%/*}.json" ;;
  *"repos/{owner}/{repo}/actions/jobs/"*"/logs")
    [ "$allow" = 1 ] || { echo "the response contains terminal escape sequences" >&2; exit 1; }
    id=\${path#*actions/jobs/}
    [ -f "$data/log-\${id%%/*}.txt" ] || { echo "gh: Not Found (HTTP 404)" >&2; exit 1; }
    cat "$data/log-\${id%%/*}.txt" ;;
  *) echo "假 gh 不认得：$path" >&2; exit 2 ;;
esac
`;
  const gh = join(bin, "gh");
  writeFileSync(gh, script, "utf8");
  chmodSync(gh, 0o755);
  return bin;
}

function runProgram(bin: string): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(process.execPath, [PROGRAM, "--json", "--config", configs.settings()], {
    cwd: join(import.meta.dirname, "../../.."),
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}` },
  });
}

const configSchema = z.object({
  test: z.object({ projects: z.array(z.object({ test: z.object({ name: z.string(), testTimeout: z.number() }) })) }),
});

const reportSchema = z.object({
  runsUsed: z.array(z.number()),
  slowTests: z.array(z.object({ test: z.string(), limitMs: z.number(), slowMaxMs: z.number() })),
});

// 运行时载入：tools/ 里不准静态引根上的配置（依赖检查）。
async function unitTimeout(): Promise<number> {
  const loaded: unknown = await import(pathToFileURL(join(import.meta.dirname, "../../../vitest.config.ts")).href);
  const { projects } = z.object({ default: configSchema }).parse(loaded).default.test;
  return projects.find((project) => project.test.name === "unit")?.test.testTimeout ?? Number.NaN;
}

function sampleRuns(testMs: number): FakeRun[] {
  return [1.0, 1.5].map((speed) =>
    run([
      job({
        project: "unit",
        speed,
        files: [{ file: "packages/sample/src/slow.test.ts", baseMs: 2000, tests: [{ name: "贴线的那条", ms: testMs }] }],
      }),
    ]),
  );
}

it("经 gh 取运行、任务和日志，时限按仓库的 vitest.config.ts，清单打到标准输出", async () => {
  const limit = await unitTimeout();
  const runs = sampleRuns(limit - 1);

  const result = runProgram(writeFakeGh(runs));

  expect(result.stderr).toBe("");
  expect(result.status).toBe(0);
  const report = parseJson(result.stdout, reportSchema);
  expect(report.runsUsed).toEqual(runs.map((entry) => entry.id));
  expect(report.slowTests.map((entry) => [entry.test, entry.limitMs, entry.slowMaxMs])).toEqual([["贴线的那条", limit, limit - 1]]);
});

it("gh 取日志失败时退出码非 0、把 gh 的原话带出来，不打半份清单", async () => {
  const result = runProgram(writeFakeGh(sampleRuns((await unitTimeout()) - 1), { brokenLogs: true }));

  expect(result.status).not.toBe(0);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain("HTTP 404");
});
