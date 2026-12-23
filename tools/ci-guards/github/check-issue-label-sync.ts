import { z } from "zod";
import { formatUnknownError, runCliIfMain } from "../../quality/check-shared.ts";
import { parseFlagArgs, requirePositiveIntFlag } from "../pr-policy/cli-args.ts";
import {
  listOpenPullRequests,
  type OpenPullRequestSummary,
} from "./github-actions-api.ts";
import { fetchPullRequestDetails, type GitHubApiClientOptions } from "./github-api.ts";
import {
  commentOnFailedReruns,
  describeFailedRun,
  describeUnreadableRuns,
  type RerunFailureNotice,
} from "./label-sync-comment.ts";
import {
  createWaitPlan,
  handleLatestRun,
  listLatestCheckRuns,
  type HandledRun,
  type WaitPlan,
  type WaitRunCompletionOptions,
} from "./rerun-after-label-change.ts";
import {
  WATCHED_ISSUE_LABELS,
  extractClosingIssueNumbers,
} from "../pr-policy/policy.ts";
import { resolveGitHubCredentialsAndRepo } from "../../quality/stopgap-github.ts";

/** 列 PR 失败时不知道该在哪个 PR 上留言，只能再试：隔 5 秒一次，躲过接口偶尔的一次出错。 */
const LIST_PRS_ATTEMPTS = 3;
const LIST_PRS_RETRY_MS = 5_000;

const LabelChangedAtSchema = z.iso.datetime({ offset: true });

export interface LabelSyncOutcome {
  readonly ok: boolean;
  readonly issueNumber: number;
  readonly labelName: string;
  readonly matchedPrNumbers: readonly number[];
  readonly triggeredRunIds: readonly number[];
  readonly skippedMessages: readonly string[];
  readonly errors: readonly string[];
}

function parseLabelChangedAt(raw: string): number {
  const parsed = LabelChangedAtSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `标签变动时间（--changed-at）必须是 ISO 时间，例如 2026-12-23T00:00:00Z，当前为 "${raw}"`,
    );
  }
  return Date.parse(parsed.data);
}

interface LabelSyncJob {
  readonly client: GitHubApiClientOptions;
  readonly issueNumber: number;
  readonly labelName: string;
  readonly labelChangedAtMs: number;
  readonly plan: WaitPlan;
}

interface PrSyncReport {
  readonly triggeredRunIds: readonly number[];
  readonly skippedMessages: readonly string[];
  readonly errors: readonly string[];
}

type RoundResult =
  | { readonly kind: "handled"; readonly headSha: string; readonly runs: readonly HandledRun[] }
  | { readonly kind: "unreadable"; readonly headSha: string; readonly reason: string };

/** 把这个提交上两个工作流最新的一遍各处理一次；earlier 是上一轮的结果。 */
async function runRound(
  job: LabelSyncJob,
  pr: { readonly number: number; readonly headSha: string },
  earlier: readonly HandledRun[],
): Promise<RoundResult> {
  const { headSha } = pr;
  const { client, labelChangedAtMs, plan } = job;
  const context = { client, prNumber: pr.number, labelChangedAtMs, plan };
  try {
    const latestRuns = await listLatestCheckRuns(client, headSha);
    const runs = await Promise.all(
      latestRuns.map(async (run) => ({
        run,
        outcome: await handleLatestRun(context, run, earlier),
      })),
    );
    return { kind: "handled", headSha, runs };
  } catch (err: unknown) {
    return { kind: "unreadable", headSha, reason: formatUnknownError(err) };
  }
}

async function readCurrentHead(
  job: LabelSyncJob,
  pr: OpenPullRequestSummary,
): Promise<{ readonly closed: boolean; readonly headSha: string; readonly notes: readonly string[] }> {
  try {
    const { closed, headSha } = await fetchPullRequestDetails(job.client, pr.number);
    return { closed, headSha, notes: [] };
  } catch (err: unknown) {
    const note = `收尾时没查到 PR #${String(pr.number)} 的现状，按开头的提交核对：${formatUnknownError(err)}`;
    return { closed: false, headSha: pr.headSha, notes: [note] };
  }
}

async function reportPr(
  job: LabelSyncJob,
  prNumber: number,
  last: RoundResult,
): Promise<Omit<PrSyncReport, "triggeredRunIds">> {
  const skippedMessages: string[] = [];
  const errors: string[] = [];
  const notices: RerunFailureNotice[] = [];
  const prLabel = `PR #${String(prNumber)}`;
  if (last.kind === "unreadable") {
    errors.push(`${prLabel} 没能核对检查：${last.reason}`);
    notices.push(describeUnreadableRuns(last.headSha, last.reason));
  } else if (last.runs.length === 0) {
    skippedMessages.push(
      `${prLabel}（${last.headSha.slice(0, 8)}）尚无历史 ci/pr-policy-guard 运行记录。`,
    );
  }
  for (const { run, outcome } of last.kind === "handled" ? last.runs : []) {
    const label = `${prLabel} 的 ${run.path}（run ${String(run.id)}）`;
    if (outcome.kind === "untouched") {
      skippedMessages.push(`${label}${outcome.note}。`);
    } else if (outcome.kind === "failed") {
      errors.push(`重跑 ${label}失败：${outcome.reason}`);
      notices.push(describeFailedRun(outcome));
    }
  }
  const { client, issueNumber, labelName } = job;
  const commented = await commentOnFailedReruns({ client, prNumber, issueNumber, labelName, notices });
  return {
    skippedMessages: [...skippedMessages, ...commented.notes],
    errors: [...errors, ...commented.errors],
  };
}

/**
 * 处理两轮。读完状态到动手之间，别人可能推了提交、改了正文或重跑过，所以第一轮做完，
 * 照 PR 现在的头提交再核一次：不是「晚于标签、没被取消」的补一次重跑，只补这一次。
 * 只有第二轮还没跑成的才报错、留言。
 */
async function syncOnePr(job: LabelSyncJob, pr: OpenPullRequestSummary): Promise<PrSyncReport> {
  const first = await runRound(job, pr, []);
  const firstRuns = first.kind === "handled" ? first.runs : [];
  const now = await readCurrentHead(job, pr);
  const last: RoundResult = now.closed
    ? { kind: "handled", headSha: now.headSha, runs: [] }
    : await runRound(job, { number: pr.number, headSha: now.headSha }, firstRuns);
  const lastRuns = last.kind === "handled" ? last.runs : [];
  const restarted = [...firstRuns, ...lastRuns].filter(({ outcome }) => outcome.kind === "restarted");
  const triggeredRunIds = [...new Set(restarted.map(({ run }) => run.id))];
  if (now.closed) {
    return { triggeredRunIds, skippedMessages: [`PR #${String(pr.number)} 已经关掉，不再处理。`], errors: [] };
  }
  const notes = [...now.notes];
  // 收尾没查到检查的，第一轮做过什么就照实报什么。
  const useFirst = last.kind === "unreadable" && first.kind === "handled";
  if (useFirst) notes.push(`PR #${String(pr.number)} 收尾没核对成，以第一轮为准：${last.reason}`);
  const report = await reportPr(job, pr.number, useFirst ? first : last);
  return { ...report, triggeredRunIds, skippedMessages: [...notes, ...report.skippedMessages] };
}

async function listOpenPrsWithRetry(
  client: GitHubApiClientOptions,
  plan: WaitPlan,
): Promise<readonly OpenPullRequestSummary[]> {
  for (let attempt = 1; attempt < LIST_PRS_ATTEMPTS; attempt += 1) {
    try {
      return await listOpenPullRequests(client);
    } catch (err: unknown) {
      process.stderr.write(`${formatUnknownError(err)}，稍后再试\n`);
      await plan.sleep(LIST_PRS_RETRY_MS);
    }
  }
  return listOpenPullRequests(client);
}

/** labelChangedAt 是标签变动的时间：晚于它才开始的检查本来就读得到新标签，不碰。 */
export async function syncIssueLabelChangeToOpenPrs(params: {
  readonly client: GitHubApiClientOptions;
  readonly issueNumber: number;
  readonly labelName: string;
  readonly labelChangedAt: string;
  readonly waitOptions?: WaitRunCompletionOptions;
}): Promise<LabelSyncOutcome> {
  const labelChangedAtMs = parseLabelChangedAt(params.labelChangedAt);
  const { client, issueNumber, labelName } = params;
  if (!WATCHED_ISSUE_LABELS.has(labelName)) {
    return {
      ok: true,
      issueNumber,
      labelName,
      matchedPrNumbers: [],
      triggeredRunIds: [],
      skippedMessages: [`标签 "${labelName}" 不影响 CI 守卫策略，无需重跑。`],
      errors: [],
    };
  }

  const plan = createWaitPlan(params.waitOptions ?? {});
  const job: LabelSyncJob = { client, issueNumber, labelName, labelChangedAtMs, plan };
  const openPrs = await listOpenPrsWithRetry(client, plan);
  const matchedPrs = openPrs.filter((pr) =>
    extractClosingIssueNumbers(pr.body, client.repo).includes(issueNumber),
  );
  const reports = await Promise.all(matchedPrs.map((pr) => syncOnePr(job, pr)));
  const errors = reports.flatMap((report) => report.errors);
  return {
    ok: errors.length === 0,
    issueNumber,
    labelName,
    matchedPrNumbers: matchedPrs.map((pr) => pr.number),
    triggeredRunIds: reports.flatMap((report) => report.triggeredRunIds),
    skippedMessages: reports.flatMap((report) => report.skippedMessages),
    errors,
  };
}

async function runCli(): Promise<void> {
  const { values } = parseFlagArgs(process.argv.slice(2));
  const issueNumber = requirePositiveIntFlag(values, "issue");
  const labelName = values.get("label");
  if (labelName === undefined || labelName.length === 0) {
    throw new Error("参数 --label 不能为空");
  }
  const labelChangedAt = values.get("changed-at") ?? "";
  parseLabelChangedAt(labelChangedAt);
  const creds = await resolveGitHubCredentialsAndRepo(process.cwd());
  const outcome = await syncIssueLabelChangeToOpenPrs({
    client: { repo: creds.repo, token: creds.token },
    issueNumber,
    labelName,
    labelChangedAt,
  });
  const prSummary =
    outcome.matchedPrNumbers.length > 0
      ? outcome.matchedPrNumbers.map((n) => `#${String(n)}`).join("、")
      : "无";
  process.stdout.write(
    `工单 #${String(outcome.issueNumber)} 标签 "${outcome.labelName}" 变更同步完成：命中 ${String(outcome.matchedPrNumbers.length)} 个未关闭 PR（${prSummary}），已触发重跑 ${String(outcome.triggeredRunIds.length)} 个工作流。\n`,
  );
  for (const msg of outcome.skippedMessages) {
    process.stdout.write(`- ${msg}\n`);
  }
  if (!outcome.ok) {
    for (const err of outcome.errors) {
      process.stderr.write(`错误：${err}\n`);
    }
    process.exitCode = 1;
  }
}

runCliIfMain(import.meta.url, "工单标签变动同步 PR CI", () =>
  runCli().catch((err: unknown) => {
    process.stderr.write(
      `工单标签变动同步 PR CI 执行失败：${formatUnknownError(err)}\n`,
    );
    process.exitCode = 1;
  }),
);
