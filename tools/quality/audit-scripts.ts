import { resolve } from "node:path";
import { resolveSystemHomeDir } from "@orca-board/host-runtime";
import { formatUnknownError, runCliIfMain } from "./check-shared.ts";
import {
  loadScriptAuditConfig,
  resolveScriptAuditPaths,
  type ScriptAuditConfig,
  type ScriptAuditPaths,
} from "./script-audit/script-audit-config.ts";
import { judgeScripts, type LookupIssue } from "./script-audit/script-audit-judge.ts";
import { createOwnShimVerifier } from "./script-audit/script-audit-own-shim.ts";
import {
  loadRecord,
  writePrivateFile,
  type LoadedRecord,
  type ScriptAuditRecord,
} from "./script-audit/script-audit-record.ts";
import {
  formatFullReport,
  formatSummary,
  shortenHome,
  type AuditReportInput,
} from "./script-audit/script-audit-report.ts";
import { scanScripts, type ScannedScript } from "./script-audit/script-audit-scan.ts";
import { fetchGitHubIssueStatus, resolveGitHubCredentialsAndRepo } from "./stopgap-github.ts";

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKLY_TIME_LIMIT_MS = 25_000;
const REPO_ROOT = resolve(import.meta.dirname, "../..");

export interface ScriptAuditOptions {
  readonly weekly: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDir: string;
  readonly now: Date;
  readonly lookupIssue: LookupIssue;
  readonly timeLimitMs?: number;
}

export interface ScriptAuditResult {
  readonly exitCode: number;
  readonly output: string;
  readonly timedOut?: true;
}

interface AuditPlan {
  readonly exitCode: number;
  readonly lines: readonly string[];
  readonly writes: readonly { readonly file: string; readonly content: string }[];
}

const SILENT: AuditPlan = { exitCode: 0, lines: [], writes: [] };

function isDue(lastIso: string, now: Date): boolean {
  const elapsed = now.getTime() - Date.parse(lastIso);
  return elapsed < 0 || elapsed >= WEEK_MS;
}

function serializeRecord(record: ScriptAuditRecord): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

async function runAudit(
  options: ScriptAuditOptions,
  paths: ScriptAuditPaths,
  config: ScriptAuditConfig,
  loaded: LoadedRecord,
  signal: AbortSignal,
): Promise<{ readonly report: AuditReportInput; readonly scripts: readonly ScannedScript[] }> {
  const shimOptions = { env: options.env, homeDir: options.homeDir };
  const shimVerifier = createOwnShimVerifier(shimOptions);
  const { scripts, errors } = await scanScripts(config, signal, (filePath) => shimVerifier.isRecordedPath(filePath, signal));
  const { lastAudit } = loaded.record;
  const findings = await judgeScripts(
    scripts,
    lastAudit,
    options.lookupIssue,
    shimOptions,
    signal,
    shimVerifier,
  );
  const report = {
    homeDir: paths.homeDir,
    scriptCount: scripts.length,
    findings,
    errors,
    hasPrevious: lastAudit !== null,
    damagedRecord: loaded.damaged,
  };
  return { report, scripts };
}

function describeMissingConfig(paths: ScriptAuditPaths): string {
  return `本机脚本盘点：没配要查的目录，这次没查。要查就在 ${paths.configFile} 里写 directories（格式见 docs/external-scripts.md）。`;
}

async function planManual(
  options: ScriptAuditOptions,
  paths: ScriptAuditPaths,
  signal: AbortSignal,
): Promise<AuditPlan> {
  const config = await loadScriptAuditConfig(paths);
  if (config === null) return { ...SILENT, lines: [describeMissingConfig(paths)] };
  const { report } = await runAudit(options, paths, config, await loadRecord(paths.recordFile), signal);
  return { exitCode: report.errors.length === 0 ? 0 : 1, lines: formatFullReport(report), writes: [] };
}

async function planWeekly(
  options: ScriptAuditOptions,
  paths: ScriptAuditPaths,
  signal: AbortSignal,
): Promise<AuditPlan> {
  const loaded = await loadRecord(paths.recordFile);
  const { lastAudit, noticeAt } = loaded.record;
  if (noticeAt === null && lastAudit !== null && !isDue(lastAudit.at, options.now)) return SILENT;
  const at = options.now.toISOString();
  const config = await loadScriptAuditConfig(paths);
  if (config === null) {
    if (noticeAt !== null && !isDue(noticeAt, options.now)) return SILENT;
    const content = serializeRecord({ ...loaded.record, noticeAt: at });
    return { exitCode: 0, lines: [describeMissingConfig(paths)], writes: [{ file: paths.recordFile, content }] };
  }

  const { report, scripts } = await runAudit(options, paths, config, loaded, signal);
  if (report.errors.length > 0) {
    const retry = "有目录或文件没查成，这次不更新记录，下次推送再查。逐个看：pnpm run scripts:audit";
    return { exitCode: 1, lines: [...formatSummary(report), retry], writes: [] };
  }
  const stamps = Object.fromEntries(scripts.map(({ path, lines, sha256 }) => [path, { lines, sha256 }]));
  const record = serializeRecord({ version: 1, lastAudit: { at, scripts: stamps }, noticeAt: null });
  return {
    exitCode: 0,
    lines: [...formatSummary(report), `完整结果：${shortenHome(paths.reportFile, paths.homeDir)}`],
    writes: [
      { file: paths.reportFile, content: `${formatFullReport(report).join("\n")}\n` },
      { file: paths.recordFile, content: record },
    ],
  };
}

async function finishWithin(
  timeLimitMs: number,
  run: (signal: AbortSignal) => Promise<AuditPlan>,
): Promise<AuditPlan | null> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeUp = new Promise<null>((resolvePromise) => {
    timer = setTimeout(() => {
      controller.abort();
      resolvePromise(null);
    }, timeLimitMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeUp]);
  } finally {
    clearTimeout(timer);
  }
}

function toOutput(lines: readonly string[]): string {
  return lines.map((line) => `${line}\n`).join("");
}

export async function runScriptAudit(options: ScriptAuditOptions): Promise<ScriptAuditResult> {
  const paths = resolveScriptAuditPaths(options);
  const timeLimitMs = options.timeLimitMs ?? WEEKLY_TIME_LIMIT_MS;
  try {
    const plan = options.weekly
      ? await finishWithin(timeLimitMs, (signal) => planWeekly(options, paths, signal))
      : await planManual(options, paths, new AbortController().signal);
    if (plan === null) {
      const text = `本机脚本盘点：超过 ${String(timeLimitMs / 1000)} 秒没查完，先不查了，不更新记录，下次推送再查。`;
      return { exitCode: 1, output: toOutput([text]), timedOut: true };
    }
    for (const { file, content } of plan.writes) await writePrivateFile(file, content);
    return { exitCode: plan.exitCode, output: toOutput(plan.lines) };
  } catch (err: unknown) {
    return { exitCode: 1, output: toOutput([`本机脚本盘点出错：${formatUnknownError(err)}`]) };
  }
}

/** 真去 GitHub 查；凭证只取一次，没有要查的单号就不取。只带单号，不带路径和文件名。 */
function createGitHubLookup(): LookupIssue {
  let credentials: ReturnType<typeof resolveGitHubCredentialsAndRepo> | undefined;
  return async (issueNumber) => {
    credentials ??= resolveGitHubCredentialsAndRepo(REPO_ROOT);
    return fetchGitHubIssueStatus({ ...(await credentials), issueNumber });
  };
}

export async function runAuditCommand(
  args: readonly string[],
  timeLimitMs: number = WEEKLY_TIME_LIMIT_MS,
): Promise<void> {
  const weekly = args.length === 1 && args[0] === "--weekly";
  if (args.length > 0 && !weekly) {
    throw new Error(`不认识的参数 ${args.join(" ")}；只能不带参数，或带 --weekly`);
  }
  const result = await runScriptAudit({
    weekly,
    env: process.env,
    homeDir: resolveSystemHomeDir(),
    now: new Date(),
    lookupIssue: createGitHubLookup(),
    timeLimitMs,
  });
  if (weekly && result.timedOut !== true) {
    process.stdout.write(result.output, () => process.exit(result.exitCode));
    return;
  }
  process.stdout.write(result.output);
  if (result.timedOut === true) process.kill(process.pid, "SIGKILL");
  process.exitCode = result.exitCode;
}

runCliIfMain(import.meta.url, "本机脚本盘点", () => runAuditCommand(process.argv.slice(2)));
