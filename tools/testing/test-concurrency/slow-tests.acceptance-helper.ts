// #1679 验收测试的假数据：假的检查日志、假的取数口子、假的两份配置。
// 日志样子照 GitHub 真日志抄的（开头的 BOM、每行的时间戳、颜色码、vitest 5 默认打印器的行、收尾汇总）。
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Project = "unit" | "integration" | "e2e";

export interface FakeTest {
  readonly name: string;
  readonly ms: number;
  readonly failed?: boolean;
  /** 所在的 describe，从外到里。 */
  readonly suite?: readonly string[];
}

export interface FakeFile {
  readonly file: string;
  /** 倍数 1.0 的机器上整个文件的用时。 */
  readonly baseMs: number;
  readonly tests?: readonly FakeTest[];
}

interface FakeJobSpec {
  readonly project: Project;
  /** 这台机器上每个文件的用时 = baseMs × speed。单条用时照 tests 里写的，不乘。 */
  readonly speed: number;
  readonly files?: readonly FakeFile[];
}

const ESC = String.fromCharCode(27);
const c = (code: number, text: string, off = 39): string => `${ESC}[${String(code)}m${text}${ESC}[${String(off)}m`;
const dim = (text: string): string => c(2, text, 22);

/** 三份够大的文件，用来认机器快慢。 */
function calibrationFiles(project: Project): FakeFile[] {
  return [1000, 600, 400].map((baseMs, index) => ({
    file: `packages/sample/src/calibration-${String(index)}.${project}.test.ts`,
    baseMs,
  }));
}

/** 一堆几毫秒的小文件，快慢机器上一样长：分档时要是不把它们去掉，就分不出快慢。 */
function tinyFiles(project: Project): FakeFile[] {
  return [0, 1, 2, 3, 4, 5, 6, 7, 8].map((index) => ({
    file: `packages/sample/src/tiny-${String(index)}.${project}.test.ts`,
    baseMs: 8,
  }));
}

function testLine(test: FakeTest): string {
  const depth = (test.suite?.length ?? 0) + 1;
  const indent = "  ".repeat(depth);
  const duration = c(33, ` ${String(test.ms)}${dim("ms")}`);
  if (test.failed === true) {
    return `${ESC}[31m ${indent}${ESC}[31m×${ESC}[31m ${test.name}${ESC}[39m${duration}`;
  }
  return ` ${indent}${ESC}[33m${ESC}[2m✓${ESC}[22m${ESC}[39m ${test.name}${duration}`;
}

function moduleLines(project: Project, file: FakeFile, speed: number): string[] {
  const tests = file.tests ?? [];
  const failed = tests.filter((test) => test.failed === true).length;
  const ms = file.file.includes("/tiny-") ? file.baseMs : Math.round(file.baseMs * speed);
  const count = Math.max(tests.length, 1);
  const counts = `${String(count)} test${count > 1 ? "s" : ""}${failed > 0 ? ` | ${c(31, `${String(failed)} failed`)}` : ""}`;
  const mark = failed > 0 ? c(31, "❯") : c(32, "✓");
  const lines = [` ${mark} ${c(30, c(42, ` ${project} `, 49))} ${file.file} ${dim(`(${counts})`)}${c(33, ` ${String(ms)}${dim("ms")}`)}`];
  const printed: string[] = [];
  for (const test of tests) {
    const suite = test.suite ?? [];
    for (const [depth, name] of suite.entries()) {
      const key = suite.slice(0, depth + 1).join("\n");
      if (printed.includes(key)) continue;
      printed.push(key);
      lines.push(` ${"  ".repeat(depth + 1)}${c(32, "✓")} ${name} ${dim("(3)")}`);
    }
    lines.push(testLine(test));
  }
  return lines;
}

function stamp(lines: readonly string[]): string {
  return `\uFEFF${lines.map((line, index) => `2026-01-01T00:00:00.${String(1000000 + index)}Z ${line}`).join("\n")}\n`;
}

/** 装依赖那步失败、vitest 根本没起来的任务日志。 */
export function logWithoutVitest(): string {
  return stamp(["##[group]Run pnpm install --frozen-lockfile", "##[endgroup]", "##[error]Process completed with exit code 1."]);
}

function fakeLog(spec: FakeJobSpec): string {
  const files = [...calibrationFiles(spec.project), ...tinyFiles(spec.project), ...(spec.files ?? [])];
  const failed = files.filter((file) => (file.tests ?? []).some((test) => test.failed === true)).length;
  const total = failed > 0 ? `${c(31, `${String(failed)} failed`)} | ${c(32, `${String(files.length - failed)} passed`)}` : c(32, `${String(files.length)} passed`);
  return stamp([
    "Current runner version: '2.338.2'",
    "##[group]Runner Image Provisioner",
    "Region: centralus",
    "##[endgroup]",
    // 装依赖那步也打 ✓ 开头的行。
    "✓ Lockfile passes supply-chain policies (verified 1s ago)",
    `##[group]Run pnpm run test --project ${spec.project}`,
    "##[endgroup]",
    "",
    `${ESC}[1m${c(30, c(46, " RUN ", 49))}${ESC}[22m ${c(36, "v5.1.1 ")}${c(90, "/home/runner/work/sample/sample")}`,
    "",
    // 测试自己往控制台打的字：长得像结果行，但不挂在任何文件行下面。
    c(90, `stdout | packages/sample/src/noise.${spec.project}.test.ts > prints`),
    "   ✓ 控制台打出来的假结果 19999ms",
    "",
    ...files.flatMap((file) => [...moduleLines(spec.project, file, spec.speed)]),
    // 结果行里混进来的子进程输出：缩进像测试行，但没有用时。
    `       ✓ import type { Sample } from "./sample.ts";`,
    "",
    "   ✓ 空行后面的假结果 19999ms",
    "",
    `${dim(" Test Files ")} ${total}${c(90, ` (${String(files.length)})`)}`,
    `${dim("      Tests ")} ${c(32, "99 passed")}${c(90, " (99)")}`,
    `${dim("   Start at ")} 00:00:00`,
    `${dim("   Duration ")} 100.00s${dim(" (tests 90%)")}`,
    "",
    "Post job cleanup.",
  ]);
}

interface FakeJob {
  readonly id: number;
  readonly name: string;
  readonly conclusion: string;
  readonly log: string;
}

export interface FakeRun {
  readonly id: number;
  readonly event: string;
  readonly conclusion: string | null;
  readonly jobs: readonly FakeJob[];
}

let nextId = 1000;

export function job(spec: FakeJobSpec, conclusion = "success"): FakeJob {
  nextId += 1;
  const name = spec.project === "e2e" ? "test-e2e (1)" : `test-${spec.project}`;
  return { id: nextId, name, conclusion, log: fakeLog(spec) };
}

export function rawJob(name: string, conclusion: string, log: string): FakeJob {
  nextId += 1;
  return { id: nextId, name, conclusion, log };
}

export function run(jobs: readonly FakeJob[], overrides: Partial<Omit<FakeRun, "jobs">> = {}): FakeRun {
  nextId += 1;
  return { id: nextId, event: "merge_group", conclusion: "success", ...overrides, jobs };
}

export interface FakeSource {
  listRuns: (page: number) => Promise<{ id: number; event: string; conclusion: string | null }[]>;
  listJobs: (runId: number) => Promise<{ id: number; name: string; conclusion: string | null }[]>;
  jobLog: (jobId: number) => Promise<string>;
  readonly fetchedLogs: number[];
}

/** runs 按从新到旧给；每页 pageSize 条，翻过头给空页。 */
export function fakeSource(runs: readonly FakeRun[], pageSize = 100): FakeSource {
  const fetchedLogs: number[] = [];
  return {
    fetchedLogs,
    listRuns: (page) =>
      Promise.resolve(runs.slice((page - 1) * pageSize, page * pageSize).map(({ id, event, conclusion }) => ({ id, event, conclusion }))),
    listJobs: (runId) => {
      const found = runs.find((entry) => entry.id === runId);
      if (found === undefined) return Promise.reject(new Error(`假数据里没有运行 ${String(runId)}`));
      return Promise.resolve(found.jobs.map(({ id, name, conclusion }) => ({ id, name, conclusion })));
    },
    jobLog: (jobId) => {
      fetchedLogs.push(jobId);
      const found = runs.flatMap((entry) => entry.jobs).find((entry) => entry.id === jobId);
      return found === undefined ? Promise.reject(new Error(`假数据里没有任务 ${String(jobId)}`)) : Promise.resolve(found.log);
    },
  };
}

export const DEFAULT_LIMITS: Readonly<Partial<Record<Project, number>>> = { unit: 3000, integration: 5000, e2e: 20_000 };

export const DEFAULT_SETTINGS: Readonly<Record<string, number>> = {
  runs: 20,
  limit_ratio: 0.5,
  slow_factor: 1.2,
  baseline_floor_ms: 200,
};

export interface FakeConfigs {
  vitestConfig: (limits?: Readonly<Partial<Record<Project, number | null>>>) => string;
  settings: (values?: Readonly<Record<string, number | string>>) => string;
  write: (name: string, text: string) => string;
  dir: string;
  dispose: () => void;
}

export function fakeConfigs(): FakeConfigs {
  const dir = mkdtempSync(join(tmpdir(), "orca-slow-tests-"));
  let serial = 0;
  const write = (name: string, text: string): string => {
    serial += 1;
    const path = join(dir, `${String(serial)}-${name}`);
    writeFileSync(path, text, "utf8");
    return path;
  };
  return {
    dir,
    write,
    // null = 这一类有，但没写 testTimeout。
    vitestConfig: (limits = DEFAULT_LIMITS) => {
      const projects = Object.entries(limits).map(([name, testTimeout]) => ({
        test: { name, ...(testTimeout === null ? {} : { testTimeout }) },
      }));
      return write("vitest.config.mjs", `export default ${JSON.stringify({ test: { projects } })};\n`);
    },
    settings: (values = DEFAULT_SETTINGS) =>
      write("slow-tests.toml", Object.entries(values).map(([key, value]) => `${key} = ${String(value)}\n`).join("")),
    dispose: () => {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
