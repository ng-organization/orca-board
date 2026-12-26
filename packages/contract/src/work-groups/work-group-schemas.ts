import { z } from "zod";
import {
  AiProgramIdSchema, FixedModelIdSchema, ModelTierSchema, PinnedAiProgramEntrySchema, TargetMachineSchema, type PinnedAiProgramEntry,
} from "../config/ai-programs.ts";
import { ReasoningEffortSchema } from "../conversation/conversation-telemetry.ts";
import { MAX_ROLE_FALLBACKS, RoleEntrySchema, RoleFallbackSchema } from "../config/roles.ts";
import {
  ACCOUNT_SELECTION_FAILURES_MAX, AccountSelectionFailureRecordSchema, AccountSelectionRecordReadSchema,
} from "../quota/account-selection-record-read.ts";
import { ReportKindSchema, ReportPayloadSchema, WorkflowNodeSchema } from "../config/workflow.ts";
import { InboxAnswerSchema, InboxAnswerTextSchema, InboxAskSchema, InboxEntryIdSchema } from "../questions/decision-item.ts";
import { IssueNumberSchema, Sha256HexSchema } from "../shared/collaboration-identifiers.ts";
import {
  AgentIdSchema, IsoTimestampSchema, MAX_AGENT_NAME_LENGTH, MachineCodeSchema, OrcaWorkGroupLabelSchema, ProjectIdSchema,
} from "../shared/identifiers.ts";
import { ConversationSessionIdSchema } from "../shared/session-identifiers.ts";
import { RoleIdSchema } from "../shared/vocabulary.ts";
import {
  HERDR_DOC_NAME_MAX_LENGTH, HerdrDocNameSchema, SlotHolderRefSchema, type HerdrDocName,
} from "./slot-schemas.ts";

export const WORK_GROUP_DOC_PREFIX_ROSTER = "owg-" as const;
export const WORK_GROUP_DOC_PREFIX_INBOX = "oin-" as const;
export const WORK_GROUP_DOC_PREFIX_TICKET_TABLES = "owp-" as const;
export const WORK_GROUP_INBOX_READ_RETENTION = 50;
export const WORK_GROUP_ISSUE_QUEUE_MAX = 100;
export const WORK_GROUP_COMPLETED_ISSUES_MAX = 200;

function hasUniqueIssueNumbers(issues: readonly number[]): boolean {
  return new Set(issues).size === issues.length;
}

const MAX_GROUP_ID_DOC_LENGTH =
  HERDR_DOC_NAME_MAX_LENGTH - WORK_GROUP_DOC_PREFIX_ROSTER.length;

export const WorkGroupDocGroupIdSchema = OrcaWorkGroupLabelSchema.max(
  MAX_GROUP_ID_DOC_LENGTH,
  `work group id must be at most ${String(MAX_GROUP_ID_DOC_LENGTH)} chars so owg-/oin-/owp- doc names stay <= ${String(HERDR_DOC_NAME_MAX_LENGTH)} chars`,
);
export type WorkGroupDocGroupId = z.infer<typeof WorkGroupDocGroupIdSchema>;

export function workGroupRosterDocName(groupId: string): HerdrDocName {
  const validGroupId = WorkGroupDocGroupIdSchema.parse(groupId);
  return HerdrDocNameSchema.parse(`${WORK_GROUP_DOC_PREFIX_ROSTER}${validGroupId}`);
}

export function workGroupInboxDocName(groupId: string): HerdrDocName {
  const validGroupId = WorkGroupDocGroupIdSchema.parse(groupId);
  return HerdrDocNameSchema.parse(`${WORK_GROUP_DOC_PREFIX_INBOX}${validGroupId}`);
}

export function workGroupTicketTablesDocName(groupId: string): HerdrDocName {
  const validGroupId = WorkGroupDocGroupIdSchema.parse(groupId);
  return HerdrDocNameSchema.parse(`${WORK_GROUP_DOC_PREFIX_TICKET_TABLES}${validGroupId}`);
}

export const WorkGroupTerminalRefSchema = SlotHolderRefSchema;
export type WorkGroupTerminalRef = z.infer<typeof WorkGroupTerminalRefSchema>;

/** Why a launch candidate of a role was passed over (ADR 0032 section 4.2). */
export const RoleCandidateSkipReasonSchema = z.enum([
  "when_not_matched", "same_vendor_conflict", "same_model_conflict", "below_min_model_tier",
  "no_account_available", "command_not_installed", "model_not_available",
]);
export type RoleCandidateSkipReason = z.infer<typeof RoleCandidateSkipReasonSchema>;

function fallbackSelectionSchema<Reason extends z.ZodType<string>>(reason: Reason) {
  const candidate = RoleFallbackSchema.shape.id.nullable();
  return z.strictObject({
    selected: candidate,
    skipped: z.array(z.strictObject({ candidate, reason })).max(MAX_ROLE_FALLBACKS + 1),
  });
}

/** The candidate a role was started with (`null` = main config) and the ones tried before it: ids and reason codes only. */
export const FallbackSelectionSchema = fallbackSelectionSchema(RoleCandidateSkipReasonSchema);
export type FallbackSelection = z.infer<typeof FallbackSelectionSchema>;

/** 关掉的人留的底，够以后把他接回来；首条提示、凭证、环境变量不进来。 */
export const WorkGroupClosedMemberRecordSchema = z.strictObject({
  closedAt: IsoTimestampSchema, issueNumber: IssueNumberSchema, cwd: z.string().min(1).max(1024), launchArgs: z.array(z.string().max(200)).max(64),
  aiProgram: AiProgramIdSchema.nullable(), model: FixedModelIdSchema.nullable(), effort: ReasoningEffortSchema.nullable(), sessionId: ConversationSessionIdSchema.nullable(),
});
export type WorkGroupClosedMemberRecord = z.infer<typeof WorkGroupClosedMemberRecordSchema>;

/** `modelTier`, `rootRoleId` and `fallbackSelection` are absent in older rosters; unknown skip reasons still load. */
export const WorkGroupMemberRecordSchema = z.strictObject({
  terminalId: WorkGroupTerminalRefSchema,
  address: WorkGroupTerminalRefSchema,
  role: RoleIdSchema,
  deliveredReportSeq: z.number().int().nonnegative(),
  aiProgram: AiProgramIdSchema.optional(),
  model: FixedModelIdSchema.optional(),
  modelTier: ModelTierSchema.optional(),
  rootRoleId: RoleIdSchema.optional(),
  fallbackSelection: fallbackSelectionSchema(z.string().min(1).max(80)).optional(),
  degradedToSameVendor: z.boolean().optional(),
  sameVendorReview: z.boolean().optional(),
  accountSelection: AccountSelectionRecordReadSchema.optional(),
  agentId: AgentIdSchema.optional(),
  stagedDir: z.string().min(1).max(1024).optional(),
  closed: WorkGroupClosedMemberRecordSchema.optional(),
});
export type WorkGroupMemberRecord = z.infer<typeof WorkGroupMemberRecordSchema>;

export const WorkGroupWorktreeRecordSchema = z.strictObject({
  machineCode: MachineCodeSchema,
  branch: z.string().min(1).max(200),
  pathHash: Sha256HexSchema.optional(),
  repoPath: z.string().min(1).max(1024).optional(),
  worktreePath: z.string().min(1).max(1024).optional(),
  issueNumber: IssueNumberSchema.optional(),
});
export type WorkGroupWorktreeRecord = z.infer<typeof WorkGroupWorktreeRecordSchema>;

export const WorkGroupScratchDirRecordSchema = z.strictObject({
  machineCode: MachineCodeSchema,
  path: z.string().min(1).max(1024),
  repoPath: z.string().min(1).max(1024).optional(),
  issueNumber: IssueNumberSchema.optional(),
});
export type WorkGroupScratchDirRecord = z.infer<typeof WorkGroupScratchDirRecordSchema>;

export const WorkGroupPendingCleanupDirRecordSchema = z.strictObject({
  machineCode: MachineCodeSchema,
  dirPath: z.string().min(1).max(1024),
  agentId: AgentIdSchema.optional(),
  issueNumber: IssueNumberSchema.optional(),
});
export type WorkGroupPendingCleanupDirRecord = z.infer<typeof WorkGroupPendingCleanupDirRecordSchema>;

export const WorkGroupIsolatedSessionRecordSchema = z.strictObject({
  machineCode: MachineCodeSchema,
  sessionName: z.string().min(1).max(200),
  agentId: AgentIdSchema.optional(),
  issueNumber: IssueNumberSchema.optional(),
});
export type WorkGroupIsolatedSessionRecord = z.infer<typeof WorkGroupIsolatedSessionRecordSchema>;

export { PinnedAiProgramEntrySchema, type PinnedAiProgramEntry };

export const WorkGroupPinnedTablesSchema = z.strictObject({
  roles: z.array(RoleEntrySchema),
  aiPrograms: z.array(PinnedAiProgramEntrySchema),
  workflow: z.array(WorkflowNodeSchema),
});
export type WorkGroupPinnedTables = z.infer<typeof WorkGroupPinnedTablesSchema>;

const TICKET_KEY_PATTERN = /^[1-9]\d*$/u;

/** 组的按单锁配置记账文档（`owp-<组号>`）：`tickets` 按单号记版本号；`tables` 按版本号存非起组版本的配置快照。 */
export const WorkGroupTicketTablesDocSchema = z.strictObject({
  tickets: z.record(z.string().regex(TICKET_KEY_PATTERN), Sha256HexSchema),
  tables: z.record(Sha256HexSchema, WorkGroupPinnedTablesSchema).default({}),
});
export type WorkGroupTicketTablesDoc = z.infer<typeof WorkGroupTicketTablesDocSchema>;

export const WorkGroupPendingQueueAdvanceSchema = z.strictObject({
  from: WorkGroupTerminalRefSchema,
  seq: z.number().int().min(1),
  completedIssue: IssueNumberSchema,
  nextIssue: IssueNumberSchema.nullable(),
  remainingIssues: z.array(IssueNumberSchema).max(WORK_GROUP_ISSUE_QUEUE_MAX),
});
export type WorkGroupPendingQueueAdvance = z.infer<typeof WorkGroupPendingQueueAdvanceSchema>;

export const WorkGroupRosterDocSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  projectId: ProjectIdSchema,
  issueNumber: IssueNumberSchema,
  issueQueue: z.array(IssueNumberSchema).max(WORK_GROUP_ISSUE_QUEUE_MAX).default([]),
  completedIssues: z.array(IssueNumberSchema).max(WORK_GROUP_COMPLETED_ISSUES_MAX).default([]),
  pendingQueueAdvance: WorkGroupPendingQueueAdvanceSchema.optional(),
  leadTerminalId: WorkGroupTerminalRefSchema,
  configVersion: Sha256HexSchema,
  createdAt: IsoTimestampSchema,
  members: z.array(WorkGroupMemberRecordSchema),
  worktrees: z.array(WorkGroupWorktreeRecordSchema).default([]),
  scratchDirs: z.array(WorkGroupScratchDirRecordSchema).default([]),
  pendingCleanupDirs: z.array(WorkGroupPendingCleanupDirRecordSchema).default([]),
  isolatedSessions: z.array(WorkGroupIsolatedSessionRecordSchema).default([]),
  pinnedTables: WorkGroupPinnedTablesSchema.optional(),
  recentSelectionFailures: z
    .array(AccountSelectionFailureRecordSchema)
    .max(ACCOUNT_SELECTION_FAILURES_MAX)
    .optional(),
});
export type WorkGroupRosterDoc = z.infer<typeof WorkGroupRosterDocSchema>;

export const WorkGroupIndexDocSchema = z.strictObject({
  groups: z.array(WorkGroupDocGroupIdSchema),
});
export type WorkGroupIndexDoc = z.infer<typeof WorkGroupIndexDocSchema>;

export const InboxPendingSchema = z.strictObject({
  text: InboxAnswerTextSchema,
  by: InboxAnswerSchema.shape.by,
  version: z.number().int().min(1),
  acceptedAt: IsoTimestampSchema,
  sendAt: IsoTimestampSchema,
  toLiaison: z.boolean(),
});

export const InboxUnsentSchema = z.strictObject({
  text: InboxAnswerTextSchema,
  acceptedAt: IsoTimestampSchema,
  reason: z.enum(["question_changed", "nobody_left", "no_liaison", "send_failed"]),
});

export const InboxCheckSchema = z.strictObject({
  askedAt: IsoTimestampSchema,
  notFoundAt: IsoTimestampSchema.nullable(),
  notFoundText: InboxAnswerTextSchema.nullable(),
});

export const WorkGroupInboxEntrySchema = z.strictObject({
  id: InboxEntryIdSchema,
  seq: z.number().int().min(1),
  time: IsoTimestampSchema,
  from: WorkGroupTerminalRefSchema,
  role: RoleIdSchema,
  kind: ReportKindSchema,
  summary: z.string().min(1).max(2000),
  links: z.array(z.string().min(1).max(512)),
  read: z.boolean(),
  recoveredFromLabel: z.boolean().optional(),
  ask: InboxAskSchema.optional(), answer: InboxAnswerSchema.optional(), supersededBy: InboxEntryIdSchema.optional(),
  pending: InboxPendingSchema.optional(), unsent: InboxUnsentSchema.optional(), check: InboxCheckSchema.optional(),
});
export type WorkGroupInboxEntry = z.infer<typeof WorkGroupInboxEntrySchema>;

export const WorkGroupInboxDocSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  entries: z.array(WorkGroupInboxEntrySchema),
  /** 按报的那个终端记「清到第几号」，每个只留最大的一号；没有的当没清过。 */
  clearedSeqs: z.record(z.string(), z.number().int().min(1)).optional(),
});
export type WorkGroupInboxDoc = z.infer<typeof WorkGroupInboxDocSchema>;

export const StartWorkGroupInputSchema = z.strictObject({
  projectId: ProjectIdSchema,
  issueNumber: IssueNumberSchema,
  leadTerminalId: WorkGroupTerminalRefSchema.optional(),
  issueQueue: z
    .array(IssueNumberSchema)
    .max(WORK_GROUP_ISSUE_QUEUE_MAX)
    .refine(hasUniqueIssueNumbers, "issueQueue must not contain duplicate issue numbers")
    .optional(),
  leadRole: RoleIdSchema.optional(),
  machine: TargetMachineSchema.optional(),
  name: z.string().trim().min(1).max(MAX_AGENT_NAME_LENGTH).optional(),
  cwd: z.string().trim().min(1).max(1024).optional(),
  prompt: z.string().min(1).max(32_000).optional(),
});
export type StartWorkGroupInput = z.infer<typeof StartWorkGroupInputSchema>;

/** What a launch trusted by confirming the trust dialog on its own: just that directory, or the whole repository of a git worktree. */
export const TrustConfirmedSchema = z.enum(["directory", "repository"]);
export type TrustConfirmed = z.infer<typeof TrustConfirmedSchema>;

export const StartWorkGroupOutputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  configVersion: Sha256HexSchema,
  workGroup: WorkGroupRosterDocSchema,
  baseTerminalId: WorkGroupTerminalRefSchema.optional(),
  leadLaunched: z.boolean().optional(),
  trustConfirmed: TrustConfirmedSchema.optional(),
});
export type StartWorkGroupOutput = z.infer<typeof StartWorkGroupOutputSchema>;

export const ListWorkGroupsOutputSchema = z.strictObject({
  workGroups: z.array(WorkGroupRosterDocSchema),
});
export type ListWorkGroupsOutput = z.infer<typeof ListWorkGroupsOutputSchema>;

export const GetWorkGroupInputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
});
export type GetWorkGroupInput = z.infer<typeof GetWorkGroupInputSchema>;

export const GetWorkGroupOutputSchema = z.strictObject({
  workGroup: WorkGroupRosterDocSchema,
  inbox: z.array(WorkGroupInboxEntrySchema),
});
export type GetWorkGroupOutput = z.infer<typeof GetWorkGroupOutputSchema>;

export const SetWorkGroupQueueInputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  issues: z
    .array(IssueNumberSchema)
    .min(1)
    .max(WORK_GROUP_ISSUE_QUEUE_MAX)
    .refine(hasUniqueIssueNumbers, "issues must not contain duplicate issue numbers"),
});
export type SetWorkGroupQueueInput = z.infer<typeof SetWorkGroupQueueInputSchema>;

export const SetWorkGroupQueueOutputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  issueNumber: IssueNumberSchema,
  issueQueue: z.array(IssueNumberSchema).min(1).max(WORK_GROUP_ISSUE_QUEUE_MAX),
  completedIssues: z.array(IssueNumberSchema).max(WORK_GROUP_COMPLETED_ISSUES_MAX),
  leadName: z.string().min(1).max(200).optional(),
});
export type SetWorkGroupQueueOutput = z.infer<typeof SetWorkGroupQueueOutputSchema>;

export const WorkGroupQueueAdvancedSchema = z.strictObject({
  completedIssue: IssueNumberSchema,
  nextIssue: IssueNumberSchema.nullable(),
  remainingIssues: z.array(IssueNumberSchema).max(WORK_GROUP_ISSUE_QUEUE_MAX),
  leadName: z.string().min(1).max(200).optional(),
});
export type WorkGroupQueueAdvanced = z.infer<typeof WorkGroupQueueAdvancedSchema>;

export const ReportWorkGroupInputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  from: WorkGroupTerminalRefSchema,
  seq: z.number().int().min(1),
  report: ReportPayloadSchema,
});
export type ReportWorkGroupInput = z.infer<typeof ReportWorkGroupInputSchema>;

export const ReportWorkGroupOutputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  seq: z.number().int().min(1),
  deliveredReportSeq: z.number().int().nonnegative(),
  deduplicated: z.boolean(),
  /** The inbox entry of this report. Missing when it was reported before and the entry is gone by now. */
  entryId: InboxEntryIdSchema.optional(),
  queueAdvanced: WorkGroupQueueAdvancedSchema.optional(),
});
export type ReportWorkGroupOutput = z.infer<typeof ReportWorkGroupOutputSchema>;

export const WaitWorkGroupInputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  timeoutSeconds: z.number().positive().max(600).default(30),
});
export type WaitWorkGroupInput = z.infer<typeof WaitWorkGroupInputSchema>;

export const WaitWorkGroupOutputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  ended: z.boolean(),
  reason: z.string().min(1).max(120),
  terminal: WorkGroupTerminalRefSchema.nullable(),
  unreadCount: z.number().int().nonnegative(),
});
export type WaitWorkGroupOutput = z.infer<typeof WaitWorkGroupOutputSchema>;

/** `*_preserved` means the directory was kept, and names the check it did not pass. */
export const WORK_GROUP_WORKTREE_CLEANUP_STATUSES = [
  "removed", "dirty_preserved", "already_absent", "branch_changed_preserved", "detached_preserved",
  "unmerged_preserved", "unpushed_preserved", "check_failed_preserved",
] as const;
export const WorkGroupWorktreeCleanupStatusSchema = z.enum(WORK_GROUP_WORKTREE_CLEANUP_STATUSES);
export type WorkGroupWorktreeCleanupStatus = z.infer<typeof WorkGroupWorktreeCleanupStatusSchema>;

export const WORK_GROUP_CLEANUP_DETAIL_MAX = 2000;
export const WorkGroupDisbandWorktreeItemSchema = z.strictObject({
  machineCode: MachineCodeSchema,
  worktreePath: z.string().min(1).max(1024),
  status: WorkGroupWorktreeCleanupStatusSchema,
  detail: z.string().min(1).max(WORK_GROUP_CLEANUP_DETAIL_MAX).optional(),
});
export type WorkGroupDisbandWorktreeItem = z.infer<typeof WorkGroupDisbandWorktreeItemSchema>;

export const WorkGroupDisbandScratchDirItemSchema = z.strictObject({
  machineCode: MachineCodeSchema,
  path: z.string().min(1).max(1024),
  status: z.enum(["removed", "unpushed_preserved", "registered_inside_preserved", "check_failed_preserved", "remove_failed"]),
  detail: z.string().min(1).max(WORK_GROUP_CLEANUP_DETAIL_MAX).optional(),
});
export type WorkGroupDisbandScratchDirItem = z.infer<typeof WorkGroupDisbandScratchDirItemSchema>;

export const DisbandWorkGroupInputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  force: z.boolean().default(false),
});
export type DisbandWorkGroupInput = z.infer<typeof DisbandWorkGroupInputSchema>;

export const DisbandWorkGroupOutputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  disbanded: z.boolean(),
  stoppedMembers: z.array(WorkGroupTerminalRefSchema),
  releasedHolders: z.array(SlotHolderRefSchema),
  worktrees: z.array(WorkGroupDisbandWorktreeItemSchema),
  scratchDirs: z.array(WorkGroupDisbandScratchDirItemSchema).optional(),
  /** 没删的本地分支和原因。 */
  keptBranches: z.array(z.strictObject({ machineCode: MachineCodeSchema, branch: z.string().min(1).max(200), detail: z.string().min(1).max(WORK_GROUP_CLEANUP_DETAIL_MAX) })).optional(),
});
export type DisbandWorkGroupOutput = z.infer<typeof DisbandWorkGroupOutputSchema>;
