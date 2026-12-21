import { formatUnknownError, runCliIfMain } from "../../quality/check-shared.ts";
import { parseFlagArgs, requirePositiveIntFlag } from "../pr-policy/cli-args.ts";
import { AuthTokenSchema, parseGitHubRepoSlug, resolveGitHubCredentialsAndRepo } from "../../quality/stopgap-github.ts";
import {
  createIssueComment, createRepoIssue, downloadJobLog, fetchWorkflowRunDetails, findLedgerIssue,
  listIssueComments, listWorkflowRunJobs, normalizeApiBase, searchMatchingFlakyIssues,
  type LedgerGitHubClient, type WorkflowRunDetails,
} from "./github-ledger-api.ts";
import {
  DEFAULT_THRESHOLD, DEFAULT_WINDOW_DAYS, LEDGER_TITLE, collectLedgerRecords, extractPrNumberFromQueueBranch,
  findLastClosedAtMs, formatFlakyFollowupComment, formatFlakyIssueBody, formatFlakyIssueTitle,
  formatLedgerComment, formatLedgerIssueBody, issueMatchesFailure, selectEffectiveOccurrences,
  textContainsRunReference, type FailureOccurrence, type LedgerRecord,
} from "./ledger-format.ts";
import { dedupeFailureEntries, extractFailuresFromJobLog, isSummaryCheckJob, type FailureEntry } from "./log-parser.ts";

export interface RecordFlakyOptions {
  readonly client: LedgerGitHubClient;
  readonly runId: number;
  readonly nowIso: string;
  readonly windowDays: number;
  readonly threshold: number;
}
export interface RecordFlakyOutcome {
  readonly skippedReason: string | null;
  readonly ledgerIssueNumber: number | null;
  readonly wroteLedgerComment: boolean;
  readonly failureKeys: readonly string[];
  readonly createdIssueNumbers: readonly number[];
  readonly commentedIssueNumbers: readonly number[];
}

function resolveRecordedAtIso(run: WorkflowRunDetails, nowIso: string): string {
  const candidate = run.updatedAt ?? run.createdAt;
  return candidate !== null && Number.isFinite(Date.parse(candidate)) ? new Date(candidate).toISOString() : new Date(nowIso).toISOString();
}

const resolveOptionalPositiveInt = (values: ReadonlyMap<string, string>, name: string, fallback: number): number =>
  values.has(name) ? requirePositiveIntFlag(values, name) : fallback;

async function resolveCliClient(values: ReadonlyMap<string, string>): Promise<LedgerGitHubClient> {
  const apiBase = normalizeApiBase(values.get("api-base") ?? process.env["GITHUB_API_URL"]);
  const rawRepo = values.get("repo") ?? process.env["GITHUB_REPOSITORY"];
  const rawToken = process.env["GITHUB_TOKEN"]?.trim() ?? process.env["GH_TOKEN"]?.trim();
  if (rawRepo !== undefined && rawRepo.trim().length > 0 && rawToken !== undefined && rawToken.length > 0) {
    return { repo: parseGitHubRepoSlug(rawRepo), token: AuthTokenSchema.parse(rawToken), apiBase };
  }
  const fallback = await resolveGitHubCredentialsAndRepo(process.cwd());
  return {
    repo: rawRepo !== undefined && rawRepo.trim().length > 0 ? parseGitHubRepoSlug(rawRepo) : fallback.repo,
    token: fallback.token,
    apiBase,
  };
}

function resolveNowIso(values: ReadonlyMap<string, string>): string {
  const rawNow = values.get("now");
  if (rawNow === undefined) return new Date().toISOString();
  const ms = Date.parse(rawNow);
  if (!Number.isFinite(ms)) throw new Error(`参数 --now 必须是合法 ISO 时间，当前为 "${rawNow}"`);
  return new Date(ms).toISOString();
}

const skippedOutcome = (skippedReason: string): RecordFlakyOutcome => ({
  skippedReason, ledgerIssueNumber: null, wroteLedgerComment: false,
  failureKeys: [], createdIssueNumbers: [], commentedIssueNumbers: [],
});

async function collectFailuresFromRun(client: LedgerGitHubClient, runId: number): Promise<readonly FailureEntry[]> {
  const jobs = await listWorkflowRunJobs(client, runId);
  const failingJobs = jobs.filter((job) => job.conclusion === "failure" && !isSummaryCheckJob(job.name));
  const extracted: FailureEntry[] = [];
  for (const job of failingJobs) {
    extracted.push(...extractFailuresFromJobLog(job.name, await downloadJobLog(client, job.id)));
  }
  return dedupeFailureEntries(extracted);
}

async function syncLedgerIssueEntry(
  client: LedgerGitHubClient,
  currentRecord: LedgerRecord,
): Promise<{ readonly ledgerIssueNumber: number; readonly wroteLedgerComment: boolean; readonly allRecords: readonly LedgerRecord[] }> {
  let ledgerIssue = await findLedgerIssue(client, LEDGER_TITLE);
  ledgerIssue ??= await createRepoIssue(client, { title: LEDGER_TITLE, body: formatLedgerIssueBody() });
  const existingComments = await listIssueComments(client, ledgerIssue.number);
  const existingRecords = collectLedgerRecords(existingComments.map((comment) => comment.body));
  const alreadyRecorded = existingRecords.some((rec) => rec.runId === currentRecord.runId);
  if (!alreadyRecorded) {
    const repoSlug = `${client.repo.owner}/${client.repo.repo}`;
    await createIssueComment(client, ledgerIssue.number, formatLedgerComment(repoSlug, currentRecord));
  }
  return {
    ledgerIssueNumber: ledgerIssue.number,
    wroteLedgerComment: !alreadyRecorded,
    allRecords: alreadyRecorded ? existingRecords : [...existingRecords, currentRecord],
  };
}

async function reconcileFailureIssue(params: {
  readonly client: LedgerGitHubClient;
  readonly ledgerIssueNumber: number;
  readonly allRecords: readonly LedgerRecord[];
  readonly currentOccurrence: FailureOccurrence;
  readonly failure: FailureEntry;
  readonly nowMs: number;
  readonly windowDays: number;
  readonly threshold: number;
}): Promise<{ readonly created: number | null; readonly commented: number | null }> {
  const repoSlug = `${params.client.repo.owner}/${params.client.repo.repo}`;
  const candidates = await searchMatchingFlakyIssues(params.client, params.failure.displayName, params.failure.key);
  const matched = candidates.filter((issue) => issueMatchesFailure(issue, params.ledgerIssueNumber, params.failure));
  const openIssue = matched.find((issue) => issue.state === "open");
  if (openIssue !== undefined) {
    const comments = await listIssueComments(params.client, openIssue.number);
    const existingText = [openIssue.body, ...comments.map((c) => c.body)].join("\n");
    if (textContainsRunReference(existingText, params.currentOccurrence.runId)) return { created: null, commented: null };
    await createIssueComment(params.client, openIssue.number, formatFlakyFollowupComment({
      repoSlug, failure: params.failure, occurrence: params.currentOccurrence,
    }));
    return { created: null, commented: openIssue.number };
  }
  const effective = selectEffectiveOccurrences({
    records: params.allRecords, failureKey: params.failure.key,
    nowMs: params.nowMs, windowDays: params.windowDays, lastClosedAtMs: findLastClosedAtMs(matched),
  });
  if (effective.length < params.threshold) return { created: null, commented: null };
  const created = await createRepoIssue(params.client, {
    title: formatFlakyIssueTitle(params.failure),
    body: formatFlakyIssueBody({ repoSlug, failure: params.failure, windowDays: params.windowDays, occurrences: effective }),
    labels: ["ready-for-agent"],
  });
  return { created: created.number, commented: null };
}

/**
 * 读取指定失败 merge_group 运行的 job 日志，幂等记入台账并在窗口内达到阈值时自动开单或追加评论。
 */
export async function recordMergeQueueFlaky(options: RecordFlakyOptions): Promise<RecordFlakyOutcome> {
  const { client, runId, windowDays, threshold } = options;
  const run = await fetchWorkflowRunDetails(client, runId);
  if (run.event !== "merge_group") return skippedOutcome(`run ${String(runId)} 的触发事件为 "${run.event}"，不是 merge_group，跳过。`);
  if (run.conclusion !== "failure") return skippedOutcome(`run ${String(runId)} 的结论为 "${run.conclusion ?? "unknown"}"，不是 failure，跳过。`);
  const failures = await collectFailuresFromRun(client, runId);
  if (failures.length === 0) return skippedOutcome(`run ${String(runId)} 没有非 check 的失败 job，跳过。`);
  const recordedAt = resolveRecordedAtIso(run, options.nowIso);
  const prNumber = extractPrNumberFromQueueBranch(run.headBranch) ?? run.pullRequestNumbers[0] ?? null;
  const currentRecord: LedgerRecord = {
    version: 1, runId: run.id, recordedAt, headBranch: run.headBranch, headSha: run.headSha, prNumber, failures: [...failures],
  };
  const ledger = await syncLedgerIssueEntry(client, currentRecord);
  const currentOccurrence: FailureOccurrence = {
    runId: currentRecord.runId, recordedAt, recordedAtMs: Date.parse(recordedAt),
    headBranch: currentRecord.headBranch, prNumber: currentRecord.prNumber,
  };
  const nowMs = Date.parse(options.nowIso);
  const createdIssueNumbers: number[] = [];
  const commentedIssueNumbers: number[] = [];
  for (const failure of failures) {
    const res = await reconcileFailureIssue({
      client, ledgerIssueNumber: ledger.ledgerIssueNumber, allRecords: ledger.allRecords,
      currentOccurrence, failure, nowMs, windowDays, threshold,
    });
    if (res.created !== null) createdIssueNumbers.push(res.created);
    if (res.commented !== null) commentedIssueNumbers.push(res.commented);
  }
  return {
    skippedReason: null, ledgerIssueNumber: ledger.ledgerIssueNumber, wroteLedgerComment: ledger.wroteLedgerComment,
    failureKeys: failures.map((f) => f.key), createdIssueNumbers, commentedIssueNumbers,
  };
}

async function runCli(): Promise<void> {
  const { values } = parseFlagArgs(process.argv.slice(2));
  const runId = requirePositiveIntFlag(values, "run-id");
  const outcome = await recordMergeQueueFlaky({
    client: await resolveCliClient(values), runId, nowIso: resolveNowIso(values),
    windowDays: resolveOptionalPositiveInt(values, "days", DEFAULT_WINDOW_DAYS),
    threshold: resolveOptionalPositiveInt(values, "threshold", DEFAULT_THRESHOLD),
  });
  if (outcome.skippedReason !== null) {
    process.stdout.write(`${outcome.skippedReason}\n`);
    return;
  }
  const createdText = outcome.createdIssueNumbers.length > 0 ? outcome.createdIssueNumbers.map((n) => `#${String(n)}`).join("、") : "无";
  const commentedText = outcome.commentedIssueNumbers.length > 0 ? outcome.commentedIssueNumbers.map((n) => `#${String(n)}`).join("、") : "无";
  process.stdout.write([
    `合并队列偶发失败台账已处理 run ${String(runId)}（台账 #${String(outcome.ledgerIssueNumber)}，${outcome.wroteLedgerComment ? "已写入新评论" : "已存在，幂等跳过评论"}）。`,
    `提取失败项 ${String(outcome.failureKeys.length)} 个：${outcome.failureKeys.join("、")}`,
    `新开偶发失败工单：${createdText}`,
    `追加评论到已有工单：${commentedText}`,
  ].join("\n") + "\n");
}

runCliIfMain(import.meta.url, "合并队列偶发失败台账", () =>
  runCli().catch((err: unknown) => {
    process.stderr.write(`合并队列偶发失败台账执行失败：${formatUnknownError(err)}\n`);
    process.exitCode = 1;
  }),
);
