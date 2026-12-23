import { existsSync, mkdtempSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseJson } from "@orca-board/contract";
import { runJscpd } from "jscpd";
import { z } from "zod";
import { runCliIfMain } from "./check-shared.ts";
import {
  explainDupCeiling, refuseMeasurement, resolveDupCeiling, type DupCeilingInputs, type DupMeasurement,
} from "./dup-ceiling/dup-ceiling.ts";
import { readLowestRecord } from "./dup-ceiling/lowest-record.ts";

export type { DupMeasurement };

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SCAN_TARGETS = ["apps", "packages", "tools"] as const;
const TESTS_CONFIG_PATH = "tools/quality/jscpd-tests.json";
const REPORT_FILE = "jscpd-report.json";

const ReportSchema = z.object({
  statistics: z.object({ total: z.object({ percentage: z.number(), sources: z.number() }) }),
});
const TestsConfigSchema = z.object({ threshold: z.number() });

interface DupGate {
  readonly label: string;
  readonly configPath: string;
}

export interface DupRunnerResult {
  readonly status: number | null;
  readonly error?: Error | undefined;
  readonly measurement?: DupMeasurement | undefined;
}

export type DupRunner = (args: readonly string[], cwd: string) => DupRunnerResult;

export interface DupCheckIO {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

interface DupGateContext {
  readonly cwd: string;
  readonly runner: DupRunner;
  readonly io: DupCheckIO;
  readonly readCeilingInputs: (cwd: string) => Promise<DupCeilingInputs>;
}

interface DupCheckSummary {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly failedGates: readonly string[];
}

export const DUP_GATES: readonly DupGate[] = [
  { label: "非测试代码", configPath: "tools/quality/jscpd.json" },
  { label: "测试文件", configPath: TESTS_CONFIG_PATH },
];

const gateArgs = (configPath: string): readonly string[] => ["--config", configPath, ...SCAN_TARGETS];

function runPlainJscpd(args: readonly string[], cwd: string): DupRunnerResult {
  // 主干工作流里的令牌能写仓库，量重复用不着，不带给第三方程序。
  const result = runJscpd(args, { cwd, stdio: "inherit", env: { ...process.env, GITHUB_TOKEN: undefined } });
  return { status: result.status, error: result.error };
}

/** 控制台那份照旧印，另要一份 JSON 报告取没取整的重复率。超过阈值退出码是 1，报告照样有。 */
function runMeasuredJscpd(args: readonly string[], cwd: string): DupRunnerResult {
  const outDir = mkdtempSync(join(tmpdir(), "orca-check-dup-"));
  const reportPath = join(outDir, REPORT_FILE);
  try {
    const result = runPlainJscpd([...args, "--reporters", "console,json", "--output", outDir], cwd);
    if (!existsSync(reportPath)) return result;
    const { percentage, sources } = parseJson(readFileSync(reportPath, "utf8"), ReportSchema).statistics.total;
    return { ...result, measurement: { percentage, sources } };
  } finally {
    rmSync(reportPath, { force: true });
    rmdirSync(outDir);
  }
}

/** 用测试文件那道的配置量一遍，不判过没过。 */
export function measureTestDup(cwd: string): DupRunnerResult {
  return runMeasuredJscpd(gateArgs(TESTS_CONFIG_PATH), cwd);
}

function defaultRunJscpd(args: readonly string[], cwd: string): DupRunnerResult {
  return args.includes(TESTS_CONFIG_PATH) ? runMeasuredJscpd(args, cwd) : runPlainJscpd(args, cwd);
}

async function defaultReadCeilingInputs(cwd: string): Promise<DupCeilingInputs> {
  const config = parseJson(await readFile(join(cwd, TESTS_CONFIG_PATH), "utf8"), TestsConfigSchema);
  return { fileThreshold: config.threshold, lowest: await readLowestRecord({ cwd }) };
}

const DEFAULT_IO: DupCheckIO = {
  writeStdout: (text) => {
    process.stdout.write(text);
  },
  writeStderr: (text) => {
    process.stderr.write(text);
  },
};

/** 返回 null 是没超上限，否则是超了以后要写明的话。 */
function judgeCeiling(measurement: DupMeasurement, inputs: DupCeilingInputs, io: DupCheckIO): string | null {
  if (!inputs.lowest.ok) {
    io.writeStdout(`[check:dup] 没读到主干最低实测的记录，上限用文件里的数。原因：${inputs.lowest.reason}\n`);
  }
  const summary = `实测 ${String(measurement.percentage)}%，${explainDupCeiling(inputs)}`;
  if (measurement.percentage <= resolveDupCeiling(inputs)) {
    io.writeStdout(`[check:dup] ${summary}。\n`);
    return null;
  }
  return `${summary}。工作目录要是落后主干，先跟上主干再跑；跟上了还超，就把这次多加的重复消掉。`;
}

async function runDupGate(gate: DupGate, context: DupGateContext): Promise<boolean> {
  const { cwd, runner, io, readCeilingInputs } = context;
  const gateName = `${gate.label}（${gate.configPath}）`;
  io.writeStdout(`\n[check:dup] 开始检查：${gateName}\n`);
  const result = runner(gateArgs(gate.configPath), cwd);
  if (result.error !== undefined) {
    io.writeStderr(`[check:dup] ${gateName}启动失败：${result.error.message}\n`);
    return false;
  }
  const status = result.status ?? 1;
  const hasCeiling = gate.configPath === TESTS_CONFIG_PATH;
  const overCeiling = hasCeiling && result.measurement !== undefined
    ? judgeCeiling(result.measurement, await readCeilingInputs(cwd), io)
    : null;
  if (status !== 0) {
    io.writeStderr(`[check:dup] ${gateName}未通过（退出码 ${String(status)}）。${overCeiling ?? ""}\n`);
    return false;
  }
  const unusable = result.measurement === undefined ? "jscpd 没给出重复率" : refuseMeasurement(result.measurement);
  if (hasCeiling && unusable !== null) {
    io.writeStderr(`[check:dup] ${gateName}未通过：${unusable}，不能当成通过。\n`);
    return false;
  }
  if (overCeiling !== null) {
    io.writeStderr(`[check:dup] ${gateName}未通过：${overCeiling}\n`);
    return false;
  }
  io.writeStdout(`[check:dup] ${gateName}通过。\n`);
  return true;
}

export async function runDupChecks(options?: {
  readonly cwd?: string;
  readonly runner?: DupRunner;
  readonly io?: DupCheckIO;
  readonly readCeilingInputs?: (cwd: string) => Promise<DupCeilingInputs>;
}): Promise<DupCheckSummary> {
  const io = options?.io ?? DEFAULT_IO;
  const context: DupGateContext = {
    cwd: options?.cwd ?? REPO_ROOT,
    runner: options?.runner ?? defaultRunJscpd,
    io,
    readCeilingInputs: options?.readCeilingInputs ?? defaultReadCeilingInputs,
  };
  const failedGates: string[] = [];

  for (const gate of DUP_GATES) {
    if (!(await runDupGate(gate, context))) {
      failedGates.push(`${gate.label}（${gate.configPath}）`);
    }
  }
  if (failedGates.length > 0) {
    io.writeStderr(`[check:dup] 检查未通过，失败道次：${failedGates.join("、")}。\n`);
    return { ok: false, exitCode: 1, failedGates };
  }
  return { ok: true, exitCode: 0, failedGates };
}

runCliIfMain(import.meta.url, "重复代码检查", async () => {
  const summary = await runDupChecks();
  if (!summary.ok) {
    process.exitCode = summary.exitCode;
  }
});
