import { z } from "zod";
import { formatUnknownError, runCliIfMain } from "../../quality/check-shared.ts";
import { resolveGitHubCredentialsAndRepo } from "../../quality/stopgap-github.ts";
import { parseFlagArgs, requirePositiveIntFlag } from "../pr-policy/cli-args.ts";
import {
  CHECK_ADJUSTMENT_LABEL,
  evaluatePrPolicy,
  extractClosingIssueNumbers,
  type LinkedIssueRecord,
} from "../pr-policy/policy.ts";
import {
  fetchApiFieldDiffs,
  listWorkflowRunJobs,
  type WorkflowJobSummary,
} from "./github-actions-api.ts";
import {
  fetchIssueDetails,
  fetchPullRequestDetails,
  fetchPullRequestFiles,
  type GitHubApiClientOptions,
  type PullRequestDetails,
} from "./github-api.ts";
import {
  commentOnFailedReruns,
  describeUnreadablePr,
} from "./label-sync-comment.ts";
import {
  createWaitPlan,
  listLatestCheckRuns,
  type WaitPlan,
  type WaitRunCompletionOptions,
} from "./rerun-after-label-change.ts";
import {
  collectRunOutcomes,
  printSyncOutcome,
  runCheckRound,
  type CheckRoundResult,
} from "./rerun-sync-shared.ts";

const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";
const PR_GUARD_JOB_NAME = "pr-guard";
const BUG_REGRESSION_JOB_NAME = "bug-regression";
const STATIC_JOB_NAME = "static";
const EVALUATE_PR_STEP_NAME = "Evaluate PR linked issues and protected files";
const APPLY_NORMAL_CONFIG_STEP_NAME =
  "Apply base branch check configs and tools for normal PR";
const EditedAtSchema = z.iso.datetime({ offset: true });
const PR_EDIT_COMMENT_HEADING =
  "这个 PR 的正文修改后需要按新关联的工单重跑 ci.yml，但自动重跑没有成功，需要有人手动补一下：";
const PR_EDIT_UNREADABLE_HEADING =
  "没能核对这个 PR 的正文编辑是否需要重跑 ci.yml，请手动检查：";

interface RecognizedPolicy {
  readonly ok: boolean;
  readonly mode: string;
  readonly isBug: boolean;
}

type PolicyRecognitionResult =
  | { readonly kind: "recognized"; readonly policy: RecognizedPolicy }
  | { readonly kind: "pending" }
  | { readonly kind: "unrecognizable" };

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

function recognizeStaticMode(
  jobs: readonly WorkflowJobSummary[],
):
  | { readonly kind: "mode"; readonly mode: string }
  | { readonly kind: "pending" | "unrecognizable" } {
  const staticJob = jobs.find((job) => job.name === STATIC_JOB_NAME);
  const evaluateStep = staticJob?.steps.find(
    (step) => step.name === EVALUATE_PR_STEP_NAME,
  );
  if (evaluateStep === undefined || evaluateStep.status !== "completed") {
    return { kind: staticJob?.status === "completed" ? "unrecognizable" : "pending" };
  }
  if (evaluateStep.conclusion !== "success") {
    return { kind: "unrecognizable" };
  }
  const normalStep = staticJob?.steps.find(
    (step) => step.name === APPLY_NORMAL_CONFIG_STEP_NAME,
  );
  if (normalStep === undefined || normalStep.status !== "completed") {
    return { kind: staticJob?.status === "completed" ? "unrecognizable" : "pending" };
  }
  return {
    kind: "mode",
    mode: normalStep.conclusion === "skipped" ? CHECK_ADJUSTMENT_LABEL : "normal",
  };
}

/** 从最新一遍 ci.yml 的任务和步骤结果还原它开跑时认的策略。 */
function recognizePolicyFromJobs(
  jobs: readonly WorkflowJobSummary[],
  draft: boolean,
): PolicyRecognitionResult {
  const prGuard = jobs.find((job) => job.name === PR_GUARD_JOB_NAME);
  if (prGuard === undefined || prGuard.status !== "completed") {
    return { kind: "pending" };
  }
  if (prGuard.conclusion !== "success") {
    return { kind: "recognized", policy: { ok: false, mode: "normal", isBug: false } };
  }
  const staticResult = recognizeStaticMode(jobs);
  if (staticResult.kind !== "mode") {
    return staticResult;
  }
  if (draft) {
    return {
      kind: "recognized",
      policy: { ok: true, mode: staticResult.mode, isBug: false },
    };
  }
  const bugRegression = jobs.find((job) => job.name === BUG_REGRESSION_JOB_NAME);
  if (bugRegression === undefined) {
    return { kind: "pending" };
  }
  const isBug =
    bugRegression.status !== "completed" || bugRegression.conclusion !== "skipped";
  return {
    kind: "recognized",
    policy: { ok: true, mode: staticResult.mode, isBug },
  };
}

async function waitAndRecognizePolicy(params: {
  readonly client: GitHubApiClientOptions;
  readonly ciRunId: number;
  readonly ciRunCompleted: boolean;
  readonly draft: boolean;
  readonly plan: WaitPlan;
}): Promise<RecognizedPolicy | null> {
  const waitMs = params.plan.stages[0]?.waitMs ?? 0;
  const deadlineMs = Math.min(params.plan.now() + waitMs, params.plan.deadlineMs);
  for (;;) {
    const jobs = await listWorkflowRunJobs(params.client, params.ciRunId);
    const recognized = recognizePolicyFromJobs(jobs, params.draft);
    if (recognized.kind === "recognized") return recognized.policy;
    if (recognized.kind === "unrecognizable" || params.ciRunCompleted) return null;
    const remainingMs = deadlineMs - params.plan.now();
    if (remainingMs <= 0) return null;
    await params.plan.sleep(Math.min(params.plan.pollIntervalMs, remainingMs));
  }
}

function samePolicy(
  before: RecognizedPolicy,
  after: RecognizedPolicy,
  draft: boolean,
): boolean {
  if (before.ok !== after.ok) return false;
  if (!before.ok) return true;
  if (before.mode !== after.mode) return false;
  return draft || before.isBug === after.isBug;
}

async function evaluateCurrentBodyPolicy(params: {
  readonly client: GitHubApiClientOptions;
  readonly pr: PullRequestDetails;
}): Promise<{ readonly policy: RecognizedPolicy | null; readonly reason: string }> {
  const issueNumbers = extractClosingIssueNumbers(params.pr.body, params.client.repo);
  let linkedIssues: LinkedIssueRecord[];
  let filesRes;
  let diffs;
  try {
    [linkedIssues, filesRes] = await Promise.all([
      Promise.all(issueNumbers.map((num) => fetchIssueDetails(params.client, num))),
      fetchPullRequestFiles(params.client, params.pr.number, params.pr.changedFilesCount),
    ]);
    diffs = await fetchApiFieldDiffs({
      client: params.client,
      baseSha: params.pr.baseSha,
      headSha: params.pr.headSha,
      filesRes,
    });
  } catch (err: unknown) {
    return {
      policy: null,
      reason: `读取 PR #${String(params.pr.number)} 变更文件失败（${formatUnknownError(err)}），按安全默认重跑 ci.yml。`,
    };
  }
  const failedNums = linkedIssues
    .filter((item): item is Extract<LinkedIssueRecord, { readonly kind: "error" }> => item.kind === "error")
    .map((item) => `#${String(item.number)}`);
  if (failedNums.length > 0) {
    return {
      policy: null,
      reason: `读取关联工单 ${failedNums.join("、")} 标签失败，按安全默认重跑 ci.yml。`,
    };
  }
  const { ok, mode, isBug } = evaluatePrPolicy({
    linkedIssues,
    changedFiles: filesRes.changedFiles,
    packageJsonDiffs: diffs.packageJsonDiffs,
    pnpmWorkspaceDiff: diffs.pnpmWorkspaceDiff,
    prMerged: params.pr.merged,
  });
  return { policy: { ok, mode, isBug }, reason: "" };
}

async function shouldRerunForCurrentBody(params: {
  readonly client: GitHubApiClientOptions;
  readonly pr: PullRequestDetails;
  readonly plan: WaitPlan;
}): Promise<{ readonly rerun: boolean; readonly reason: string }> {
  const current = await evaluateCurrentBodyPolicy({
    client: params.client,
    pr: params.pr,
  });
  if (current.policy === null) {
    return { rerun: true, reason: current.reason };
  }

  let ciRunId: number;
  let ciRunCompleted: boolean;
  try {
    const ciRun = (await listLatestCheckRuns(params.client, params.pr.headSha)).find(
      (run) => run.path === CI_WORKFLOW_PATH,
    );
    if (ciRun === undefined) {
      return { rerun: false, reason: `PR 当前提交尚无历史 ci.yml 运行记录，无需重跑。` };
    }
    ciRunId = ciRun.id;
    ciRunCompleted = ciRun.status === "completed";
  } catch (err: unknown) {
    return {
      rerun: true,
      reason: `查询最新一遍 ci.yml 失败（${formatUnknownError(err)}），按安全默认重跑。`,
    };
  }

  let before: RecognizedPolicy | null;
  try {
    before = await waitAndRecognizePolicy({
      client: params.client,
      ciRunId,
      ciRunCompleted,
      draft: params.pr.draft,
      plan: params.plan,
    });
  } catch (err: unknown) {
    return {
      rerun: true,
      reason: `读取最新一遍 ci.yml（run ${String(ciRunId)}）任务结果失败（${formatUnknownError(err)}），按安全默认重跑。`,
    };
  }
  if (before === null) {
    return {
      rerun: true,
      reason: `无法从最新一遍 ci.yml（run ${String(ciRunId)}）确认开跑时认的策略，按安全默认重跑。`,
    };
  }

  if (samePolicy(before, current.policy, params.pr.draft)) {
    return {
      rerun: false,
      reason: `当前正文认出的策略（ok=${String(current.policy.ok)}, mode=${current.policy.mode}, isBug=${String(current.policy.isBug)}, draft=${String(params.pr.draft)}）与最新一遍 ci.yml 一致，无需重跑。`,
    };
  }
  return {
    rerun: true,
    reason: `策略变化（ok: ${String(before.ok)} -> ${String(current.policy.ok)}，mode: ${before.mode} -> ${current.policy.mode}，isBug: ${String(before.isBug)} -> ${String(current.policy.isBug)}），需要重跑 ci.yml。`,
  };
}

interface PrEditSyncJob {
  readonly client: GitHubApiClientOptions;
  readonly prNumber: number;
  readonly editedAtMs: number;
  readonly plan: WaitPlan;
}

async function reportPrEditResult(
  job: PrEditSyncJob,
  last: CheckRoundResult,
): Promise<{ readonly skippedMessages: readonly string[]; readonly errors: readonly string[] }> {
  const { skippedMessages, errors, notices } = collectRunOutcomes({
    prNumber: job.prNumber,
    last,
    unreadableLabel: "没能核对 ci.yml 检查",
    missingRunsMessage: `PR #${String(job.prNumber)}（${last.headSha.slice(0, 8)}）尚无历史 ci.yml 运行记录。`,
  });
  const commented = await commentOnFailedReruns({
    client: job.client,
    prNumber: job.prNumber,
    issueNumber: 0,
    labelName: "PR 关联工单类型",
    heading: PR_EDIT_COMMENT_HEADING,
    notices,
  });
  return {
    skippedMessages: [...skippedMessages, ...commented.notes],
    errors: [...errors, ...commented.errors],
  };
}

async function handleUnreadablePr(
  client: GitHubApiClientOptions,
  prNumber: number,
  editedAt: string,
  err: unknown,
): Promise<PrEditSyncOutcome> {
  const reason = formatUnknownError(err);
  const commented = await commentOnFailedReruns({
    client,
    prNumber,
    issueNumber: 0,
    labelName: "PR 关联工单类型",
    heading: PR_EDIT_UNREADABLE_HEADING,
    notices: [describeUnreadablePr(prNumber, reason, editedAt)],
  });
  return {
    ok: false,
    prNumber,
    shouldRerun: true,
    triggeredRunIds: [],
    skippedMessages: commented.notes,
    errors: [`读取 PR #${String(prNumber)} 失败：${reason}`, ...commented.errors],
  };
}

/**
 * 当 PR 正文对应的 evaluatePrPolicy 结果与最新一遍 ci.yml 开跑时认的策略不一致时，
 * 复用 rerun-after-label-change 与 rerun-sync-shared 重跑 ci.yml；失败或读不到则留言说明。
 */
export async function syncPrEditToCi(params: {
  readonly client: GitHubApiClientOptions;
  readonly prNumber: number;
  readonly editedAt: string;
  readonly hasBodyChange: boolean;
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

  let pr;
  try {
    pr = await fetchPullRequestDetails(params.client, params.prNumber);
  } catch (err: unknown) {
    return handleUnreadablePr(params.client, params.prNumber, params.editedAt, err);
  }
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

  const plan = createWaitPlan(params.waitOptions ?? {});
  const decision = await shouldRerunForCurrentBody({
    client: params.client,
    pr,
    plan,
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
    plan,
  };
  const roundParams = {
    client: job.client,
    prNumber: job.prNumber,
    changedAtMs: job.editedAtMs,
    plan: job.plan,
    workflowPath: CI_WORKFLOW_PATH,
  };
  const first = await runCheckRound({ ...roundParams, headSha: pr.headSha, earlier: [] });
  const firstRuns = first.kind === "handled" ? first.runs : [];
  let latestPr: { readonly closed: boolean; readonly headSha: string } = pr;
  const notes: string[] = [];
  try {
    latestPr = await fetchPullRequestDetails(params.client, params.prNumber);
  } catch (err: unknown) {
    notes.push(`收尾时没查到 PR #${String(params.prNumber)} 的现状，按开头的提交核对：${formatUnknownError(err)}`);
  }
  const last: CheckRoundResult = latestPr.closed
    ? { kind: "handled", headSha: latestPr.headSha, runs: [] }
    : await runCheckRound({ ...roundParams, headSha: latestPr.headSha, earlier: firstRuns });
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
  if (useFirst) notes.push(`PR #${String(params.prNumber)} 收尾没核对成，以第一轮为准：${last.reason}`);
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
  const creds = await resolveGitHubCredentialsAndRepo(process.cwd());
  const outcome = await syncPrEditToCi({
    client: { repo: creds.repo, token: creds.token },
    prNumber,
    editedAt,
    hasBodyChange,
  });
  printSyncOutcome({
    summary: `PR #${String(outcome.prNumber)} 编辑同步完成：需要重跑=${String(outcome.shouldRerun)}，已触发重跑 ${String(outcome.triggeredRunIds.length)} 个工作流。`,
    skippedMessages: outcome.skippedMessages,
    errors: outcome.errors,
    ok: outcome.ok,
  });
}

runCliIfMain(import.meta.url, "PR 编辑同步 CI", () =>
  runCli().catch((err: unknown) => {
    process.stderr.write(`PR 编辑同步 CI 执行失败：${formatUnknownError(err)}\n`);
    process.exitCode = 1;
  }),
);
