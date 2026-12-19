import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  extractApiErrorSuffix,
  githubRequestText,
  repoApiBase,
  type GitHubApiClientOptions,
} from "./github-api.ts";

const GitHubCompareCommitsSchema = z.object({
  total_commits: z.number().int().nonnegative(),
  commits: z.array(z.object({ sha: z.string().min(7) })),
});

const GitHubCommitPullSchema = z.object({
  number: z.number().int().positive(),
});

const MAX_COMMIT_PULL_PAGES = 10;

/**
 * 通过 GitHub Compare API 列出合并组 base_sha...head_sha 之间的提交哈希；
 * 若 API 返回失败或总提交数超过返回上限，直接抛错（fail-closed）。
 */
export async function fetchCompareCommitShas(
  options: GitHubApiClientOptions,
  baseSha: string,
  headSha: string,
): Promise<readonly string[]> {
  const url = `${repoApiBase(options.repo)}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`;
  const res = await githubRequestText(options, url);
  if (!res.ok) {
    throw new Error(
      `比较合并组提交范围 ${baseSha}...${headSha} 失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
    );
  }
  const parsed = parseJson(res.body, GitHubCompareCommitsSchema);
  if (parsed.total_commits > parsed.commits.length) {
    throw new Error(
      `合并组提交范围 ${baseSha}...${headSha} 共有 ${String(parsed.total_commits)} 个提交，但 API 仅返回 ${String(parsed.commits.length)} 个，无法完整收集关联 PR。`,
    );
  }
  return parsed.commits.map((commit) => commit.sha);
}

/**
 * 查询单个提交关联的全部 PR 编号（含分页；任一页失败或超上限即抛错 fail-closed）。
 */
export async function fetchCommitPullRequestNumbers(
  options: GitHubApiClientOptions,
  commitSha: string,
): Promise<readonly number[]> {
  const numbers: number[] = [];
  for (let page = 1; page <= MAX_COMMIT_PULL_PAGES; page += 1) {
    const url = `${repoApiBase(options.repo)}/commits/${encodeURIComponent(commitSha)}/pulls?per_page=100&page=${String(page)}`;
    const res = await githubRequestText(options, url);
    if (!res.ok) {
      throw new Error(
        `查询提交 ${commitSha} 关联 PR 失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
      );
    }
    const items = parseJson(res.body, z.array(GitHubCommitPullSchema));
    for (const item of items) {
      numbers.push(item.number);
    }
    if (items.length < 100) {
      return numbers;
    }
  }
  throw new Error(
    `提交 ${commitSha} 关联 PR 超过分页上限（${String(MAX_COMMIT_PULL_PAGES * 100)}），无法完整核对。`,
  );
}
