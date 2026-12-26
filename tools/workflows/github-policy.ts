import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  extractApiErrorSuffix,
  githubRequestText,
  repoApiBase,
  type GitHubApiClientOptions,
} from "../ci-guards/github/github-api.ts";
import type { WorkflowViolation } from "./policy.ts";

const WorkflowPathConditionSchema = z.object({
  include: z.array(z.string()).default([]),
  exclude: z.array(z.string()).default([]),
});

const PolicyConditionsSchema = z
  .object({
    workflow_path: WorkflowPathConditionSchema.optional(),
  })
  .catchall(z.unknown());

const PolicyRuleSchema = z.object({
  type: z.string().min(1),
  parameters: z.record(z.string(), z.unknown()).optional(),
});

const RestrictActionEventsParamsSchema = z.object({
  allowed_events: z.array(z.string()),
});

const GitHubActionsPolicySummarySchema = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1),
  enforcement: z.enum(["active", "evaluate", "disabled"]),
  conditions: PolicyConditionsSchema.optional(),
  rules: z.array(PolicyRuleSchema).optional(),
  _links: z
    .object({
      self: z.object({ href: z.url() }).optional(),
    })
    .optional(),
});

const GitHubActionsPolicySchema = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1),
  enforcement: z.enum(["active", "evaluate", "disabled"]),
  conditions: PolicyConditionsSchema.optional(),
  rules: z.array(PolicyRuleSchema).default([]),
});

const GitHubActionsPoliciesResponseSchema = z.object({
  total_count: z.number().int().nonnegative().optional(),
  policies: z.array(GitHubActionsPolicySummarySchema),
});

export type GitHubActionsPolicy = z.infer<typeof GitHubActionsPolicySchema>;

function compileWorkflowGlob(pattern: string): RegExp {
  let regexSource = "^";
  let i = 0;
  while (i < pattern.length) {
    if (pattern.startsWith("**/", i)) {
      regexSource += "(?:.+/)?";
      i += 3;
      continue;
    }
    if (pattern.startsWith("/**", i) && i + 3 === pattern.length) {
      regexSource += "(?:/.*)?";
      i += 3;
      continue;
    }
    if (pattern.startsWith("**", i)) {
      regexSource += ".*";
      i += 2;
      continue;
    }
    const ch = pattern[i];
    if (ch === "*") {
      regexSource += "[^/]*";
    } else if (ch === "?") {
      regexSource += "[^/]";
    } else if (ch !== undefined) {
      regexSource += ch.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    }
    i += 1;
  }
  regexSource += "$";
  return new RegExp(regexSource, "u");
}

function matchesAnyPattern(
  workflowPath: string,
  patterns: readonly string[],
): boolean {
  for (const pattern of patterns) {
    if (pattern === "~ALL" || pattern === workflowPath) {
      return true;
    }
    if (compileWorkflowGlob(pattern).test(workflowPath)) {
      return true;
    }
  }
  return false;
}

export function matchesWorkflowPathCondition(
  workflowPath: string,
  policy: GitHubActionsPolicy,
): boolean {
  const wfCond = policy.conditions?.workflow_path;
  if (wfCond === undefined) {
    return true;
  }
  if (
    wfCond.exclude.length > 0 &&
    matchesAnyPattern(workflowPath, wfCond.exclude)
  ) {
    return false;
  }
  if (wfCond.include.length === 0) {
    return true;
  }
  return matchesAnyPattern(workflowPath, wfCond.include);
}

function listExtraConditionKeys(policy: GitHubActionsPolicy): readonly string[] {
  if (policy.conditions === undefined) {
    return [];
  }
  return Object.entries(policy.conditions)
    .filter(([key, val]) => key !== "workflow_path" && val !== undefined && val !== null)
    .map(([key]) => key);
}

function extractAllowedEventsFromPolicy(
  policy: GitHubActionsPolicy,
): readonly string[] | null {
  const eventRules = policy.rules.filter(
    (rule) => rule.type === "restrict_action_events",
  );
  if (eventRules.length === 0) {
    return null;
  }
  const eventSets: ReadonlySet<string>[] = [];
  for (const rule of eventRules) {
    const parsed = RestrictActionEventsParamsSchema.safeParse(rule.parameters);
    if (!parsed.success) {
      return [];
    }
    eventSets.push(new Set(parsed.data.allowed_events));
  }
  const [first, ...rest] = eventSets;
  if (first === undefined) {
    return null;
  }
  return [...first].filter((evt) => rest.every((set) => set.has(evt)));
}

export function evaluateGitHubActionsPolicies(params: {
  readonly requiredPullRequestTargetWorkflows: readonly string[];
  readonly policies: readonly GitHubActionsPolicy[];
}): readonly WorkflowViolation[] {
  const violations: WorkflowViolation[] = [];
  const activePolicies = params.policies.filter(
    (policy) => policy.enforcement === "active",
  );

  for (const wfPath of params.requiredPullRequestTargetWorkflows) {
    const applicable = activePolicies
      .filter((policy) => matchesWorkflowPathCondition(wfPath, policy))
      .map((policy) => ({
        policy,
        allowedEvents: extractAllowedEventsFromPolicy(policy),
        extraConditionKeys: listExtraConditionKeys(policy),
      }))
      .filter(
        (
          entry,
        ): entry is {
          readonly policy: GitHubActionsPolicy;
          readonly allowedEvents: readonly string[];
          readonly extraConditionKeys: readonly string[];
        } => entry.allowedEvents !== null,
      );

    const unconditionalAllow = applicable.filter(
      (entry) =>
        entry.allowedEvents.includes("pull_request_target") &&
        entry.extraConditionKeys.length === 0,
    );
    if (unconditionalAllow.length === 0) {
      const restrictedNote =
        applicable.length > 0
          ? `（发现额外限制条件：${applicable.flatMap((e) => e.extraConditionKeys).join("、")}，无法保证默认分支必然放行）`
          : "";
      violations.push({
        path: wfPath,
        rule: "github-actions-policy-pull-request-target",
        message: `GitHub 仓库未配置针对 "${wfPath}" 无额外分支/条件限制且生效（active）的 Actions event policy${restrictedNote}。公开仓库默认拦截 pull_request_target，工作流将在 GitHub 上直接 startup_failure；请在仓库 Settings -> Actions -> Policies 创建仅包含 "${wfPath}" 且允许 pull_request_target 的 active 策略。`,
      });
      continue;
    }

    const blockingPolicies = applicable.filter(
      (entry) => !entry.allowedEvents.includes("pull_request_target"),
    );
    if (blockingPolicies.length > 0) {
      const names = blockingPolicies.map((entry) => `"${entry.policy.name}"`).join("、");
      violations.push({
        path: wfPath,
        rule: "github-actions-policy-pull-request-target",
        message: `仓库生效的 Actions event policy（${names}）覆盖了 "${wfPath}" 但未在 allowed_events 中放行 pull_request_target，工作流仍会 startup_failure；请调整策略的 allowed_events 或排除范围。`,
      });
    }
  }
  return violations;
}

function resolvePolicyDetailUrl(
  options: GitHubApiClientOptions,
  summary: z.infer<typeof GitHubActionsPolicySummarySchema>,
): string {
  const selfHref = summary._links?.self?.href;
  if (
    selfHref !== undefined &&
    selfHref.startsWith("https://api.github.com/")
  ) {
    return selfHref;
  }
  return `${repoApiBase(options.repo)}/actions/policies/${String(summary.id)}`;
}

async function fetchPolicyDetailsIfNeeded(
  options: GitHubApiClientOptions,
  summary: z.infer<typeof GitHubActionsPolicySummarySchema>,
): Promise<GitHubActionsPolicy> {
  if (summary.rules !== undefined) {
    return GitHubActionsPolicySchema.parse(summary);
  }
  const detailUrl = resolvePolicyDetailUrl(options, summary);
  const detailRes = await githubRequestText(options, detailUrl);
  if (!detailRes.ok) {
    throw new Error(
      `读取 Actions Policy #${String(summary.id)} 详情失败：HTTP ${String(detailRes.status)}${extractApiErrorSuffix(detailRes.body)}`,
    );
  }
  return parseJson(detailRes.body, GitHubActionsPolicySchema);
}

export async function fetchRepositoryActionsPolicies(
  options: GitHubApiClientOptions,
): Promise<readonly GitHubActionsPolicy[]> {
  const summaries: z.infer<typeof GitHubActionsPolicySummarySchema>[] = [];
  let expectedTotal: number | null = null;
  for (let page = 1; page <= 10; page += 1) {
    const url = `${repoApiBase(options.repo)}/actions/policies?per_page=100&page=${String(page)}`;
    const res = await githubRequestText(options, url);
    if (res.status === 403 || res.status === 404) {
      throw new Error(
        `读取仓库 Actions Policies 失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}。该端点要求仓库 Administration(write) 权限，请使用仓库管理员凭证在本机执行 --verify-github-policy。`,
      );
    }
    if (!res.ok) {
      throw new Error(
        `读取仓库 Actions Policies 失败：HTTP ${String(res.status)}${extractApiErrorSuffix(res.body)}`,
      );
    }
    const parsed = parseJson(res.body, GitHubActionsPoliciesResponseSchema);
    if (parsed.total_count !== undefined) {
      expectedTotal = parsed.total_count;
    }
    summaries.push(...parsed.policies);
    if (parsed.policies.length < 100) {
      break;
    }
  }
  if (expectedTotal !== null && summaries.length < expectedTotal) {
    throw new Error(
      `仓库 Actions Policies 总数为 ${String(expectedTotal)}，但仅返回 ${String(summaries.length)} 条（超过分页上限或返回被截断），无法安全判定策略完整性。`,
    );
  }
  return Promise.all(
    summaries.map((summary) => fetchPolicyDetailsIfNeeded(options, summary)),
  );
}
