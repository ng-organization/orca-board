import { posix } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import { stripAnsi, type FailureEntry } from "./log-parser.ts";

export const LEDGER_TITLE = "偶发失败台账：合并队列（自动维护）";
const FLAKY_TITLE_PREFIX = "偶发失败：";
export const DEFAULT_WINDOW_DAYS = 7;
export const DEFAULT_THRESHOLD = 2;
export const DAY_MS = 86_400_000;

const LEDGER_MARKER_PREFIX = "<!-- flaky-ledger:v1 ";
const LEDGER_MARKER_SUFFIX = " -->";

const QUEUE_BRANCH_PR_RE = /^gh-readonly-queue\/[^/]+\/pr-(?<pr>[1-9]\d*)(?:-[0-9a-f]+)?$/u;

const FailureEntrySchema = z.object({
  kind: z.enum(["test-file", "fault"]),
  key: z.string().min(1),
  displayName: z.string().min(1),
});

const LedgerRecordSchema = z.object({
  version: z.literal(1),
  runId: z.number().int().positive(),
  recordedAt: z.string().min(1),
  headBranch: z.string().min(1),
  headSha: z.string(),
  prNumber: z.number().int().positive().nullable(),
  failures: z.array(FailureEntrySchema),
});

export type LedgerRecord = z.infer<typeof LedgerRecordSchema>;

export interface FailureOccurrence {
  readonly runId: number;
  readonly recordedAt: string;
  readonly recordedAtMs: number;
  readonly headBranch: string;
  readonly prNumber: number | null;
}

export interface FlakyIssueRef {
  readonly number: number;
  readonly state: "open" | "closed";
  readonly title: string;
  readonly body: string;
  readonly closedAt: string | null;
}

function buildRunUrl(repoSlug: string, runId: number): string {
  return `https://github.com/${repoSlug}/actions/runs/${String(runId)}`;
}

/**
 * 从合并队列临时分支名（gh-readonly-queue/<base>/pr-<n>-<sha>）解析 PR 号。
 */
export function extractPrNumberFromQueueBranch(headBranch: string): number | null {
  const raw = QUEUE_BRANCH_PR_RE.exec(headBranch.trim())?.groups?.["pr"];
  if (raw === undefined) {
    return null;
  }
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

export function formatLedgerIssueBody(): string {
  return [
    "本工单由 `.github/workflows/merge-queue-flaky-ledger.yml` 自动维护，记录合并队列（`merge_group`）`ci` 工作流的偶发失败。",
    "",
    "- 每次失败会追加一条含机器可解析标记、失败标识、run 链接、临时分支与 PR 号的评论。",
    "- 同一测试或故障键在统计窗口（默认 7 天）内达到阈值（默认 2 次）时，会自动开单或向已有未关闭工单追加链接。",
  ].join("\n");
}

function sanitizeLine(text: string): string {
  return stripAnsi(text).replace(/\r?\n/gu, " ").trim();
}

export function formatLedgerComment(repoSlug: string, record: LedgerRecord): string {
  const safeRecord: LedgerRecord = {
    ...record,
    headBranch: sanitizeLine(record.headBranch),
    failures: record.failures.map((item) => ({
      kind: item.kind,
      key: sanitizeLine(item.key),
      displayName: sanitizeLine(item.displayName),
    })),
  };
  const marker = `${LEDGER_MARKER_PREFIX}${JSON.stringify(safeRecord)}${LEDGER_MARKER_SUFFIX}`;
  const prLine = safeRecord.prNumber === null ? "未知" : `#${String(safeRecord.prNumber)}`;
  const failureLines = safeRecord.failures.map((item) => `  - \`${item.key}\``);
  return [
    marker,
    `### 合并队列失败 run \`${String(safeRecord.runId)}\`（${safeRecord.recordedAt}）`,
    "",
    `- 运行链接：${buildRunUrl(repoSlug, safeRecord.runId)}`,
    `- 临时分支：\`${safeRecord.headBranch}\``,
    `- PR：${prLine}`,
    "- 失败项：",
    ...failureLines,
  ].join("\n");
}

export function parseLedgerRecordFromComment(body: string): LedgerRecord | null {
  const startIdx = body.indexOf(LEDGER_MARKER_PREFIX);
  if (startIdx === -1) {
    return null;
  }
  const jsonStart = startIdx + LEDGER_MARKER_PREFIX.length;
  const endIdx = body.indexOf(LEDGER_MARKER_SUFFIX, jsonStart);
  if (endIdx === -1) {
    return null;
  }
  const rawJson = body.slice(jsonStart, endIdx).trim();
  try {
    return parseJson(rawJson, LedgerRecordSchema);
  } catch (err: unknown) {
    if (err instanceof SyntaxError || err instanceof z.ZodError) {
      return null;
    }
    throw err;
  }
}

/**
 * 从台账全部评论中解析历史记录并按 runId 去重。
 */
export function collectLedgerRecords(commentBodies: readonly string[]): readonly LedgerRecord[] {
  const byRunId = new Map<number, LedgerRecord>();
  for (const body of commentBodies) {
    const parsed = parseLedgerRecordFromComment(body);
    if (parsed !== null && !byRunId.has(parsed.runId)) {
      byRunId.set(parsed.runId, parsed);
    }
  }
  return [...byRunId.values()];
}

const TEST_FILE_PATH_RE = /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.(?:test|spec)\.[cm]?[jt]sx?/gu;

function isPathBoundaryChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_./-]/u.test(ch);
}

function containsExactFailureKey(body: string, failure: FailureEntry): boolean {
  if (failure.kind !== "test-file") {
    return body.includes(failure.key);
  }
  let from = 0;
  while (from <= body.length - failure.key.length) {
    const idx = body.indexOf(failure.key, from);
    if (idx === -1) return false;
    const before = idx > 0 ? body[idx - 1] : undefined;
    const after = body[idx + failure.key.length];
    if (!isPathBoundaryChar(before) && !isPathBoundaryChar(after)) return true;
    from = idx + 1;
  }
  return false;
}

/**
 * 判断候选工单是否与指定失败项对应（排除台账工单本身；正文中出现同名路径时严格按完整路径区分）。
 */
export function issueMatchesFailure(
  issue: FlakyIssueRef,
  ledgerIssueNumber: number,
  failure: FailureEntry,
): boolean {
  if (issue.number === ledgerIssueNumber) {
    return false;
  }
  if (issue.title.startsWith(FLAKY_TITLE_PREFIX) && containsExactFailureKey(issue.body, failure)) {
    return true;
  }
  if (issue.title !== `${FLAKY_TITLE_PREFIX}${failure.displayName}`) {
    return false;
  }
  if (failure.kind !== "test-file") {
    return true;
  }
  const sameBasenamePaths = (issue.body.match(TEST_FILE_PATH_RE) ?? []).filter(
    (p) => posix.basename(p) === failure.displayName,
  );
  return sameBasenamePaths.length === 0 || sameBasenamePaths.includes(failure.key);
}

/**
 * 计算窗口内（且若有已关闭工单，则严格晚于最后一次关单时间）去重后的失败记录。
 */
export function selectEffectiveOccurrences(params: {
  readonly records: readonly LedgerRecord[];
  readonly failureKey: string;
  readonly nowMs: number;
  readonly windowDays: number;
  readonly lastClosedAtMs: number | null;
}): readonly FailureOccurrence[] {
  const windowStartMs = params.nowMs - params.windowDays * DAY_MS;
  const byRunId = new Map<number, FailureOccurrence>();
  for (const record of params.records) {
    if (!record.failures.some((item) => item.key === params.failureKey)) {
      continue;
    }
    const recordedAtMs = Date.parse(record.recordedAt);
    if (!Number.isFinite(recordedAtMs)) {
      continue;
    }
    if (recordedAtMs < windowStartMs || recordedAtMs > params.nowMs) {
      continue;
    }
    if (params.lastClosedAtMs !== null && recordedAtMs <= params.lastClosedAtMs) {
      continue;
    }
    if (!byRunId.has(record.runId)) {
      byRunId.set(record.runId, {
        runId: record.runId,
        recordedAt: record.recordedAt,
        recordedAtMs,
        headBranch: record.headBranch,
        prNumber: record.prNumber,
      });
    }
  }
  return [...byRunId.values()].sort((a, b) => {
    const timeDiff = a.recordedAtMs - b.recordedAtMs;
    return timeDiff !== 0 ? timeDiff : a.runId - b.runId;
  });
}

export function findLastClosedAtMs(issues: readonly FlakyIssueRef[]): number | null {
  let latest: number | null = null;
  for (const issue of issues) {
    if (issue.state !== "closed" || issue.closedAt === null) {
      continue;
    }
    const ms = Date.parse(issue.closedAt);
    if (Number.isFinite(ms) && (latest === null || ms > latest)) {
      latest = ms;
    }
  }
  return latest;
}

export function textContainsRunReference(text: string, runId: number): boolean {
  const idText = String(runId);
  return text.includes(`/actions/runs/${idText}`);
}

export function formatFlakyIssueTitle(failure: FailureEntry): string {
  return `${FLAKY_TITLE_PREFIX}${sanitizeLine(failure.displayName)}`;
}

export function formatFlakyIssueBody(params: {
  readonly repoSlug: string;
  readonly failure: FailureEntry;
  readonly windowDays: number;
  readonly occurrences: readonly FailureOccurrence[];
}): string {
  const lines = params.occurrences.map((occ) => {
    const prText = occ.prNumber === null ? "PR 未知" : `PR #${String(occ.prNumber)}`;
    return `- ${occ.recordedAt} · ${prText} · ${buildRunUrl(params.repoSlug, occ.runId)}`;
  });
  return [
    `检测到合并队列（\`merge_group\`）在最近 ${String(params.windowDays)} 天内出现 ${String(params.occurrences.length)} 次同一偶发失败：`,
    "",
    `- 失败标识：\`${sanitizeLine(params.failure.key)}\``,
    `- 展示名称：\`${sanitizeLine(params.failure.displayName)}\``,
    "",
    `## 近 ${String(params.windowDays)} 天失败记录`,
    "",
    ...lines,
    "",
    "## 处理要求",
    "",
    "请按 `AGENTS.md` 处理：先复现并查清原因再改，同一类情况一起挡住；不准开自动重跑，不准放宽时限。",
  ].join("\n");
}

export function formatFlakyFollowupComment(params: {
  readonly repoSlug: string;
  readonly failure: FailureEntry;
  readonly occurrence: FailureOccurrence;
}): string {
  const prText =
    params.occurrence.prNumber === null ? "未知" : `#${String(params.occurrence.prNumber)}`;
  return [
    "合并队列再次出现同一偶发失败：",
    "",
    `- 失败标识：\`${sanitizeLine(params.failure.key)}\``,
    `- 时间：${params.occurrence.recordedAt}`,
    `- PR：${prText}`,
    `- 临时分支：\`${sanitizeLine(params.occurrence.headBranch)}\``,
    `- 运行链接：${buildRunUrl(params.repoSlug, params.occurrence.runId)}`,
  ].join("\n");
}
