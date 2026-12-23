import { posix } from "node:path";

type FailureEntryKind = "test-file" | "fault";

export interface FailureEntry {
  readonly kind: FailureEntryKind;
  readonly key: string;
  readonly displayName: string;
}

const ESC_CODE = 0x1b;
const BEL_CODE = 0x07;
const MAX_FAULT_SUMMARY_LEN = 100;

const GITHUB_TIMESTAMP_PREFIX_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+/u;
const VITEST_FAIL_LINE_RE =
  /^FAIL\s+(?:\[[^\]]+\]\s+|(?:[A-Za-z0-9_.-]+\s+))?(?<path>[^\s>]+\.(?:test|spec)\.[cm]?[jt]sx?)(?:\s+>.*)?$/u;
const ERROR_SUMMARY_RE = /^(?:[A-Za-z0-9_]*Error|UnhandledRejection):\s*(?<detail>.+)$/u;
const ACTION_ERROR_LINE_RE = /^##\[error\](?<detail>.+)$/u;
const IGNORED_ERROR_LINE_RE =
  /^(?:Process completed with exit code \d+\.?|\[ELIFECYCLE\]|ELIFECYCLE\b|Upstream job\b)/u;
/** 记入偶发失败台账的测试类 job，对应 ci.yml 的 job 名（不含分片后缀）；不在名单里的一律不记账。 */
const TEST_JOB_GROUPS: ReadonlySet<string> = new Set(["test-unit", "test-integration", "test-e2e"]);
const JOB_SHARD_SUFFIX_RE = /\s+\(\d+\)$/u;
const LINE_COL_SUFFIX_RE = /:\d+:\d+\b/gu;

function skipOscSequence(text: string, start: number): number {
  let idx = start + 2;
  while (idx < text.length) {
    const code = text.charCodeAt(idx);
    if (code === BEL_CODE) {
      return idx + 1;
    }
    if (code === ESC_CODE && text[idx + 1] === "\\") {
      return idx + 2;
    }
    idx += 1;
  }
  return text.length;
}

function skipCsiSequence(text: string, start: number): number {
  let idx = start + 2;
  while (idx < text.length) {
    const code = text.charCodeAt(idx);
    if (code >= 0x40 && code <= 0x7e) {
      return idx + 1;
    }
    idx += 1;
  }
  return text.length;
}

/**
 * 剥离日志文本中的 ANSI 转义序列（CSI、OSC 与单字符 ESC）。
 */
export function stripAnsi(text: string): string {
  let out = "";
  let idx = 0;
  while (idx < text.length) {
    if (text.charCodeAt(idx) !== ESC_CODE) {
      out += text[idx] ?? "";
      idx += 1;
      continue;
    }
    const next = text[idx + 1];
    if (next === "[") {
      idx = skipCsiSequence(text, idx);
    } else if (next === "]") {
      idx = skipOscSequence(text, idx);
    } else {
      idx += next === undefined ? 1 : 2;
    }
  }
  return out;
}

/**
 * 将单行 GitHub Actions job 日志清洗为纯文本（去 BOM、回车、时间戳前缀与 ANSI）。
 */
export function cleanJobLogLine(rawLine: string): string {
  const noBom = rawLine.startsWith("\ufeff") ? rawLine.slice(1) : rawLine;
  const noCr = noBom.endsWith("\r") ? noBom.slice(0, -1) : noBom;
  const noTs = noCr.replace(GITHUB_TIMESTAMP_PREFIX_RE, "");
  return stripAnsi(noTs).trim();
}

export function normalizeJobGroupName(jobName: string): string {
  return jobName.trim().replace(JOB_SHARD_SUFFIX_RE, "");
}

/**
 * 判断 job 是否为测试类任务（含分片）；只有这类 job 的失败才下载日志并记入台账。
 */
export function isTestJob(jobName: string): boolean {
  return TEST_JOB_GROUPS.has(normalizeJobGroupName(jobName));
}

function normalizeTestFilePath(rawPath: string): string {
  const slashPath = rawPath.trim().replace(/\\/gu, "/");
  const normalized = posix.normalize(slashPath);
  return normalized.startsWith("./") ? normalized.slice(2) : normalized;
}

function normalizeFaultSummary(rawDetail: string): string {
  const compact = stripAnsi(rawDetail)
    .replace(LINE_COL_SUFFIX_RE, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (compact.length <= MAX_FAULT_SUMMARY_LEN) {
    return compact;
  }
  return `${compact.slice(0, MAX_FAULT_SUMMARY_LEN - 3).trimEnd()}...`;
}

function extractFaultSummary(lines: readonly string[]): string {
  for (const line of lines) {
    const detail = ERROR_SUMMARY_RE.exec(line)?.groups?.["detail"]?.trim();
    if (detail !== undefined && detail.length > 0 && !IGNORED_ERROR_LINE_RE.test(detail)) {
      return normalizeFaultSummary(detail);
    }
  }
  for (const line of lines) {
    const detail = ACTION_ERROR_LINE_RE.exec(line)?.groups?.["detail"]?.trim();
    if (detail !== undefined && detail.length > 0 && !IGNORED_ERROR_LINE_RE.test(detail)) {
      return normalizeFaultSummary(detail);
    }
  }
  return "job failed without test path";
}

/**
 * 从单个失败测试 job 的原始日志中提取失败标识（优先 Vitest FAIL 文件路径，否则提取归一化故障键）。
 */
export function extractFailuresFromJobLog(jobName: string, rawLog: string): readonly FailureEntry[] {
  if (!isTestJob(jobName)) {
    return [];
  }
  const lines = rawLog.split("\n").map(cleanJobLogLine).filter((line) => line.length > 0);
  const testPaths = new Set<string>();
  for (const line of lines) {
    const matchedPath = VITEST_FAIL_LINE_RE.exec(line)?.groups?.["path"];
    if (matchedPath !== undefined) {
      testPaths.add(normalizeTestFilePath(matchedPath));
    }
  }
  if (testPaths.size > 0) {
    return [...testPaths].map((key) => ({
      kind: "test-file",
      key,
      displayName: posix.basename(key),
    }));
  }
  const jobGroup = normalizeJobGroupName(jobName);
  const faultKey = `${jobGroup}: ${extractFaultSummary(lines)}`;
  return [{ kind: "fault", key: faultKey, displayName: faultKey }];
}

/**
 * 将多个失败 job 提取的失败标识按 key 去重并保持首次出现顺序。
 */
export function dedupeFailureEntries(entries: readonly FailureEntry[]): readonly FailureEntry[] {
  const seen = new Set<string>();
  const result: FailureEntry[] = [];
  for (const entry of entries) {
    if (seen.has(entry.key)) {
      continue;
    }
    seen.add(entry.key);
    result.push(entry);
  }
  return result;
}
