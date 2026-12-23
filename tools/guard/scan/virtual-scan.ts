import {
  extractGitCommitFiles,
  extractGitStagedFiles,
  extractPrePushFiles,
  parseDiffAddedLines as parseDiffAddedLinesCore,
  parseDiffEntries as parseDiffEntriesCore,
  scanLines,
  scanVirtualFiles,
  type DiffLocationFormatter,
  type ExtractFilesOutcome,
  type LeakCategory,
  type LeakFinding,
  type LeakScanResult,
  type ScanSourceLine,
  type ScanVirtualFile,
} from "@orca-board/leak-scan";
import type { LinesScanResult } from "./types.ts";

export {
  extractGitCommitFiles,
  extractGitStagedFiles,
  extractPrePushFiles,
  type ExtractFilesOutcome,
};

type FullHistoryReason = Parameters<
  NonNullable<Parameters<typeof extractPrePushFiles>[0]["onFullHistory"]>
>[0];

/** 这次推送要从第一个提交查起时，给人看的一行说明；不带网址（可能有凭证）。 */
export function formatFullHistoryNotice(reason: FullHistoryReason): string {
  const cause =
    reason === "unaskable"
      ? "问不到远端已经有哪些提交（可能是断网、没权限、超时或 git 版本太老）"
      : "远端跟本地没有共同的历史";
  return `[推送检查] ${cause}，这次改查全部历史，会比平常慢。\n`;
}

const ZH_DIFF_FORMATTER: DiffLocationFormatter = {
  filePrefix: (prefix, filePath) => `${prefix}文件 ${filePath}`,
  fileLine: (prefix, filePath, lineNumber) =>
    `${prefix}文件 ${filePath} 第 ${String(lineNumber)} 行`,
};

export function parseDiffEntries(
  diffText: string,
  locationPrefix: string,
): readonly ScanVirtualFile[] {
  return parseDiffEntriesCore(diffText, locationPrefix, ZH_DIFF_FORMATTER);
}

export function parseDiffAddedLines(
  diffText: string,
  locationPrefix: string,
): readonly ScanSourceLine[] {
  return parseDiffAddedLinesCore(diffText, locationPrefix, ZH_DIFF_FORMATTER);
}

function categoryToZhLabel(category: LeakCategory | undefined): string {
  return category === "private_word" ? "本机私人词规则" : "默认密钥规则";
}

function formatZhFinding(finding: LeakFinding): string {
  const source = categoryToZhLabel(finding.category);
  const desc =
    finding.description !== undefined && finding.description.length > 0
      ? `（${finding.description}）`
      : "";
  const loc = finding.location === "unknown" ? "位置未知" : finding.location;
  return `- [${source}] 规则 ${finding.ruleId}${desc}，位置：${loc}（匹配内容已打码）`;
}

function toLinesScanResult(result: LeakScanResult): LinesScanResult {
  switch (result.kind) {
    case "clean":
      return { kind: "clean" };
    case "missing_binary":
      return { kind: "missing_binary" };
    case "error":
      return {
        kind: "error",
        message: `${categoryToZhLabel(result.category)}扫描失败（${result.message}）`,
      };
    case "leaks":
      return { kind: "leaks", findings: result.findings.map(formatZhFinding) };
  }
}

export async function scanVirtualFilesWithGitleaks(params: {
  readonly files: readonly ScanVirtualFile[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly gitleaksBin: string;
  readonly defaultConfigPath?: string;
  readonly privateConfigPath?: string;
  readonly timeoutMs?: number;
}): Promise<LinesScanResult> {
  return toLinesScanResult(await scanVirtualFiles(params));
}

export async function scanLinesWithGitleaks(params: {
  readonly lines: readonly ScanSourceLine[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly gitleaksBin: string;
  readonly defaultConfigPath?: string;
  readonly privateConfigPath?: string;
  readonly timeoutMs?: number;
}): Promise<LinesScanResult> {
  return toLinesScanResult(await scanLines(params));
}
