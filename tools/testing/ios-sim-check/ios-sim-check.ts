import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson } from "@orca-board/contract";
import { planRealVerifyRun } from "../real-verify/real-verify-plan.ts";
import { onceAsync, startSafariSession, waitForChildExit, waitForChildReady, type CleanupRegistrar } from "./appium-safari-session.ts";
import { MANUAL_CHECK_ITEMS, SampleSchema, evaluateSample, type IosSimReport } from "./ios-sim-checks.ts";
import { startIosDemoServer } from "./ios-sim-demo-server.ts";
import {
  acquireSingletonLock,
  detectIosSimEnvironment,
  resolveRepoRoot,
  validateLoopbackUrl,
  validateOutDir,
} from "./ios-sim-env.ts";
import { runAllIosPaths } from "./ios-sim-paths.ts";

const REAL_VERIFY_INSTANCE = "ios-sim-check";
const REAL_VERIFY_ENTRY = join("tools", "testing", "real-verify", "real-verify.ts");

interface ParsedCliArgs {
  readonly json: boolean;
  readonly outDir?: string | undefined;
  readonly udid?: string | undefined;
  readonly evaluateSamplePath?: string | undefined;
  readonly url?: string | undefined;
}
interface MutableCliArgs {
  json: boolean;
  outDir?: string | undefined;
  udid?: string | undefined;
  evaluateSamplePath?: string | undefined;
  url?: string | undefined;
}

const VALUE_FLAG_HANDLERS: ReadonlyMap<string, (target: MutableCliArgs, value: string) => void> = new Map([
  ["--out-dir", (t, v) => { t.outDir = v; }],
  ["--udid", (t, v) => { t.udid = v; }],
  ["--evaluate-sample", (t, v) => { t.evaluateSamplePath = v; }],
  ["--url", (t, v) => { t.url = v; }],
]);

function parseCliArgs(rawArgv: readonly string[]): { readonly ok: true; readonly args: ParsedCliArgs } | { readonly ok: false; readonly reason: string } {
  const tokens = rawArgv[0] === "--" ? rawArgv.slice(1) : rawArgv;
  const parsed: MutableCliArgs = { json: false };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? "";
    if (token === "--json") { parsed.json = true; continue; }
    const handler = VALUE_FLAG_HANDLERS.get(token);
    if (handler === undefined) return { ok: false, reason: `Refused: 不支持的参数 "${token}"。` };
    const value = tokens[i + 1];
    if (value === undefined) return { ok: false, reason: `Refused: ${token} 需要参数值。` };
    handler(parsed, value);
    i += 1;
  }
  return { ok: true, args: parsed };
}

function writeReport(outDir: string, report: IosSimReport): string {
  mkdirSync(outDir, { recursive: true });
  const reportPath = join(outDir, "report.json");
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return reportPath;
}

function emitReport(report: IosSimReport, reportPath: string, asJson: boolean): void {
  if (report.status === "skipped") {
    process.stderr.write(`SKIPPED: ${report.reason ?? "环境不满足条件"}\n`);
    if (asJson) process.stdout.write(`${JSON.stringify(report)}\n`);
    return;
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return;
  }
  process.stdout.write(`iOS 模拟器检查状态：${report.status}\n报告路径：${reportPath}\n`);
  for (const check of report.checks) {
    process.stdout.write(`- [check:${check.status}] ${check.name}：${check.detail}\n`);
  }
  for (const item of report.paths) {
    const shot = item.screenshot !== null ? `（截图：${item.screenshot}）` : "";
    process.stdout.write(`- [path:${item.status}] ${item.title}：${item.detail}${shot}\n`);
  }
  process.stdout.write("人工/真机核对项：\n");
  for (const m of report.manualCheckItems) {
    process.stdout.write(`- ${m.title}（${m.issues.join("、")}）：${m.note}\n`);
  }
}

function runSampleEvaluation(samplePath: string, outDir: string, asJson: boolean): number {
  const sample = parseJson(readFileSync(resolve(samplePath), "utf8"), SampleSchema);
  const report = evaluateSample(sample, outDir);
  emitReport(report, writeReport(outDir, report), asJson);
  return report.status === "pass" ? 0 : 1;
}

function cleanIsolatedInstance(repoRoot: string, env: Readonly<Record<string, string | undefined>>): void {
  const res = spawnSync(
    process.execPath,
    [join(repoRoot, REAL_VERIFY_ENTRY), "--instance", REAL_VERIFY_INSTANCE, "--clean"],
    { cwd: repoRoot, env: { ...env }, encoding: "utf8", timeout: 45_000 },
  );
  if (res.status !== 0) {
    process.stderr.write(`[verify:ios] warning: real-verify --clean failed (exit=${String(res.status)}): ${res.stderr.trim()}\n`);
  }
}

async function startIsolatedRealVerifyBuild(
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>>,
  registerCleanup: CleanupRegistrar,
): Promise<{ readonly boardDistDir: string; readonly stop: () => Promise<void> }> {
  const planned = planRealVerifyRun(["--instance", REAL_VERIFY_INSTANCE, "serve"], env);
  if (!planned.ok) {
    throw new Error(`规划隔离看板失败：${planned.reason}`);
  }
  const { boardDistDir } = planned.plan;
  const indexHtml = join(boardDistDir, "index.html");
  const child = spawn(
    process.execPath,
    [join(repoRoot, REAL_VERIFY_ENTRY), "--instance", REAL_VERIFY_INSTANCE, "serve"],
    { cwd: repoRoot, env: { ...env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  const stop = onceAsync(async (): Promise<void> => {
    child.kill("SIGTERM");
    await waitForChildExit(child, 8_000);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    cleanIsolatedInstance(repoRoot, env);
  });
  registerCleanup(stop);
  try {
    await waitForChildReady(child, "隔离看板", 120_000, (buf) => buf.includes("127.0.0.1") || existsSync(indexHtml));
    return { boardDistDir, stop };
  } catch (err: unknown) {
    await stop();
    throw err;
  }
}

function writeSkippedReport(outDir: string, reason: string, asJson: boolean): number {
  const report: IosSimReport = {
    status: "skipped", reason, timestamp: new Date().toISOString(), outDir,
    checks: [], paths: [], manualCheckItems: MANUAL_CHECK_ITEMS,
  };
  emitReport(report, writeReport(outDir, report), asJson);
  return 0;
}

async function executeWithLockedSimulator(
  args: ParsedCliArgs,
  outDir: string,
  repoRoot: string,
  envCheck: Extract<ReturnType<typeof detectIosSimEnvironment>, { readonly ok: true }>,
  env: Readonly<Record<string, string | undefined>>,
  registerCleanup: CleanupRegistrar,
): Promise<number> {
  let targetUrl = args.url;
  if (targetUrl === undefined) {
    const isolated = await startIsolatedRealVerifyBuild(repoRoot, env, registerCleanup);
    const demoServer = await startIosDemoServer(isolated.boardDistDir);
    registerCleanup(() => demoServer.close());
    targetUrl = demoServer.url;
  }
  mkdirSync(outDir, { recursive: true });
  const session = await startSafariSession(envCheck, targetUrl, env, registerCleanup);
  const results = await runAllIosPaths(session, outDir);
  const hasFailure = results.checks.some((c) => c.status === "fail") || results.paths.some((p) => p.status === "fail");
  const report: IosSimReport = {
    status: hasFailure ? "fail" : "pass",
    reason: hasFailure ? "部分 iOS 模拟器检查未通过，详见 checks 与 paths。" : null,
    timestamp: new Date().toISOString(),
    outDir, checks: results.checks, paths: results.paths, manualCheckItems: MANUAL_CHECK_ITEMS,
  };
  emitReport(report, writeReport(outDir, report), args.json);
  return hasFailure ? 1 : 0;
}

export interface CleanupCoordinator {
  readonly register: CleanupRegistrar;
  readonly runAll: () => Promise<void>;
}

export function createCleanupCoordinator(): CleanupCoordinator {
  const stack: (() => Promise<void>)[] = [];
  let inFlight: Promise<void> | null = null;
  const drain = async (): Promise<void> => {
    for (let fn = stack.pop(); fn !== undefined; fn = stack.pop()) {
      try {
        await fn();
      } catch (err: unknown) {
        process.stderr.write(`[verify:ios] cleanup error: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
  };
  return {
    register: (fn) => { stack.push(onceAsync(fn)); },
    runAll: () => {
      if (inFlight === null) {
        inFlight = drain();
      }
      return inFlight;
    },
  };
}

async function runLiveIosCheck(
  args: ParsedCliArgs,
  outDir: string,
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<number> {
  if (args.url !== undefined) {
    const urlCheck = validateLoopbackUrl(args.url);
    if (!urlCheck.ok) { process.stderr.write(`${urlCheck.reason}\n`); return 1; }
  }
  const envCheck = detectIosSimEnvironment(env, args.udid);
  if (!envCheck.ok) return writeSkippedReport(outDir, envCheck.reason, args.json);
  const lockResult = acquireSingletonLock(env);
  if (!lockResult.ok) { process.stderr.write(`${lockResult.reason}\n`); return 1; }

  const cleanup = createCleanupCoordinator();
  let handlingSignal = false;
  const onSignal = (sig: NodeJS.Signals): void => {
    if (handlingSignal) return;
    handlingSignal = true;
    cleanup.runAll().catch((err: unknown) => {
      process.stderr.write(`[verify:ios] signal cleanup error: ${err instanceof Error ? err.message : String(err)}\n`);
    }).finally(() => {
      lockResult.lock.release();
      process.exit(sig === "SIGINT" ? 130 : 143);
    });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    return await executeWithLockedSimulator(args, outDir, repoRoot, envCheck, env, cleanup.register);
  } finally {
    await cleanup.runAll();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    lockResult.lock.release();
  }
}

export async function runIosSimCheckCli(
  rawArgv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  const parsed = parseCliArgs(rawArgv);
  if (!parsed.ok) { process.stderr.write(`${parsed.reason}\n`); return 1; }
  const outDirCheck = validateOutDir(parsed.args.outDir, resolveRepoRoot(), process.cwd(), env);
  if (!outDirCheck.ok) { process.stderr.write(`${outDirCheck.reason}\n`); return 1; }
  if (parsed.args.evaluateSamplePath !== undefined) {
    return runSampleEvaluation(parsed.args.evaluateSamplePath, outDirCheck.value, parsed.args.json);
  }
  return runLiveIosCheck(parsed.args, outDirCheck.value, resolveRepoRoot(), env);
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runIosSimCheckCli()
    .then((code) => { process.exitCode = code; })
    .catch((err: unknown) => {
      process.stderr.write(`[verify:ios] failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
