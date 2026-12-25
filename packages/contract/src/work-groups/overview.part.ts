import { z } from "zod";
import { defineContractPart } from "../api-definition/contract-part.ts";
import { defineProcedure } from "../api-definition/procedure.ts";
import { IssueNumberSchema } from "../shared/collaboration-identifiers.ts";
import { AgentIdSchema, IsoTimestampSchema, ProjectIdSchema } from "../shared/identifiers.ts";
import { GithubUnavailableReasonSchema, WAITING_KINDS } from "../shared/vocabulary.ts";
import { JournalPrecisionSchema, JournalStageSchema } from "./journal-schemas.ts";

// Whatever cannot be found out is `null`; no field is ever left out.

/** One source a block could not read, and why. `projectId` is `null` when it is not about one project. */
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

/** "Could not be read" is its own shape, so that it can never pass for "nothing there". */
function overviewBlock<Item extends z.ZodType>(item: Item) {
  return z.discriminatedUnion("status", [
    z.strictObject({
      status: z.literal("ok"),
      items: z.array(item),
      /** Sources missing from `items`; empty when nothing is missing. */
      gaps: z.array(OverviewGapSchema),
      /** Journal entries not written yet; 0 for blocks that do not list the journal. */
      unrecordedCount: z.number().int().nonnegative(),
    }),
    z.strictObject({
      status: z.literal("unavailable"),
      gaps: z.array(OverviewGapSchema).min(1),
    }),
  ]);
}

const OverviewIssueRefSchema = z.strictObject({
  projectId: ProjectIdSchema,
  projectName: z.string().nullable(),
  number: IssueNumberSchema,
  title: z.string().nullable(),
});

/** What to open when the entry is clicked. */
const OverviewTargetSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("agent"), agentId: AgentIdSchema }),
  z.strictObject({ type: z.literal("issue"), projectId: ProjectIdSchema, number: IssueNumberSchema }),
]);

/** Built from opaque ids only, so that no machine name can get in. */
const ReportWaitingIdSchema = z.templateLiteral(["report/", z.string().regex(/^[A-Za-z0-9_-]+$/u)]);

const WaitingItemIdSchema = z.union([
  z.templateLiteral(["agent/", AgentIdSchema]),
  ReportWaitingIdSchema,
  z.templateLiteral(["review/", ProjectIdSchema, "#", z.string().regex(/^[1-9][0-9]*$/u)]),
]);

const WaitingItemSchema = z.strictObject({
  /** Stays the same from one query to the next. */
  id: WaitingItemIdSchema,
  kind: z.enum([...WAITING_KINDS, "act", "review"]),
  /** True when the reported issue finished without a recorded answer; it stays listed until answered. */
  unrecorded: z.boolean(),
  question: z.string().nullable(),
  issue: OverviewIssueRefSchema.nullable(),
  agentName: z.string().nullable(),
  since: IsoTimestampSchema.nullable(),
  target: OverviewTargetSchema.nullable(),
});

/** A decision report left over from before answers could be recorded. */
const BeforeUpdateItemSchema = z.strictObject({
  id: ReportWaitingIdSchema,
  question: z.string(),
  since: IsoTimestampSchema,
});

const WaitingBlockSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ok"),
    items: z.array(WaitingItemSchema),
    /** Reports from before answers could be recorded; never counted in `items`. */
    beforeUpdate: z.array(BeforeUpdateItemSchema),
    /** Sources missing from `items`; empty when nothing is missing. */
    gaps: z.array(OverviewGapSchema),
    /** Journal entries not written yet; 0 for blocks that do not list the journal. */
    unrecordedCount: z.number().int().nonnegative(),
  }),
  z.strictObject({
    status: z.literal("unavailable"),
    gaps: z.array(OverviewGapSchema).min(1),
  }),
]);

const OverviewProgressSchema = z.strictObject({
  stage: JournalStageSchema,
  since: IsoTimestampSchema.nullable(),
  precision: JournalPrecisionSchema,
});

/** Why an issue has not started. Further reasons are added as further types. */
const OverviewWaitingForSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("group_predecessor"), number: IssueNumberSchema }),
  z.strictObject({ type: z.literal("unknown") }),
]);

const InProgressChildSchema = z.strictObject({
  issue: OverviewIssueRefSchema,
  /** `null` when it has not started; `waitingFor` is set then, and only then. */
  progress: OverviewProgressSchema.nullable(),
  waitingFor: OverviewWaitingForSchema.nullable(),
});

const InProgressItemSchema = z.strictObject({
  issue: OverviewIssueRefSchema,
  /** `null` for an issue split into sub-issues: their progress counts, not its own. */
  progress: OverviewProgressSchema.nullable(),
  /** Unfinished sub-issues only. */
  children: z.array(InProgressChildSchema),
  /**
   * Every lowest-level sub-issue, finished ones included. Not to be compared with `children`: a parent
   * with work of its own is listed there without being counted here, and a sub-issue that nothing is
   * known about is counted here without being listed. The difference is not the number of finished ones.
   * May be lower than the real number: once a sub-issue in between is closed, those below it that were
   * closed earlier are not counted.
   */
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
