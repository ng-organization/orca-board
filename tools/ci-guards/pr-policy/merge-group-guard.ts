import { fetchApiFieldDiffs } from "../github/github-actions-api.ts";
import {
  fetchIssueDetails,
  fetchPullRequestDetails,
  fetchPullRequestFiles,
  type GitHubApiClientOptions,
} from "../github/github-api.ts";
import {
  fetchCommitPullRequestNumbers,
  fetchCompareCommitShas,
} from "../github/github-merge-group-api.ts";
import {
  evaluatePrPolicy,
  extractClosingIssueNumbers,
  type PrPolicyEvaluation,
} from "./policy.ts";

const HEAD_REF_PR_RE = /(?:^|\/)pr-([1-9]\d*)-/gu;

export interface ApiPullRequestEvaluationResult {
  readonly prNumber: number;
  readonly baseSha: string;
  readonly evaluation: PrPolicyEvaluation;
}

export interface MergeGroupEvaluationResult {
  readonly ok: boolean;
  readonly prNumbers: readonly number[];
  readonly results: readonly ApiPullRequestEvaluationResult[];
}

export interface ResolveMergeGroupPrNumbersInput {
  readonly client: GitHubApiClientOptions;
  readonly headRef: string;
  readonly baseSha: string;
  readonly headSha: string;
}

/**
 * 从合并队列 head_ref（如 refs/heads/gh-readonly-queue/main/pr-42-<sha>）提取 PR 编号。
 */
export function extractPrNumbersFromHeadRef(headRef: string): readonly number[] {
  const parsed = [...headRef.matchAll(HEAD_REF_PR_RE)]
    .map((match) => Number(match[1]))
    .filter((num) => Number.isSafeInteger(num) && num > 0);
  return [...new Set(parsed)].sort((a, b) => a - b);
}

/**
 * 收集合并组涉及的全部 PR 编号（去重排序）：
 * 结合 head_ref 解析与 base_sha...head_sha 各提交关联 PR，任一步异常或空集均 fail-closed 抛错。
 */
export async function resolveMergeGroupPrNumbers(
  input: ResolveMergeGroupPrNumbersInput,
): Promise<readonly number[]> {
  const headRef = input.headRef.trim();
  const baseSha = input.baseSha.trim();
  const headSha = input.headSha.trim();
  const hasBase = baseSha.length > 0;
  const hasHead = headSha.length > 0;
  if (hasBase !== hasHead) {
    throw new Error(
      `合并组提交范围参数不完整：base_sha="${baseSha}"，head_sha="${headSha}"；请同时提供或同时省略。`,
    );
  }

  const prNumbers = new Set<number>(extractPrNumbersFromHeadRef(headRef));
  if (hasBase && hasHead) {
    const commitShas = await fetchCompareCommitShas(input.client, baseSha, headSha);
    for (const commitSha of commitShas) {
      const associated = await fetchCommitPullRequestNumbers(input.client, commitSha);
      for (const num of associated) {
        prNumbers.add(num);
      }
    }
  }

  const sorted = [...prNumbers].sort((a, b) => a - b);
  if (sorted.length === 0) {
    throw new Error(
      `无法从合并组解析出任何 PR 编号（head_ref="${headRef}"，base_sha="${baseSha}"，head_sha="${headSha}"）；已按 fail-closed 拒绝放行。`,
    );
  }
  return sorted;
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
  return { prNumber, baseSha: pr.baseSha, evaluation };
}

/**
 * 核对合并组内的全部 PR；任一 PR 未通过规则检查即返回 ok=false。
 */
export async function evaluateMergeGroupViaApi(
  input: ResolveMergeGroupPrNumbersInput,
): Promise<MergeGroupEvaluationResult> {
  const prNumbers = await resolveMergeGroupPrNumbers(input);
  const results: ApiPullRequestEvaluationResult[] = [];
  for (const prNumber of prNumbers) {
    results.push(await evaluatePullRequestViaApi(input.client, prNumber));
  }
  return {
    ok: results.every((item) => item.evaluation.ok),
    prNumbers,
    results,
  };
}
