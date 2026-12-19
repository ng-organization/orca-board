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

const RULES_PER_PAGE = 100;
const MAX_RULES_PAGES = 10;

/**
 * 调用只读接口 GET /repos/{owner}/{repo}/rules/branches/{encodedBranch} 循环翻页读取目标分支生效的全部 Repository Ruleset 规则。
 * 任一参数缺失、HTTP 失败、响应格式不符或超过分页上限仍满页（可能被截断）均直接抛错（fail-closed）。
 */
export async function fetchBranchRules(
  options: GitHubApiClientOptions,
  branch: string,
): Promise<readonly BranchRule[]> {
  const normalized = branch.trim();
  if (normalized.length === 0) {
    throw new Error("查询分支规则集失败：分支名为空（已按 fail-closed 拒绝放行）。");
  }
  const allRules: BranchRule[] = [];
  for (let page = 1; page <= MAX_RULES_PAGES; page += 1) {
    const url = `${repoApiBase(options.repo)}/rules/branches/${encodeURIComponent(normalized)}?per_page=${String(RULES_PER_PAGE)}&page=${String(page)}`;
    const res = await githubRequestText(options, url);
    if (!res.ok) {
      throw new Error(
        `查询分支 ${normalized} 的规则集失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
      );
    }
    const items = parseJson(res.body, BranchRulesArraySchema);
    allRules.push(...items);
    if (items.length < RULES_PER_PAGE) {
      return allRules;
    }
  }
  throw new Error(
    `查询分支 ${normalized} 的规则集超过分页上限（${String(MAX_RULES_PAGES)} 页 × ${String(RULES_PER_PAGE)} 条），规则可能被截断；已按 fail-closed 拒绝放行。`,
  );
}
