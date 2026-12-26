import { z } from "zod";
import { defineContractPart } from "../api-definition/contract-part.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import { IssueNumberSchema } from "../shared/collaboration-identifiers.ts";
import { AgentIdSchema, IsoTimestampSchema, ProjectIdSchema } from "../shared/identifiers.ts";
import { GithubUnavailableReasonSchema, WAITING_KINDS } from "../shared/vocabulary.ts";
import { JournalPrecisionSchema, JournalStageSchema } from "./journal-schemas.ts";


const OverviewGapSchema = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("github"),
    projectId: ProjectIdSchema.nullable(),
    githubReason: GithubUnavailableReasonSchema,
  }),
  z.strictObject({
    source: z.enum(["journal", "inbox", "terminals"]),
    projectId: ProjectIdSchema.nullable(),
    githubReason: z.null(),
  }),
]);

const UnavailableBlockSchema = z.strictObject({
  status: z.literal("unavailable"),
  gaps: z.array(OverviewGapSchema).min(1),
});

function okBlockShape<Item extends z.ZodType>(item: Item) {
  return {
    status: z.literal("ok"),
    items: z.array(item),
    gaps: z.array(OverviewGapSchema),
    unrecordedCount: z.number().int().nonnegative(),
  };
}

function overviewBlock<Item extends z.ZodType>(item: Item) {
  return z.discriminatedUnion("status", [z.strictObject(okBlockShape(item)), UnavailableBlockSchema]);
}

const OverviewIssueRefSchema = z.strictObject({
  projectId: ProjectIdSchema,
  projectName: z.string().nullable(),
  number: IssueNumberSchema,
  title: z.string().nullable(),
});

const OverviewTargetSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("agent"), agentId: AgentIdSchema }),
  z.strictObject({ type: z.literal("issue"), projectId: ProjectIdSchema, number: IssueNumberSchema }),
]);

const ReportWaitingIdSchema = z.templateLiteral(["report/", z.string().regex(/^[A-Za-z0-9_-]+$/u)]);

const WaitingItemIdSchema = z.union([
  z.templateLiteral(["agent/", AgentIdSchema]),
  ReportWaitingIdSchema,
  z.templateLiteral(["review/", ProjectIdSchema, "#", z.string().regex(/^[1-9][0-9]*$/u)]),
]);

const WaitingItemSchema = z.strictObject({
  id: WaitingItemIdSchema,
  kind: z.enum([...WAITING_KINDS, "act", "review"]),
  unrecorded: z.boolean(),
  question: z.string().nullable(),
  issue: OverviewIssueRefSchema.nullable(),
  agentName: z.string().nullable(),
  since: IsoTimestampSchema.nullable(),
  target: OverviewTargetSchema.nullable(),
});

const BeforeUpdateItemSchema = z.strictObject({
  id: ReportWaitingIdSchema,
  question: z.string(),
  since: IsoTimestampSchema,
});

const WaitingBlockSchema = z.discriminatedUnion("status", [
  z.strictObject({
    ...okBlockShape(WaitingItemSchema),
    beforeUpdate: z.array(BeforeUpdateItemSchema),
  }),
  UnavailableBlockSchema,
]);

const OverviewProgressSchema = z.strictObject({
  stage: JournalStageSchema,
  since: IsoTimestampSchema.nullable(),
  precision: JournalPrecisionSchema,
});

const OverviewWaitingForSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("group_predecessor"), number: IssueNumberSchema }),
  z.strictObject({ type: z.literal("unknown") }),
]);

const InProgressChildSchema = z.strictObject({
  issue: OverviewIssueRefSchema,
  progress: OverviewProgressSchema.nullable(),
  waitingFor: OverviewWaitingForSchema.nullable(),
});

const InProgressItemSchema = z.strictObject({
  issue: OverviewIssueRefSchema,
  progress: OverviewProgressSchema.nullable(),
  children: z.array(InProgressChildSchema),
  childrenTotal: z.number().int().nonnegative(),
});

const QueuedItemSchema = z.strictObject({
  issue: OverviewIssueRefSchema,
  waitingFor: OverviewWaitingForSchema,
});

const JustMergedItemSchema = z.strictObject({
  issue: OverviewIssueRefSchema,
  prNumber: z.number().int().positive().nullable(),
  mergedAt: IsoTimestampSchema.nullable(),
});

const WorkOverviewSchema = z.strictObject({
  generatedAt: IsoTimestampSchema,
  githubRefreshSeconds: z.number().int().min(60).max(3600).optional(),
  waiting: WaitingBlockSchema,
  inProgress: overviewBlock(InProgressItemSchema),
  queued: overviewBlock(QueuedItemSchema),
  justMerged: overviewBlock(JustMergedItemSchema),
});

const overviewProcedure = defineProcedure({
  method: "GET",
  path: "/work-overview",
  summary: "Show what waits for the owner, what is in progress, queued, and just merged",
  description:
    "Owner-only endpoint returning four blocks over all projects: waiting (agents and issues waiting for the owner), inProgress (issues being worked on, with sub-issues listed under their parent), queued (issues lined up in a work group), and justMerged (recently merged issues). Each block is either status=ok with its items, or status=unavailable with the reasons in gaps; a block with status=ok and a non-empty gaps list is incomplete. unrecordedCount is the number of journal entries still waiting to be written.",
  tags: ["workGroups"],
  access: { auth: "bearer", allowedIdentities: ["owner"] },
  cli: { exposeToAiCli: false, exposeToOwnerCli: true },
}).output(WorkOverviewSchema);

export const part = defineContractPart({
  contract: { workGroups: { overview: overviewProcedure } },
  commonSchemas: { WorkOverview: { schema: WorkOverviewSchema } },
  cliSummaryKeys: { "workGroups.overview": "work_overview_cli.command_overview_summary" },
  values: { WorkOverviewSchema },
});

declare module "../api-definition/contract-part.ts" {
  interface ContractPartRegistry {
    readonly "work-groups/overview": typeof part;
  }
}
