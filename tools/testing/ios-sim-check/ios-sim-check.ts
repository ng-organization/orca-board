import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseJson } from "@orca-board/contract";
import { startSafariSession } from "./appium-safari-session.ts";
import {
  MANUAL_CHECK_ITEMS,
  SampleSchema,
  evaluateSample,
  type IosSimReport,
} from "./ios-sim-checks.ts";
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
const BOARD_DIST_SUBDIR = "board-dist";

interface ParsedCliArgs {
  readonly json: boolean;
  readonly outDir?: string | undefined;
  readonly udid?: string | undefined;
  readonly evaluateSamplePath?: string | undefined;
  readonly url?: string | undefined;
}

type ArgParseResult =
  | { readonly ok: true; readonly args: ParsedCliArgs }
  | { readonly ok: false; readonly reason: string };

function consumeFlagValue(
  tokens: readonly string[],
  idx: number,
  flag: string,
): { readonly value: string; readonly nextIdx: number } | { readonly error: string } {
  const value = tokens[idx + 1];
  if (value === undefined) {
    return { error: `Refused: ${flag} 需要参数值。` };
  }
  return { value, nextIdx: idx + 1 };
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

function parseCliArgs(rawArgv: readonly string[]): ArgParseResult {
  const tokens = rawArgv[0] === "--" ? rawArgv.slice(1) : rawArgv;
  const parsed: MutableCliArgs = { json: false };
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] ?? "";
    if (token === "--json") {
      parsed.json = true;
      continue;
    }
    const handler = VALUE_FLAG_HANDLERS.get(token);
    if (handler === undefined) {
      return { ok: false, reason: `Refused: 不支持的参数 "${token}"。` };
    }
    const val = consumeFlagValue(tokens, i, token);
    if ("error" in val) return { ok: false, reason: val.error };
    handler(parsed, val.value);
    i = val.nextIdx;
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
    if (asJson) {
      process.stdout.write(`${JSON.stringify(report)}\n`);
    }
    return;
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return;
  }
  process.stdout.write(`iOS 模拟器检查状态：${report.status}\n报告路径：${reportPath}\n`);
  for (const check of report.checks) {
    process.stdout.write(`- [${check.status}] ${check.name}：${check.detail}\n`);
  }
}

function runSampleEvaluation(samplePath: string, outDir: string, asJson: boolean): number {
  const raw = readFileSync(resolve(samplePath), "utf8");
  const sample = parseJson(raw, SampleSchema);
  const report = evaluateSample(sample, outDir);
  const reportPath = writeReport(outDir, report);
  emitReport(report, reportPath, asJson);
  return report.status === "pass" ? 0 : 1;
}

function resolveIsolatedBoardDistDir(env: Readonly<Record<string, string | undefined>>): string {
  const xdg = env["XDG_CACHE_HOME"];
  const cacheBase =
    xdg !== undefined && xdg.trim().length > 0 ? resolve(xdg.trim()) : join(env["HOME"] ?? homedir(), ".cache");
  return join(cacheBase, "orca-board-verify", REAL_VERIFY_INSTANCE, BOARD_DIST_SUBDIR);
}

async function startIsolatedRealVerifyBuild(
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly boardDistDir: string; readonly stop: () => void }> {
  const boardDistDir = resolveIsolatedBoardDistDir(env);
  const indexHtml = join(boardDistDir, "index.html");
  const child: ChildProcess = spawn(
    process.execPath,
    [join(repoRoot, REAL_VERIFY_ENTRY), "--instance", REAL_VERIFY_INSTANCE, "serve"],
    { cwd: repoRoot, env: { ...env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let stderrTail = "";
    const onExit = (code: number | null): void => {
      rejectPromise(new Error(`启动隔离看板失败（exit=${String(code)}）：${stderrTail}`));
    };
    child.once("exit", onExit);
    child.once("error", rejectPromise);
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-2_000);
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (text.includes("127.0.0.1") || existsSync(indexHtml)) {
        child.off("exit", onExit);
        resolvePromise();
      }
    });
  });
  return {
    boardDistDir,
    stop: () => {
      child.kill("SIGTERM");
      spawnSync(
        process.execPath,
        [join(repoRoot, REAL_VERIFY_ENTRY), "--instance", REAL_VERIFY_INSTANCE, "--clean"],
        { cwd: repoRoot, env: { ...env }, stdio: "ignore", timeout: 30_000 },
      );
    },
  };
}

function writeSkippedReport(outDir: string, reason: string, asJson: boolean): number {
  const report: IosSimReport = {
    status: "skipped",
    reason,
    timestamp: new Date().toISOString(),
    outDir,
    checks: [],
    paths: [],
    manualCheckItems: MANUAL_CHECK_ITEMS,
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
): Promise<number> {
  let isolated: { readonly boardDistDir: string; readonly stop: () => void } | null = null;
  let demoServer: Awaited<ReturnType<typeof startIosDemoServer>> | null = null;
  let session: Awaited<ReturnType<typeof startSafariSession>> | null = null;
  try {
    let targetUrl = args.url;
    if (targetUrl === undefined) {
      isolated = await startIsolatedRealVerifyBuild(repoRoot, env);
      demoServer = await startIosDemoServer(isolated.boardDistDir);
      targetUrl = demoServer.url;
    }
    mkdirSync(outDir, { recursive: true });
    session = await startSafariSession(envCheck, targetUrl, env);
    const results = await runAllIosPaths(session, outDir);
    const hasFailure = results.checks.some((c) => c.status === "fail") || results.paths.some((p) => p.status === "fail");
    const report: IosSimReport = {
      status: hasFailure ? "fail" : "pass",
      reason: hasFailure ? "部分 iOS 模拟器检查未通过，详见 checks 与 paths。" : null,
      timestamp: new Date().toISOString(),
      outDir,
      checks: results.checks,
      paths: results.paths,
      manualCheckItems: MANUAL_CHECK_ITEMS,
    };
    emitReport(report, writeReport(outDir, report), args.json);
    return hasFailure ? 1 : 0;
  } finally {
    await session?.close();
    await demoServer?.close();
    isolated?.stop();
  }
}

async function runLiveIosCheck(
  args: ParsedCliArgs,
  outDir: string,
  repoRoot: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<number> {
  if (args.url !== undefined) {
    const urlCheck = validateLoopbackUrl(args.url);
    if (!urlCheck.ok) {
      process.stderr.write(`${urlCheck.reason}\n`);
      return 1;
    }
  }
  const envCheck = detectIosSimEnvironment(env, args.udid);
  if (!envCheck.ok) {
    return writeSkippedReport(outDir, envCheck.reason, args.json);
  }
  const lockResult = acquireSingletonLock(env);
  if (!lockResult.ok) {
    process.stderr.write(`${lockResult.reason}\n`);
    return 1;
  }
  try {
    return await executeWithLockedSimulator(args, outDir, repoRoot, envCheck, env);
  } finally {
    lockResult.lock.release();
  }
}

export async function runIosSimCheckCli(
  rawArgv: readonly string[] = process.argv.slice(2),
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  const parsed = parseCliArgs(rawArgv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.reason}\n`);
    return 1;
  }
  const repoRoot = resolveRepoRoot();
  const outDirCheck = validateOutDir(parsed.args.outDir, repoRoot, process.cwd(), env);
  if (!outDirCheck.ok) {
    process.stderr.write(`${outDirCheck.reason}\n`);
    return 1;
  }
  if (parsed.args.evaluateSamplePath !== undefined) {
    return runSampleEvaluation(parsed.args.evaluateSamplePath, outDirCheck.outDir, parsed.args.json);
  }
  return runLiveIosCheck(parsed.args, outDirCheck.outDir, repoRoot, env);
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runIosSimCheckCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`[verify:ios] failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
