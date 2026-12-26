import { z } from "zod";
import { formatUnknownError, runCliIfMain } from "../../quality/check-shared.ts";
import { resolveGitHubCredentialsAndRepo } from "../../quality/stopgap-github.ts";
import { parseFlagArgs, requirePositiveIntFlag } from "../pr-policy/cli-args.ts";
import {
  BUG_LABEL,
  CHECK_ADJUSTMENT_LABEL,
  extractClosingIssueNumbers,
  type LinkedIssueRecord,
} from "../pr-policy/policy.ts";
import {
  fetchIssueDetails,
  fetchPullRequestDetails,
  type GitHubApiClientOptions,
} from "./github-api.ts";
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

const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";
const EditedAtSchema = z.iso.datetime({ offset: true });

export interface LinkedIssueKinds {
  readonly isBug: boolean;
  readonly isCheckAdjustment: boolean;
}

export interface PrEditSyncOutcome {
  readonly ok: boolean;
  readonly prNumber: number;
  readonly shouldRerun: boolean;
  readonly triggeredRunIds: readonly number[];
  readonly skippedMessages: readonly string[];
  readonly errors: readonly string[];
}

function parseEditedAt(raw: string): number {
  const parsed = EditedAtSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `PR 编辑时间（--edited-at）必须是 ISO 时间，例如 2026-12-25T00:00:00Z，当前为 "${raw}"`,
    );
  }
  return Date.parse(parsed.data);
}

/** 判定一组关联工单里是否包含 bug 单或 check-adjustment 单。 */
export function classifyLinkedIssueKinds(
  issues: readonly LinkedIssueRecord[],
): LinkedIssueKinds {
  const valid = issues.filter(
    (item): item is Extract<LinkedIssueRecord, { readonly kind: "issue" }> =>
      item.kind === "issue",
  );
  return {
    isBug: valid.some((issue) => issue.labels.includes(BUG_LABEL)),
    isCheckAdjustment: valid.some((issue) =>
      issue.labels.includes(CHECK_ADJUSTMENT_LABEL),
    ),
  };
}

/** 对比编辑前后「是不是 bug 单」「是不是检查调整单」是否有变化。 */
export function didLinkedIssueKindsChange(
  before: LinkedIssueKinds,
  after: LinkedIssueKinds,
): boolean {
  return (
    before.isBug !== after.isBug ||
    before.isCheckAdjustment !== after.isCheckAdjustment
  );
}

function hasSameIssueNumbers(
  beforeNums: readonly number[],
  afterNums: readonly number[],
): boolean {
  return (
    beforeNums.length === afterNums.length &&
    beforeNums.every((num, index) => num === afterNums[index])
  );
}

async function shouldRerunForBodyChange(params: {
  readonly client: GitHubApiClientOptions;
  readonly previousBody: string;
  readonly currentBody: string;
}): Promise<{ readonly rerun: boolean; readonly reason: string }> {
  const beforeNums = extractClosingIssueNumbers(params.previousBody, params.client.repo);
  const afterNums = extractClosingIssueNumbers(params.currentBody, params.client.repo);
  if (hasSameIssueNumbers(beforeNums, afterNums)) {
    return { rerun: false, reason: "关联工单编号未变，无需重跑 ci.yml。" };
  }

  const allNums = [...new Set([...beforeNums, ...afterNums])];
  const entries = await Promise.all(
    allNums.map(async (num) => [num, await fetchIssueDetails(params.client, num)] as const),
  );
  const byNum = new Map<number, LinkedIssueRecord>(entries);
  const failedLookups = entries.filter(([, record]) => record.kind === "error");
  if (failedLookups.length > 0) {
    const numsText = failedLookups.map(([num]) => `#${String(num)}`).join("、");
    return { rerun: true, reason: `读取关联工单 ${numsText} 标签失败，按安全默认重跑 ci.yml。` };
  }

  const beforeKinds = classifyLinkedIssueKinds(
    beforeNums.map((num) => byNum.get(num)).filter((item): item is LinkedIssueRecord => item !== undefined),
  );
  const afterKinds = classifyLinkedIssueKinds(
    afterNums.map((num) => byNum.get(num)).filter((item): item is LinkedIssueRecord => item !== undefined),
  );
  if (!didLinkedIssueKindsChange(beforeKinds, afterKinds)) {
    return {
      rerun: false,
      reason: `关联工单的 ${BUG_LABEL} / ${CHECK_ADJUSTMENT_LABEL} 类型未变，无需重跑 ci.yml。`,
    };
  }
  return {
    rerun: true,
    reason: `关联工单类型变化（${BUG_LABEL}: ${String(beforeKinds.isBug)} -> ${String(afterKinds.isBug)}，${CHECK_ADJUSTMENT_LABEL}: ${String(beforeKinds.isCheckAdjustment)} -> ${String(afterKinds.isCheckAdjustment)}），需要重跑 ci.yml。`,
  };
}

type RoundResult =
  | { readonly kind: "handled"; readonly headSha: string; readonly runs: readonly HandledRun[] }
  | { readonly kind: "unreadable"; readonly headSha: string; readonly reason: string };

interface PrEditSyncJob {
  readonly client: GitHubApiClientOptions;
  readonly prNumber: number;
  readonly editedAtMs: number;
  readonly plan: WaitPlan;
}

async function runCiRound(
  job: PrEditSyncJob,
  headSha: string,
  earlier: readonly HandledRun[],
): Promise<RoundResult> {
  const context = {
    client: job.client,
    prNumber: job.prNumber,
    labelChangedAtMs: job.editedAtMs,
    plan: job.plan,
  };
  try {
    const ciRuns = (await listLatestCheckRuns(job.client, headSha)).filter(
      (run) => run.path === CI_WORKFLOW_PATH,
    );
    const runs = await Promise.all(
      ciRuns.map(async (run) => ({
        run,
        outcome: await handleLatestRun(context, run, earlier),
      })),
    );
    return { kind: "handled", headSha, runs };
  } catch (err: unknown) {
    return { kind: "unreadable", headSha, reason: formatUnknownError(err) };
  }
}

async function reportPrEditResult(
  job: PrEditSyncJob,
  last: RoundResult,
): Promise<{ readonly skippedMessages: readonly string[]; readonly errors: readonly string[] }> {
  const skippedMessages: string[] = [];
  const errors: string[] = [];
  const notices: RerunFailureNotice[] = [];
  const prLabel = `PR #${String(job.prNumber)}`;
  if (last.kind === "unreadable") {
    errors.push(`${prLabel} 没能核对 ci.yml 检查：${last.reason}`);
    notices.push(describeUnreadableRuns(last.headSha, last.reason));
  } else if (last.runs.length === 0) {
    skippedMessages.push(`${prLabel}（${last.headSha.slice(0, 8)}）尚无历史 ci.yml 运行记录。`);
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
  const commented = await commentOnFailedReruns({
    client: job.client,
    prNumber: job.prNumber,
    issueNumber: 0,
    labelName: "PR 关联工单类型",
    heading: "这个 PR 的关联工单类型变了，ci.yml 需要按新关联的工单重跑，但自动重跑没有成功，需要有人手动补一下：",
    notices,
  });
  return {
    skippedMessages: [...skippedMessages, ...commented.notes],
    errors: [...errors, ...commented.errors],
  };
}

/** 当 PR 编辑导致关联工单类型变化时，复用 rerun-after-label-change 重跑 ci.yml；失败则留言说明。 */
export async function syncPrEditToCi(params: {
  readonly client: GitHubApiClientOptions;
  readonly prNumber: number;
  readonly editedAt: string;
  readonly hasBodyChange: boolean;
  readonly previousBody: string;
  readonly waitOptions?: WaitRunCompletionOptions;
}): Promise<PrEditSyncOutcome> {
  const editedAtMs = parseEditedAt(params.editedAt);
  if (!params.hasBodyChange) {
    return {
      ok: true,
      prNumber: params.prNumber,
      shouldRerun: false,
      triggeredRunIds: [],
      skippedMessages: ["仅修改标题，正文未变，无需重跑 ci.yml。"],
      errors: [],
    };
  }

  const pr = await fetchPullRequestDetails(params.client, params.prNumber);
  if (pr.closed) {
    return {
      ok: true,
      prNumber: params.prNumber,
      shouldRerun: false,
      triggeredRunIds: [],
      skippedMessages: [`PR #${String(params.prNumber)} 已经关掉，不再处理。`],
      errors: [],
    };
  }

  const decision = await shouldRerunForBodyChange({
    client: params.client,
    previousBody: params.previousBody,
    currentBody: pr.body,
  });
  if (!decision.rerun) {
    return {
      ok: true,
      prNumber: params.prNumber,
      shouldRerun: false,
      triggeredRunIds: [],
      skippedMessages: [decision.reason],
      errors: [],
    };
  }

  const job: PrEditSyncJob = {
    client: params.client,
    prNumber: params.prNumber,
    editedAtMs,
    plan: createWaitPlan(params.waitOptions ?? {}),
  };
  const first = await runCiRound(job, pr.headSha, []);
  const firstRuns = first.kind === "handled" ? first.runs : [];
  let latestPr: { readonly closed: boolean; readonly headSha: string } = pr;
  const notes: string[] = [];
  try {
    latestPr = await fetchPullRequestDetails(params.client, params.prNumber);
  } catch (err: unknown) {
    notes.push(`收尾时没查到 PR #${String(params.prNumber)} 的现状，按开头的提交核对：${formatUnknownError(err)}`);
  }
  const last = latestPr.closed
    ? { kind: "handled" as const, headSha: latestPr.headSha, runs: [] }
    : await runCiRound(job, latestPr.headSha, firstRuns);
  const lastRuns = last.kind === "handled" ? last.runs : [];
  const restarted = [...firstRuns, ...lastRuns].filter(({ outcome }) => outcome.kind === "restarted");
  const triggeredRunIds = [...new Set(restarted.map(({ run }) => run.id))];
  if (latestPr.closed) {
    return {
      ok: true,
      prNumber: params.prNumber,
      shouldRerun: true,
      triggeredRunIds,
      skippedMessages: [decision.reason, ...notes, `PR #${String(params.prNumber)} 已经关掉，不再处理。`],
      errors: [],
    };
  }
  const useFirst = last.kind === "unreadable" && first.kind === "handled";
  const report = await reportPrEditResult(job, useFirst ? first : last);
  return {
    ok: report.errors.length === 0,
    prNumber: params.prNumber,
    shouldRerun: true,
    triggeredRunIds,
    skippedMessages: [decision.reason, ...notes, ...report.skippedMessages],
    errors: report.errors,
  };
}

async function runCli(): Promise<void> {
  const { values } = parseFlagArgs(process.argv.slice(2));
  const prNumber = requirePositiveIntFlag(values, "pr");
  const editedAt = values.get("edited-at") ?? "";
  parseEditedAt(editedAt);
  const hasBodyChange = process.env["HAS_BODY_CHANGE"] === "true";
  const previousBody = process.env["PREVIOUS_BODY"] ?? "";
  const creds = await resolveGitHubCredentialsAndRepo(process.cwd());
  const outcome = await syncPrEditToCi({
    client: { repo: creds.repo, token: creds.token },
    prNumber,
    editedAt,
    hasBodyChange,
    previousBody,
  });
  process.stdout.write(
    `PR #${String(outcome.prNumber)} 编辑同步完成：需要重跑=${String(outcome.shouldRerun)}，已触发重跑 ${String(outcome.triggeredRunIds.length)} 个工作流。\n`,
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

runCliIfMain(import.meta.url, "PR 编辑同步 CI", () =>
  runCli().catch((err: unknown) => {
    process.stderr.write(`PR 编辑同步 CI 执行失败：${formatUnknownError(err)}\n`);
    process.exitCode = 1;
  }),
);
