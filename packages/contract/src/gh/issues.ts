import type { ErrorMap } from "@orpc/contract";
import { z } from "zod";
import { defineProcedure } from "../api-definition/procedure.ts";
import {
  AccountSelectionFailureRecordSchema,
  AccountSelectionRecordReadSchema,
} from "../quota/account-selection-record-read.ts";
import {
  AgentIdSchema,
  IsoTimestampSchema,
  MAX_AGENT_NAME_LENGTH,
  ProjectIdSchema,
} from "../shared/identifiers.ts";
import {
  AgentStatusSchema,
  GithubUnavailableReasonSchema,
} from "../shared/vocabulary.ts";

export const ISSUES_LIST_MAX_ITEMS = 1000;

export const ISSUE_GROUP_KEYS = [
  "waiting_on_owner",
  "in_progress",
  "pr_open",
  "not_started",
  "recently_closed",
] as const;
export const IssueGroupKeySchema = z.enum(ISSUE_GROUP_KEYS);
export type IssueGroupKey = z.infer<typeof IssueGroupKeySchema>;

export const GithubIssueNumberSchema = z.number().int().min(1);
export type GithubIssueNumber = z.infer<typeof GithubIssueNumberSchema>;

export const IssuePullRequestSchema = z.strictObject({
  number: GithubIssueNumberSchema,
  url: z.url(),
  isDraft: z.boolean(),
});
export type IssuePullRequest = z.infer<typeof IssuePullRequestSchema>;

export const IssueWorkGroupAgentSchema = z.strictObject({
  id: AgentIdSchema,
  status: AgentStatusSchema,
  accountSelection: AccountSelectionRecordReadSchema.nullable().optional(),
});
export type IssueWorkGroupAgent = z.infer<typeof IssueWorkGroupAgentSchema>;

export const IssueWorkGroupSchema = z.strictObject({
  name: z.string().min(1).max(MAX_AGENT_NAME_LENGTH),
  agents: z.array(IssueWorkGroupAgentSchema),
  recentSelectionFailures: z.array(AccountSelectionFailureRecordSchema).optional(),
});
export type IssueWorkGroup = z.infer<typeof IssueWorkGroupSchema>;

const IssueSummaryFields = {
  number: GithubIssueNumberSchema,
  title: z.string(),
  url: z.url(),
  labels: z.array(z.string()),
  updatedAt: IsoTimestampSchema,
  closedAt: IsoTimestampSchema.nullable(),
  pullRequests: z.array(IssuePullRequestSchema),
  workGroups: z.array(IssueWorkGroupSchema),
} as const;

export const IssueSummarySchema = z.strictObject(IssueSummaryFields);
export type IssueSummary = z.infer<typeof IssueSummarySchema>;

export const IssueCommentSchema = z.strictObject({
  author: z.string(),
  createdAt: IsoTimestampSchema,
  body: z.string(),
});
export type IssueComment = z.infer<typeof IssueCommentSchema>;

export const GetIssueOutputSchema = z.strictObject({
  ...IssueSummaryFields,
  body: z.string(),
  comments: z.array(IssueCommentSchema),
});
export type IssueDetail = z.infer<typeof GetIssueOutputSchema>;
export type GetIssueOutput = IssueDetail;

export const IssueGroupSchema = z.strictObject({
  key: IssueGroupKeySchema,
  issues: z.array(IssueSummarySchema),
});
export type IssueGroup = z.infer<typeof IssueGroupSchema>;

export const ListIssuesInputSchema = z.strictObject({
  projectId: ProjectIdSchema,
});
export type ListIssuesInput = z.infer<typeof ListIssuesInputSchema>;

function checkIssueGroupsOrderAndUniqueness(
  output: { readonly groups: readonly IssueGroup[] },
  ctx: z.RefinementCtx,
): void {
  const seenNumbers = new Set<number>();
  for (let i = 0; i < ISSUE_GROUP_KEYS.length; i += 1) {
    const expectedKey = ISSUE_GROUP_KEYS[i];
    const group = output.groups[i];
    if (group === undefined || group.key !== expectedKey) {
      ctx.addIssue({
        code: "custom",
        path: ["groups", i, "key"],
        message: `group at index ${String(i)} must have key "${expectedKey ?? ""}"`,
      });
      continue;
    }
    for (let j = 0; j < group.issues.length; j += 1) {
      const issue = group.issues[j];
      if (issue === undefined) continue;
      if (seenNumbers.has(issue.number)) {
        ctx.addIssue({
          code: "custom",
          path: ["groups", i, "issues", j, "number"],
          message: `duplicate issue number #${String(issue.number)} across groups`,
        });
      }
      seenNumbers.add(issue.number);
    }
  }
}

export const ListIssuesOutputSchema = z
  .strictObject({
    projectId: ProjectIdSchema,
    groups: z.array(IssueGroupSchema).length(ISSUE_GROUP_KEYS.length),
    truncated: z.boolean(),
  })
  .superRefine(checkIssueGroupsOrderAndUniqueness);
export type ListIssuesOutput = z.infer<typeof ListIssuesOutputSchema>;

export const GetIssueInputSchema = z.strictObject({
  projectId: ProjectIdSchema,
  number: GithubIssueNumberSchema,
});
export type GetIssueInput = z.infer<typeof GetIssueInputSchema>;

export const GithubUnavailableErrorDataSchema = z.strictObject({
  params: z.strictObject({
    reason: GithubUnavailableReasonSchema,
  }),
  retryable: z.boolean(),
  aiHint: z.enum(["retry_with_backoff", "fix_input", "request_owner_action"]),
});

export const GITHUB_UNAVAILABLE_ERROR = {
  GITHUB_UNAVAILABLE: {
    status: 502,
    message: "GITHUB_UNAVAILABLE",
    data: GithubUnavailableErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const IssueNotFoundErrorDataSchema = z.strictObject({
  params: z.strictObject({
    projectId: ProjectIdSchema,
    number: GithubIssueNumberSchema,
  }),
  retryable: z.literal(false),
  aiHint: z.literal("fix_input"),
});

export const ISSUE_NOT_FOUND_ERROR = {
  ISSUE_NOT_FOUND: {
    status: 404,
    message: "ISSUE_NOT_FOUND",
    data: IssueNotFoundErrorDataSchema,
  },
} as const satisfies ErrorMap;

export const listIssuesProcedure = defineProcedure({
  method: "GET",
  path: "/projects/{projectId}/issues",
  summary: "List GitHub issues for a project grouped by progress",
  description:
    "Owner-only endpoint returning GitHub issues for a remote_repo project grouped into five fixed progress buckets in order: waiting_on_owner, in_progress, pr_open, not_started, and recently_closed (closed within the last 7 days). Each query requests up to 1000 items from gh (which paginates internally) and sets truncated=true when open issues, recently closed issues, or open pull requests reach that cap. Each issue appears in at most one group and carries linked open PRs and matching board work groups (same project, groupLabel ending with -<number>). Non-GitHub projects and gh failures return 502 GITHUB_UNAVAILABLE with data.params.reason.",
  tags: ["issues"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
})
  .errors(GITHUB_UNAVAILABLE_ERROR)
  .input(ListIssuesInputSchema)
  .output(ListIssuesOutputSchema);

export const getIssueProcedure = defineProcedure({
  method: "GET",
  path: "/projects/{projectId}/issues/{number}",
  summary: "Get details for a single GitHub issue in a project",
  description:
    "Owner-only endpoint returning a single GitHub issue including its raw Markdown body, comments, linked open pull requests, and matching board work groups in the same project. Returns 404 ISSUE_NOT_FOUND when the issue number does not exist in the repository, and 502 GITHUB_UNAVAILABLE (with data.params.reason) when the project is not on github.com or gh fails.",
  tags: ["issues"],
  access: {
    auth: "bearer",
    allowedIdentities: ["owner"],
  },
  cli: { exposeToAiCli: false },
})
  .errors({
    ...GITHUB_UNAVAILABLE_ERROR,
    ...ISSUE_NOT_FOUND_ERROR,
  })
  .input(GetIssueInputSchema)
  .output(GetIssueOutputSchema);


