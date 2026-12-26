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
  type GitleaksRuleTiming,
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
  type GitleaksRuleTiming,
};

/** 推送检查为什么不能跳过本地记着的「远端已有」；跟 extractPrePushFiles 回报的原因逐个对应。 */
export type FullHistoryReason = "nothing_shared" | "unaskable" | "not_configured_url";

const FULL_HISTORY_CAUSES: Readonly<Record<FullHistoryReason, string>> = {
  unaskable: "问不到远端已经有哪些提交",
  nothing_shared: "远端跟本地没有共同的历史",
  not_configured_url: "推送网址跟这个远端名配的网址对不上（或是直接推网址），本地没有它的记录可用",
};

type OnFullHistory = NonNullable<Parameters<typeof extractPrePushFiles>[0]["onFullHistory"]>;
/** 为什么没问出来；跟 extractPrePushFiles 回报的是同一个类型。 */
type UnaskableCause = NonNullable<Parameters<OnFullHistory>[1]>;

function describeUnaskableCause(cause: UnaskableCause): string {
  switch (cause.kind) {
    case "timeout":
      return cause.message.length > 0
        ? `git 先报错：${cause.message}；再问时到了几次合起来的时限`
        : "等到超时，远端也没答完";
    case "url_rewritten":
      return "推送网址会被 insteadOf 改写到别处";
    case "no_url":
      return "没有推送网址";
    case "git":
      return cause.message.length > 0 ? `git 报错：${cause.message}` : "git 没说原因";
  }
}

/** 这次推送不能只查新提交时，给人看的一行说明；不带网址（可能有凭证）。 */
export function formatFullHistoryNotice(reason: FullHistoryReason, cause?: UnaskableCause): string {
  const why = cause === undefined ? "" : `（${describeUnaskableCause(cause)}）`;
  return `[推送检查] ${FULL_HISTORY_CAUSES[reason]}${why}，这次改查全部历史（要更新的分支在远端已有的部分除外），会比平常慢。\n`;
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
  readonly onRuleTiming?: (timing: GitleaksRuleTiming) => void;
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
  readonly onRuleTiming?: (timing: GitleaksRuleTiming) => void;
}): Promise<LinesScanResult> {
  return toLinesScanResult(await scanLines(params));
}
