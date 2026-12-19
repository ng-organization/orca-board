// #890 验收预写（端到端：真起 node tools/quality/lint/run-lint.ts 子进程，用 NODE_OPTIONS --import 探针接管 eslint 子进程）。
// AC1：批次精简到 2–7 批、仓库根配置文件不再单独成批，validateBatchPlan 仍拦漏网与重复覆盖；
// AC2：默认 2–3 并发、ORCA_LINT_CONCURRENCY=1 退回串行、0 / 非数字直接报错且不起 eslint、并发时各批输出成块；
// AC3：并发下任一批失败整体非 0 且保留该批完整输出；显式单文件仍只起一个 eslint --max-warnings=0。
// 探针做法：凡 eslint 命令行进程，先按启动顺序占一个序号，在 active/ 下登记自己，停留一段时间并记下同一时刻在跑的
// eslint 进程峰值（默认模式下最多等到看见第二个同伴），停留前后各往 stdout / stderr 打一行带批次标识的输出，
// 然后按设定以 0 / 1 退出，不真跑 lint。
// 对实现的约定（不绑内部函数名）：eslint 子进程经 node 跑 eslint/bin/eslint.js，且继承 NODE_OPTIONS 与其他环境变量。
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseJson } from "@orca-board/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_LINT_BATCH_RULES, resolveLintBatches, validateBatchPlan } from "./lint-batches.ts";

const REPO_ROOT = realpathSync(resolve(import.meta.dirname, "../../.."));
const RUN_LINT_ENTRY = "tools/quality/lint/run-lint.ts";
const RUN_TIMEOUT_MS = 17_000;
const MIN_DEFAULT_PEAK = Math.min(2, availableParallelism());
const MAX_DEFAULT_PEAK = 3;
const PARALLEL_HOLD = { minHoldMs: 300, maxHoldMs: 1_000 } as const;
const ESLINT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--max-warnings", "-c", "--config", "-f", "--format", "-o", "--output-file", "--concurrency",
  "--cache-location", "--cache-strategy", "--rule", "--ignore-pattern", "--flag",
]);

const PROBE_SOURCE = String.raw`import { appendFileSync, closeSync, openSync, readdirSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isMainThread } from "node:worker_threads";
const UTILITY = new Set(["--print-config", "--help", "-h", "--version", "-v", "--env-info", "--init", "--inspect-config", "--mcp"]);
let entry = process.argv[1] ?? "";
try { entry = realpathSync(entry); } catch { entry = String(entry); }
const args = process.argv.slice(2);
const isLintRun = isMainThread && /[\\/]eslint[\\/]bin[\\/]eslint\.js$/u.test(entry) && !args.some((a) => UTILITY.has(a.split("=")[0]));
function claimIndex(dir) {
  for (let index = 1; ; index += 1) {
    try { closeSync(openSync(join(dir, "slot-" + index), "wx")); return index; }
    catch (error) { if (error.code !== "EEXIST") throw error; }
  }
}
if (isLintRun) {
  const env = process.env;
  const dir = env.LINT_PROBE_DIR;
  const tag = "b" + process.pid;
  const mine = join(dir, "active", tag);
  const index = claimIndex(dir);
  const startedAt = Date.now();
  writeFileSync(mine, "");
  writeSync(1, "PROBE-OUT " + tag + " 1\n");
  writeSync(2, "PROBE-ERR " + tag + " 1\n");
  const minHold = Number(env.LINT_PROBE_MIN_HOLD_MS);
  const maxHold = Number(env.LINT_PROBE_MAX_HOLD_MS);
  let peak = 0;
  for (;;) {
    peak = Math.max(peak, readdirSync(join(dir, "active")).length);
    const elapsed = Date.now() - startedAt;
    if (elapsed >= maxHold || (elapsed >= minHold && peak >= 2)) break;
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
  writeSync(1, "PROBE-OUT " + tag + " 2\n");
  writeSync(2, "PROBE-ERR " + tag + " 2\n");
  rmSync(mine, { force: true });
  const fail = env.LINT_PROBE_FAIL_INDEX === String(index);
  appendFileSync(join(dir, "runs.jsonl"), JSON.stringify({ tag, cwd: process.cwd(), args, index, peak, fail }) + "\n");
  if (fail) {
    writeSync(1, "PROBE-FAIL-OUT " + tag + "\n");
    writeSync(2, "PROBE-FAIL-ERR " + tag + "\n");
  }
  process.exit(fail ? 1 : 0);
}
`;

const ProbeRunSchema = z.object({
  tag: z.string(),
  cwd: z.string(),
  args: z.array(z.string()),
  index: z.number(),
  peak: z.number(),
  fail: z.boolean(),
});
type ProbeRun = z.infer<typeof ProbeRunSchema>;

interface LintRunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly runs: readonly ProbeRun[];
}

interface LintRunOptions {
  readonly minHoldMs: number;
  readonly maxHoldMs: number;
  readonly concurrency?: string;
  readonly args?: readonly string[];
  readonly failIndex?: number;
}

let workDir = "";
let runCounter = 0;
let defaultRun: Promise<LintRunResult> | undefined;

beforeAll(() => {
  workDir = realpathSync(mkdtempSync(join(tmpdir(), "orca-lint-890-")));
  writeFileSync(join(workDir, "probe.mjs"), PROBE_SOURCE, "utf8");
});

afterAll(() => {
  if (workDir !== "") rmSync(workDir, { recursive: true, force: true });
});

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error: unknown) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
  }
}

function readProbeRuns(probeDir: string): ProbeRun[] {
  const lines = readFileSync(join(probeDir, "runs.jsonl"), "utf8").split("\n");
  return lines.filter((line) => line.length > 0).map((line) => parseJson(line, ProbeRunSchema));
}

/** 在真实仓库根下起 node run-lint.ts；concurrency 不传即不设 ORCA_LINT_CONCURRENCY */
function runLint(options: LintRunOptions): Promise<LintRunResult> {
  runCounter += 1;
  const probeDir = join(workDir, `run-${String(runCounter)}`);
  mkdirSync(join(probeDir, "active"), { recursive: true });
  writeFileSync(join(probeDir, "runs.jsonl"), "", "utf8");
  const probeHref = pathToFileURL(join(workDir, "probe.mjs")).href;
  const child = spawn(process.execPath, [RUN_LINT_ENTRY, ...(options.args ?? [])], {
    cwd: REPO_ROOT,
    detached: true,
    env: {
      ...process.env,
      NODE_OPTIONS: `${process.env["NODE_OPTIONS"] ?? ""} --import=${probeHref}`.trim(),
      ORCA_LINT_CONCURRENCY: options.concurrency,
      LINT_PROBE_DIR: probeDir,
      LINT_PROBE_MIN_HOLD_MS: String(options.minHoldMs),
      LINT_PROBE_MAX_HOLD_MS: String(options.maxHoldMs),
      LINT_PROBE_FAIL_INDEX: options.failIndex === undefined ? "" : String(options.failIndex),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString("utf8")));
  const timeout = AbortSignal.timeout(RUN_TIMEOUT_MS);
  const onTimeout = (): void => {
    stderr.push(`\n[验收夹具] 超过 ${String(RUN_TIMEOUT_MS)}ms 未结束，已强杀整组进程\n`);
    killGroup(child.pid);
  };
  timeout.addEventListener("abort", onTimeout, { once: true });
  return new Promise<LintRunResult>((resolvePromise, rejectPromise) => {
    child.on("error", rejectPromise);
    child.on("close", (code) => {
      timeout.removeEventListener("abort", onTimeout);
      killGroup(child.pid);
      const runs = readProbeRuns(probeDir);
      resolvePromise({ exitCode: code, stdout: stdout.join(""), stderr: stderr.join(""), runs });
    });
  });
}

function runDefaultOnce(): Promise<LintRunResult> {
  defaultRun ??= runLint(PARALLEL_HOLD);
  return defaultRun;
}

function describeResult(result: LintRunResult): string {
  const runs = JSON.stringify(result.runs.map((run) => ({ index: run.index, peak: run.peak, args: run.args.slice(0, 6) })));
  return `退出码 ${String(result.exitCode)}；批次：${runs.slice(0, 2_000)}\n--- stdout ---\n${result.stdout.slice(0, 2_000)}\n--- stderr ---\n${result.stderr.slice(0, 3_000)}`;
}

function peakOf(result: LintRunResult): number {
  return Math.max(0, ...result.runs.map((run) => run.peak));
}

/** eslint 子进程收到的位置参数（目标），换算成相对仓库根的路径 */
function positionalTargets(run: ProbeRun): string[] {
  const targets: string[] = [];
  let positionalOnly = false;
  for (let idx = 0; idx < run.args.length; idx += 1) {
    const arg = run.args[idx] ?? "";
    if (positionalOnly || !arg.startsWith("-")) {
      targets.push(relative(REPO_ROOT, resolve(run.cwd, arg)).split("\\").join("/"));
    } else if (arg === "--") {
      positionalOnly = true;
    } else if (ESLINT_VALUE_FLAGS.has(arg)) {
      idx += 1;
    }
  }
  return targets;
}

/** 目标是仓库根下的普通文件（如 eslint.config.ts）；顶层目录、子路径、通配都不算 */
function isRootLevelFile(target: string): boolean {
  return !target.includes("/") && statSync(join(REPO_ROOT, target), { throwIfNoEntry: false })?.isFile() === true;
}

function hasMaxWarningsZero(args: readonly string[]): boolean {
  const idx = args.indexOf("--max-warnings");
  return args.includes("--max-warnings=0") || (idx >= 0 && args[idx + 1] === "0");
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** 每个批次停留前后各打的 stdout / stderr 两段输出，合并后必须各出现且只出现一次 */
function missingBlockLines(result: LintRunResult): string[] {
  const output = `${result.stdout}\n${result.stderr}`;
  const expected = result.runs.flatMap((run) =>
    ["OUT", "ERR"].flatMap((kind) => ["1", "2"].map((part) => `PROBE-${kind} ${run.tag} ${part}`)),
  );
  return expected.filter((line) => countOccurrences(output, `${line}\n`) !== 1);
}

/** 同一输出流里，某批次的探针输出被别的批次打断（同一批次的输出出现在不相邻的两段里）则列出该批次 */
function interleavedTags(streamText: string): string[] {
  const finished = new Set<string>();
  const broken = new Set<string>();
  let current: string | undefined;
  for (const line of streamText.split("\n")) {
    const tag = /PROBE-(?:OUT|ERR) (b\d+) [12]/u.exec(line)?.[1];
    if (tag === undefined || tag === current) continue;
    if (current !== undefined) finished.add(current);
    if (finished.has(tag)) broken.add(tag);
    current = tag;
  }
  return [...broken];
}

it("AC1：DEFAULT_LINT_BATCH_RULES 精简到 2–7 条规则（现状 10 条规则展开成 11 批）", () => {
  expect(DEFAULT_LINT_BATCH_RULES.length).toBeGreaterThanOrEqual(2);
  expect(DEFAULT_LINT_BATCH_RULES.length).toBeLessThanOrEqual(7);
});

it("AC1：精简后的默认规则下，validateBatchPlan 仍拦未归批文件：返回非 0 并列出漏网路径", () => {
  const files = ["eslint.config.ts", "tools/quality/lint/run-lint.ts", "zz-unbatched-890/probe.ts"];
  const validation = validateBatchPlan(files, resolveLintBatches(files, DEFAULT_LINT_BATCH_RULES));
  expect(validation).toMatchObject({ ok: false });
  expect(validation.ok ? 0 : validation.exitCode).not.toBe(0);
  expect(validation.ok ? "" : validation.message).toContain("zz-unbatched-890/probe.ts");
});

it("AC1：精简后的默认规则下，validateBatchPlan 仍拦重复覆盖：返回非 0 并列出被重复覆盖的文件", () => {
  const files = ["eslint.config.ts", "tools/quality/lint/run-lint.ts"];
  const batches = resolveLintBatches(files, DEFAULT_LINT_BATCH_RULES);
  expect(validateBatchPlan(files, batches)).toMatchObject({ ok: true });
  const doubled = [...batches, ...batches.map((batch) => ({ ...batch, name: `${batch.name}（重复）` }))];
  const validation = validateBatchPlan(files, doubled);
  expect(validation).toMatchObject({ ok: false });
  expect(validation.ok ? 0 : validation.exitCode).not.toBe(0);
  expect(validation.ok ? "" : validation.message).toContain("tools/quality/lint/run-lint.ts");
});

it("AC1：不传参数时实际拉起的 eslint 批次精简到 2–7 个（现状 11 个），仓库根的配置文件不再单独成一批", async () => {
  const result = await runDefaultOnce();
  expect(result.exitCode, describeResult(result)).toBe(0);
  expect(result.runs.length, describeResult(result)).toBeGreaterThanOrEqual(2);
  expect(result.runs.length, describeResult(result)).toBeLessThanOrEqual(7);
  const rootTargets = result.runs.map(positionalTargets).find((targets) => targets.includes("eslint.config.ts")) ?? [];
  expect(rootTargets, describeResult(result)).toContain("eslint.config.ts");
  const beyondRootFiles = rootTargets.filter((target) => !isRootLevelFile(target));
  expect(beyondRootFiles.length, `含 eslint.config.ts 的批次只有根目录文件：${JSON.stringify(rootTargets)}`).toBeGreaterThan(0);
});

it("AC2：不设 ORCA_LINT_CONCURRENCY 时全部批次以 2–3 并发跑完并退出 0", async () => {
  const result = await runDefaultOnce();
  expect(result.exitCode, describeResult(result)).toBe(0);
  expect(peakOf(result), describeResult(result)).toBeGreaterThanOrEqual(MIN_DEFAULT_PEAK);
  expect(peakOf(result), describeResult(result)).toBeLessThanOrEqual(MAX_DEFAULT_PEAK);
});

it("AC2：并发跑时每个批次的 stdout / stderr 输出成块完整输出，不被别的批次穿插打断", async () => {
  const result = await runDefaultOnce();
  expect(peakOf(result), `前提：确实发生了并发；${describeResult(result)}`).toBeGreaterThanOrEqual(MIN_DEFAULT_PEAK);
  expect(missingBlockLines(result), describeResult(result)).toEqual([]);
  expect(interleavedTags(result.stdout), describeResult(result)).toEqual([]);
  expect(interleavedTags(result.stderr), describeResult(result)).toEqual([]);
});

it("AC2：ORCA_LINT_CONCURRENCY=1 时退回串行：同一时刻只有 1 个 eslint 子进程，全部批次照样跑完退出 0", async () => {
  const result = await runLint({ concurrency: "1", minHoldMs: 300, maxHoldMs: 300 });
  expect(result.exitCode, describeResult(result)).toBe(0);
  expect(peakOf(result), describeResult(result)).toBe(1);
  expect(result.runs.length, describeResult(result)).toBe((await runDefaultOnce()).runs.length);
});

for (const value of ["0", "abc"]) {
  it(`AC2：ORCA_LINT_CONCURRENCY=${value} 时直接报错并以非 0 退出，不拉起任何 eslint 子进程`, async () => {
    const result = await runLint({ concurrency: value, minHoldMs: 0, maxHoldMs: 0 });
    expect(result.exitCode, describeResult(result)).toBeGreaterThan(0);
    expect(`${result.stdout}${result.stderr}`, describeResult(result)).toContain("ORCA_LINT_CONCURRENCY");
    expect(result.runs.map((run) => run.args), "并发度非法却已拉起 eslint").toEqual([]);
  });
}

it("AC3：并发跑时只有第 2 个启动的批次失败，整体仍以非 0 退出且该批 stdout / stderr 输出完整保留", async () => {
  const result = await runLint({ ...PARALLEL_HOLD, failIndex: 2 });
  expect(peakOf(result), `前提：确实发生了并发；${describeResult(result)}`).toBeGreaterThanOrEqual(MIN_DEFAULT_PEAK);
  expect(result.exitCode, describeResult(result)).toBeGreaterThan(0);
  const failedTags = result.runs.filter((run) => run.fail).map((run) => run.tag);
  expect(failedTags, describeResult(result)).toHaveLength(1);
  const tag = failedTags[0] ?? "";
  const output = `${result.stdout}\n${result.stderr}`;
  const failedLines = [`PROBE-OUT ${tag} 1`, `PROBE-ERR ${tag} 1`, `PROBE-OUT ${tag} 2`, `PROBE-ERR ${tag} 2`, `PROBE-FAIL-OUT ${tag}`, `PROBE-FAIL-ERR ${tag}`];
  expect(failedLines.filter((line) => !output.includes(line)), describeResult(result)).toEqual([]);
});

it("AC3：显式传单个文件路径时只拉起一个 eslint 子进程、只查该文件并带 --max-warnings=0，该进程失败时整体非 0", async () => {
  const file = "tools/quality/lint/lint-batches.ts";
  const passed = await runLint({ args: [file], minHoldMs: 0, maxHoldMs: 0 });
  expect(passed.exitCode, describeResult(passed)).toBe(0);
  expect(passed.runs.map(positionalTargets), describeResult(passed)).toEqual([[file]]);
  expect(passed.runs.filter((run) => !hasMaxWarningsZero(run.args)).map((run) => run.args)).toEqual([]);
  const failed = await runLint({ args: [file], minHoldMs: 0, maxHoldMs: 0, failIndex: 1 });
  expect(failed.exitCode, describeResult(failed)).toBeGreaterThan(0);
  expect(failed.runs, describeResult(failed)).toHaveLength(1);
});
