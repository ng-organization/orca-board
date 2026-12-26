import { fetchApiFieldDiffs, listWorkflowRunJobs } from "../github/github-actions-api.ts";
import {
  fetchIssueDetails,
  fetchPullRequestDetails,
  fetchPullRequestFiles,
  type GitHubApiClientOptions,
} from "../github/github-api.ts";
import {
  fetchBranchRules,
  type BranchRule,
} from "../github/github-merge-group-api.ts";
import { listLatestCheckRuns } from "../github/rerun-after-label-change.ts";
import {
  evaluatePrPolicy,
  extractClosingIssueNumbers,
  type PrPolicyEvaluation,
} from "./policy.ts";

const REFS_HEADS_PREFIX = "refs/heads/";
const QUEUE_HEAD_REF_RE = /^(?:refs\/heads\/)?gh-readonly-queue\/(.+)\/pr-([1-9]\d*)-([0-9a-f]+)$/u;
const ANY_PR_TOKEN_RE = /\bpr-\d+\b/giu;
const CI_WORKFLOW_PATH = ".github/workflows/ci.yml";
const BUG_REGRESSION_JOB_NAME = "bug-regression";

export interface ApiPullRequestEvaluationResult {
  readonly prNumber: number;
  readonly baseSha: string;
  readonly headSha: string;
  readonly evaluation: PrPolicyEvaluation;
}

export interface MergeGroupEvaluationResult {
  readonly ok: boolean;
  readonly branch: string;
  readonly prNumbers: readonly number[];
  readonly results: readonly ApiPullRequestEvaluationResult[];
  readonly bugRegressionReason?: string;
}

export interface ParsedQueueHeadRef {
  readonly branch: string;
  readonly prNumber: number;
}

export interface EvaluateMergeGroupInput {
  readonly client: GitHubApiClientOptions;
  readonly headRef: string;
  readonly baseRef: string;
}

function stripRefsHeadsPrefix(ref: string): string {
  const trimmed = ref.trim();
  return trimmed.startsWith(REFS_HEADS_PREFIX)
    ? trimmed.slice(REFS_HEADS_PREFIX.length).trim()
    : trimmed;
}

/**
 * 严格解析 GitHub Merge Queue 临时分支 head_ref（如 refs/heads/gh-readonly-queue/main/pr-751-<hex>）。
 * 必须锚定该格式、恰好包含 1 个正整数 pr-<num>，且目标分支必须与必填的非空 baseRef 完全一致。
 * 任一校验不通过均按 fail-closed 抛错。
 */
export function parseQueueHeadRef(
  headRef: string,
  baseRef: string,
): ParsedQueueHeadRef {
  const normalizedBase = stripRefsHeadsPrefix(baseRef);
  if (normalizedBase.length === 0) {
    throw new Error(
      "合并队列 base_ref 为空；必须提供非空的目标分支名，已按 fail-closed 拒绝放行。",
    );
  }

  const trimmed = headRef.trim();
  const prTokens = trimmed.match(ANY_PR_TOKEN_RE) ?? [];
  if (prTokens.length > 1) {
    throw new Error(
      `合并队列 head_ref 包含多个 pr-<num> 片段（${prTokens.join("、")}）："${trimmed}"；已按 fail-closed 拒绝放行。`,
    );
  }
  const match = QUEUE_HEAD_REF_RE.exec(trimmed);
  if (match === null) {
    throw new Error(
      `无法严格解析合并队列 head_ref："${trimmed}"（须匹配 [refs/heads/]gh-readonly-queue/<branch>/pr-<正整数>-<hex>）；已按 fail-closed 拒绝放行。`,
    );
  }
  const branch = match[1] ?? "";
  const prNumberText = match[2] ?? "";
  const prNumber = Number(prNumberText);
  if (branch.length === 0 || !Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error(
      `合并队列 head_ref 解析结果无效："${trimmed}"；已按 fail-closed 拒绝放行。`,
    );
  }

  if (branch !== normalizedBase) {
    throw new Error(
      `合并队列 head_ref 目标分支（"${branch}"）与 merge_group.base_ref（"${normalizedBase}"）不一致；已按 fail-closed 拒绝放行。`,
    );
  }
  return { branch, prNumber };
}

/**
 * 核实目标分支生效的规则集中必须存在 merge_queue 规则，且每条 merge_queue 的 grouping_strategy 均为 ALLGREEN。
 * 否则按 fail-closed 抛错，杜绝 HEADGREEN 把前排违规 PR 带进主干。
 */
export function assertMergeQueueAllGreen(
  rules: readonly BranchRule[],
  branch: string,
): void {
  const mergeQueueRules = rules.filter((rule) => rule.type === "merge_queue");
  if (mergeQueueRules.length === 0) {
    throw new Error(
      `分支 ${branch} 未在 Repository Ruleset 中检测到目标分支的 merge_queue 规则（必须通过 Repository Ruleset 配置 merge_queue 且 grouping_strategy=ALLGREEN，经典分支保护里的队列设置无法通过该接口校验）；已按 fail-closed 拒绝放行。`,
    );
  }
  for (const rule of mergeQueueRules) {
    const strategy = rule.parameters?.["grouping_strategy"];
    if (strategy !== "ALLGREEN") {
      throw new Error(
        `分支 ${branch} 的 merge_queue 规则 grouping_strategy 为 ${JSON.stringify(strategy)}；为防止 HEADGREEN 将前排违规 PR 带进主干，必须启用 ALLGREEN，已按 fail-closed 拒绝放行。`,
      );
    }
  }
}

/**
 * 通过 GitHub API 拉取单个 PR 的工单、文件与受保护字段 diff，并执行与 evaluate-api 同一套规则校验。
 */
export async function evaluatePullRequestViaApi(
  client: GitHubApiClientOptions,
  prNumber: number,
): Promise<ApiPullRequestEvaluationResult> {
  const pr = await fetchPullRequestDetails(client, prNumber);
  const issueNumbers = extractClosingIssueNumbers(pr.body, client.repo);
  const [linkedIssues, filesRes] = await Promise.all([
    Promise.all(issueNumbers.map((num) => fetchIssueDetails(client, num))),
    fetchPullRequestFiles(client, prNumber, pr.changedFilesCount),
  ]);
  const { packageJsonDiffs, pnpmWorkspaceDiff } = await fetchApiFieldDiffs({
    client,
    baseSha: pr.baseSha,
    headSha: pr.headSha,
    filesRes,
  });

  const evaluation = evaluatePrPolicy({
    linkedIssues,
    changedFiles: filesRes.changedFiles,
    packageJsonDiffs,
    pnpmWorkspaceDiff,
    prMerged: pr.merged,
  });
  return { prNumber, baseSha: pr.baseSha, headSha: pr.headSha, evaluation };
}

/**
 * 核实头提交最新一遍 ci.yml 的 bug-regression 任务已经完成且结果为 success；
 * 没跑过、还没跑完、查不到一律返回 ok: false 并附原因代号（fail-closed）。
 */
async function checkBugRegressionPassed(
  client: GitHubApiClientOptions,
  headSha: string,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  try {
    const ciRun = (await listLatestCheckRuns(client, headSha)).find(
      (run) => run.path === CI_WORKFLOW_PATH,
    );
    if (ciRun === undefined) {
      return { ok: false, reason: "bug_regression_missing_ci_run" };
    }
    const jobs = await listWorkflowRunJobs(client, ciRun.id);
    const passed = jobs.some(
      (job) =>
        job.name === BUG_REGRESSION_JOB_NAME &&
        job.status === "completed" &&
        job.conclusion === "success",
    );
    return passed ? { ok: true } : { ok: false, reason: "bug_regression_not_success" };
  } catch {
    return { ok: false, reason: "bug_regression_check_unavailable" };
  }
}

/**
 * 核对当前合并队列临时分支对应的单个 PR：
 * 先精确解析 head_ref 并校验其目标分支与 base_ref 一致，
 * 再调用只读分支规则接口确认 merge_queue 启用了 ALLGREEN，最后按 evaluatePrPolicy 复核该 PR。
 * 若该 PR 当前关联 bug 单，还必须核实头提交最新一遍 ci.yml 的 bug-regression 已 success。
 */
export async function evaluateMergeGroupViaApi(
  input: EvaluateMergeGroupInput,
): Promise<MergeGroupEvaluationResult> {
  const { branch, prNumber } = parseQueueHeadRef(input.headRef, input.baseRef);
  const rules = await fetchBranchRules(input.client, branch);
  assertMergeQueueAllGreen(rules, branch);
  const result = await evaluatePullRequestViaApi(input.client, prNumber);
  const bugRegressionCheck =
    !result.evaluation.ok || !result.evaluation.isBug
      ? { ok: true as const }
      : await checkBugRegressionPassed(input.client, result.headSha);
  return {
    ok: result.evaluation.ok && bugRegressionCheck.ok,
    branch,
    prNumbers: [prNumber],
    results: [result],
    ...(bugRegressionCheck.ok ? {} : { bugRegressionReason: bugRegressionCheck.reason }),
  };
}
