import { cpus, homedir } from "node:os";
import { join, resolve } from "node:path";
import { extractGitRangeContent } from "@orca-board/leak-scan";
import {
  checkPrivateConfigReadable,
  findRealBinary,
  hasExecutableCommand,
  verifyGitBinary,
} from "./fs-binary.ts";
import {
  extractGitStagedFiles,
  extractPrePushFiles,
  formatFullHistoryNotice,
  scanVirtualFilesWithGitleaks,
  type ExtractFilesOutcome,
  type GitleaksRuleTiming,
} from "./virtual-scan.ts";
import {
  DEFAULT_FULL_HISTORY_GITLEAKS_TIMEOUT_MS,
  DEFAULT_GIT_GITLEAKS_TIMEOUT_MS,
  formatUnknownError,
  parsePrePushUpdates,
  readStreamToBuffer,
  redactHomePrefix,
  resolvePrivateConfigPath,
  type PrePushUpdate,
} from "./types.ts";
import { GIT_WRAPPER_MARKERS } from "../git-push/shim-config.ts";

export const SCAN_GIT_USAGE =
  "用法：node tools/guard-shared.ts scan-git --staged|--pre-push|--all [--config <path>] [--private] [-- <remote> [<url>]]\n";

export interface FullHistoryTimingStats {
  readonly extractMs: number;
  readonly defaultRuleMs: number;
  readonly privateRuleMs?: number;
  readonly commitCount: number;
  readonly totalBytes: number;
  readonly cpuModel: string;
  readonly cpuCores: number;
}

function formatDurationMs(durationMs: number): string {
  const safeMs = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  return `${safeMs.toFixed(1)}ms`;
}

/**
 * 格式化全历史扫描的分段用时与规模日志（写到 stdout，不含机器名、账号或路径）。
 */
export function formatFullHistoryTimingLog(stats: FullHistoryTimingStats): string {
  const normalizedModel = stats.cpuModel.replace(/\s+/g, " ").trim();
  const model = normalizedModel.length > 0 ? normalizedModel : "未知";
  const timingParts = [
    `取内容 ${formatDurationMs(stats.extractMs)}`,
    `默认规则 ${formatDurationMs(stats.defaultRuleMs)}`,
    ...(stats.privateRuleMs !== undefined
      ? [`私人词规则 ${formatDurationMs(stats.privateRuleMs)}`]
      : []),
  ];
  return `[全历史扫描] ${timingParts.join("，")}；提交 ${String(stats.commitCount)} 个，字节 ${String(stats.totalBytes)}；处理器 ${model}，核数 ${String(stats.cpuCores)}\n`;
}

interface ParsedScanGitArgs {
  readonly mode: "staged" | "pre-push" | "all";
  readonly configPath?: string;
  readonly usePrivate: boolean;
  readonly remoteName?: string;
  readonly remoteUrl?: string;
}

interface FullHistoryExtractMeta {
  readonly extractMs: number;
  readonly commitCount: number;
  readonly totalBytes: number;
}

type ExtractWithMetaOutcome =
  | (ExtractFilesOutcome & { readonly ok: true; readonly fullHistoryMeta?: FullHistoryExtractMeta })
  | ExtractFilesOutcome & { readonly ok: false };

const MODE_FLAGS: Readonly<Record<string, "staged" | "pre-push" | "all">> = {
  "--staged": "staged",
  "--pre-push": "pre-push",
  "--all": "all",
};

function parseScanGitArgs(
  args: readonly string[],
): { readonly ok: true; readonly parsed: ParsedScanGitArgs } | { readonly ok: false; readonly error: string } {
  let mode: "staged" | "pre-push" | "all" | null = null;
  let configPath: string | undefined;
  let usePrivate = false;
  let remoteName: string | undefined;
  let remoteUrl: string | undefined;

  for (let i = 0; i < args.length; ) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      remoteName = args[i + 1];
      remoteUrl = args[i + 2];
      break;
    }
    const modeMatch = MODE_FLAGS[arg];
    if (modeMatch !== undefined) {
      mode = modeMatch;
      i += 1;
    } else if (arg === "--private") {
      usePrivate = true;
      i += 1;
    } else if (arg === "--config" && args[i + 1] !== undefined) {
      configPath = resolve(args[i + 1] ?? "");
      i += 2;
    } else {
      return { ok: false, error: `未知参数：${arg}\n` };
    }
  }
  if (mode === null) return { ok: false, error: SCAN_GIT_USAGE };
  return {
    ok: true,
    parsed: {
      mode,
      usePrivate,
      ...(configPath !== undefined ? { configPath } : {}),
      ...(remoteName !== undefined ? { remoteName } : {}),
      ...(remoteUrl !== undefined ? { remoteUrl } : {}),
    },
  };
}

async function extractAllHistory(params: {
  readonly realGit: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<ExtractWithMetaOutcome> {
  const startMs = performance.now();
  const gitErr = await verifyGitBinary(params.realGit, params.cwd, params.env);
  if (gitErr !== null) return { ok: false, message: gitErr };
  const res = await extractGitRangeContent({
    gitBin: params.realGit,
    cwd: params.cwd,
    env: params.env,
    revArgs: ["--all"],
  });
  if (!res.ok) return { ok: false, message: res.message };
  return {
    ok: true,
    files: res.virtualFiles,
    fullHistoryMeta: {
      extractMs: performance.now() - startMs,
      commitCount: res.commits.length,
      totalBytes: res.totalFileBytes,
    },
  };
}

async function extractForMode(params: {
  readonly parsed: ParsedScanGitArgs;
  readonly realGit: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<ExtractWithMetaOutcome> {
  const { parsed, realGit, cwd, env } = params;
  if (parsed.mode === "staged") {
    return extractGitStagedFiles({ gitBin: realGit, cwd, env });
  }
  if (parsed.mode === "all") {
    return extractAllHistory({ realGit, cwd, env });
  }
  const stdinText = (await readStreamToBuffer(process.stdin)).toString("utf8");
  let updates: readonly PrePushUpdate[];
  try {
    updates = parsePrePushUpdates(stdinText);
  } catch (err: unknown) {
    return { ok: false, message: formatUnknownError(err) };
  }
  return extractPrePushFiles({
    updates,
    gitBin: realGit,
    cwd,
    env,
    onFullHistory: (reason, cause) => { process.stderr.write(formatFullHistoryNotice(reason, cause)); },
    ...(parsed.remoteName !== undefined ? { remoteName: parsed.remoteName } : {}),
    ...(parsed.remoteUrl !== undefined ? { remoteUrl: parsed.remoteUrl } : {}),
  });
}

function reportCliOutcome(outcome: Awaited<ReturnType<typeof scanVirtualFilesWithGitleaks>>): number {
  if (outcome.kind === "clean") return 0;
  if (outcome.kind === "missing_binary") {
    process.stderr.write("没装 gitleaks，先跑 tools/install-gitleaks.sh\n");
    return 1;
  }
  if (outcome.kind === "error") {
    process.stderr.write(`扫描失败：${outcome.message}，不能查就不放行。\n`);
    return 1;
  }
  process.stderr.write(
    [
      `gitleaks 检出 ${String(outcome.findings.length)} 处疑似密钥或隐私，请修改后再试：`,
      ...outcome.findings,
      "",
    ].join("\n"),
  );
  return 1;
}

async function executeAndReportScan(params: {
  readonly parsed: ParsedScanGitArgs;
  readonly extracted: ExtractWithMetaOutcome & { readonly ok: true };
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly gitleaksBin: string;
  readonly privateConfigPath?: string;
}): Promise<number> {
  const { parsed, extracted, env, gitleaksBin, privateConfigPath } = params;
  const isFullHistory = parsed.mode === "all";
  let defaultRuleMs = 0;
  let privateRuleMs = 0;
  const onRuleTiming = isFullHistory
    ? (timing: GitleaksRuleTiming): void => {
        if (timing.mode === "default") defaultRuleMs += timing.durationMs;
        else privateRuleMs += timing.durationMs;
      }
    : undefined;

  const outcome = await scanVirtualFilesWithGitleaks({
    files: extracted.files,
    env,
    gitleaksBin,
    timeoutMs: isFullHistory
      ? DEFAULT_FULL_HISTORY_GITLEAKS_TIMEOUT_MS
      : DEFAULT_GIT_GITLEAKS_TIMEOUT_MS,
    ...(onRuleTiming !== undefined ? { onRuleTiming } : {}),
    ...(parsed.configPath !== undefined ? { defaultConfigPath: parsed.configPath } : {}),
    ...(privateConfigPath !== undefined ? { privateConfigPath } : {}),
  });

  if (extracted.fullHistoryMeta !== undefined) {
    const cpuList = cpus();
    process.stdout.write(
      formatFullHistoryTimingLog({
        extractMs: extracted.fullHistoryMeta.extractMs,
        defaultRuleMs,
        ...(privateConfigPath !== undefined ? { privateRuleMs } : {}),
        commitCount: extracted.fullHistoryMeta.commitCount,
        totalBytes: extracted.fullHistoryMeta.totalBytes,
        cpuModel: cpuList[0]?.model ?? "",
        cpuCores: cpuList.length,
      }),
    );
  }
  return reportCliOutcome(outcome);
}

/**
 * 供 .githooks/pre-commit、.githooks/pre-push、.github/workflows/secrets.yml 统一调用的 CLI 入口。
 */
export async function runScanGitCli(
  args: readonly string[],
  toolsDir: string,
): Promise<number> {
  const argResult = parseScanGitArgs(args);
  if (!argResult.ok) {
    process.stderr.write(argResult.error);
    return 1;
  }
  const { parsed } = argResult;
  const env = process.env;
  const cwd = process.cwd();
  const homeDir = env["HOME"] ?? homedir();
  const gitleaksFromEnv = env["ORCA_BOARD_GITLEAKS_BIN"]?.trim();
  const gitleaksBin =
    gitleaksFromEnv !== undefined && gitleaksFromEnv.length > 0 ? gitleaksFromEnv : "gitleaks";

  if (!(await hasExecutableCommand(gitleaksBin, env))) {
    process.stderr.write("没装 gitleaks，先跑 tools/install-gitleaks.sh\n");
    return 1;
  }

  let privateConfigPath: string | undefined;
  if (parsed.usePrivate) {
    const candidate = resolvePrivateConfigPath(env, homeDir);
    const err = await checkPrivateConfigReadable(candidate);
    if (err !== null) {
      process.stderr.write(
        `缺本机私人词配置：${redactHomePrefix(candidate, homeDir)}（${err}，见 docs/privacy-words.md）\n`,
      );
      return 1;
    }
    privateConfigPath = candidate;
  }

  const realGit = await findRealBinary({
    binaryName: "git",
    env,
    shimEnvVar: "ORCA_BOARD_GIT_SHIM",
    realEnvVar: "ORCA_BOARD_REAL_GIT",
    selfPaths: [join(toolsDir, "check-git-push.ts"), join(toolsDir, "check-git-push.mjs"), join(toolsDir, "git-push-shim.sh")],
    wrapperMarkers: GIT_WRAPPER_MARKERS,
  });
  if (realGit === null) {
    process.stderr.write("未找到 git 可执行文件，无法扫描，已拦下。\n");
    return 1;
  }

  const extracted = await extractForMode({ parsed, realGit, cwd, env });
  if (!extracted.ok) {
    process.stderr.write(`扫描失败：${extracted.message}\n`);
    return 1;
  }

  return executeAndReportScan({
    parsed,
    extracted,
    env,
    gitleaksBin,
    ...(privateConfigPath !== undefined ? { privateConfigPath } : {}),
  });
}
