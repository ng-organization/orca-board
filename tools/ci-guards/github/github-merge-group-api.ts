import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  extractApiErrorSuffix,
  githubRequestText,
  repoApiBase,
  type GitHubApiClientOptions,
} from "./github-api.ts";

const BranchRuleSchema = z.object({
  type: z.string().min(1),
  parameters: z.record(z.string(), z.unknown()).optional(),
});

const BranchRulesArraySchema = z.array(BranchRuleSchema);

export type BranchRule = z.infer<typeof BranchRuleSchema>;

/**
 * 调用只读接口 GET /repos/{owner}/{repo}/rules/branches/{encodedBranch} 读取目标分支生效的全部规则。
 * 任一参数缺失、HTTP 失败或响应格式不符均直接抛错（fail-closed）。
 */
export async function fetchBranchRules(
  options: GitHubApiClientOptions,
  branch: string,
): Promise<readonly BranchRule[]> {
  const normalized = branch.trim();
  if (normalized.length === 0) {
    throw new Error("查询分支规则集失败：分支名为空（已按 fail-closed 拒绝放行）。");
  }
  const url = `${repoApiBase(options.repo)}/rules/branches/${encodeURIComponent(normalized)}`;
  const res = await githubRequestText(options, url);
  if (!res.ok) {
    throw new Error(
      `查询分支 ${normalized} 的规则集失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
    );
  }
  return parseJson(res.body, BranchRulesArraySchema);
}
