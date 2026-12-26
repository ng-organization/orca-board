import { z } from "zod";
import {
  IsoTimestampSchema,
  ProjectIdSchema,
} from "../shared/identifiers.ts";
import {
  HerdrDocNameSchema,
  type HerdrDocName,
} from "./slot-schemas.ts";
import { WorkGroupDocGroupIdSchema } from "./work-group-schemas.ts";

export const WORK_GROUPS_MERGES_DOC_NAME: HerdrDocName =
  HerdrDocNameSchema.parse("orca-merges");

export const MergeFailedCheckSchema = z.strictObject({
  name: z.string().min(1).max(300),
  conclusion: z.string().min(1).max(120),
  url: z.string().min(1).max(1024).optional(),
});
export type MergeFailedCheck = z.infer<typeof MergeFailedCheckSchema>;

export const WORK_GROUP_MERGE_STATUSES = [
  "merged",
  "waiting",
  "closed",
  "ejected",
  "timed_out",
] as const;
export const WorkGroupMergeStatusSchema = z.enum(WORK_GROUP_MERGE_STATUSES);
export type WorkGroupMergeStatus = z.infer<typeof WorkGroupMergeStatusSchema>;

export const WORK_GROUP_MERGE_METHODS = [
  "merge_queue",
  "rebase",
  "squash",
  "merge",
] as const;
export const WorkGroupMergeMethodSchema = z.enum(WORK_GROUP_MERGE_METHODS);
export type WorkGroupMergeMethod = z.infer<typeof WorkGroupMergeMethodSchema>;

/** Why a merge is stuck or left the queue. */
export const MergeReasonSchema = z.enum(["conflict", "checks_failed", "removed_from_queue", "not_queued"]);
export type MergeReason = z.infer<typeof MergeReasonSchema>;

/** Problems already reported for one head commit, so the same thing is reported only once. */
export const PrAlertStateSchema = z.strictObject({
  headCommit: z.string().min(1).max(128),
  sequence: z.number().int().min(0),
  conflict: z.boolean(),
  redChecks: z.array(z.string().min(1).max(300)),
});
export type PrAlertState = z.infer<typeof PrAlertStateSchema>;

export const WorkGroupMergeTaskRecordSchema = z.strictObject({
  id: z.string().min(1).max(180),
  groupId: WorkGroupDocGroupIdSchema,
  projectId: ProjectIdSchema,
  remote: z.string().min(1).max(512),
  repoSlug: z.string().min(1).max(200),
  prNumber: z.number().int().positive(),
  prUrl: z.string().min(1).max(1024),
  headCommit: z.string().min(1).max(128),
  method: WorkGroupMergeMethodSchema,
  enqueuedAt: IsoTimestampSchema,
  deadlineAt: IsoTimestampSchema,
  status: WorkGroupMergeStatusSchema,
  failedChecks: z.array(MergeFailedCheckSchema),
  inboxSeq: z.number().int().positive().optional(),
  reasons: z.array(MergeReasonSchema).optional(),
  seenInQueue: z.boolean().optional(),
  alerts: PrAlertStateSchema.optional(),
  unreadRounds: z.number().int().min(0).optional(),
  absentRounds: z.number().int().min(0).optional(),
  conflictStatusUnavailable: z.boolean().optional(),
  reportedAt: IsoTimestampSchema.optional(),
  /** What moving in the queue did to this pull request; written with every later report about it. */
  moveNote: z.string().min(1).max(2000).optional(),
});
export type WorkGroupMergeTaskRecord = z.infer<
  typeof WorkGroupMergeTaskRecordSchema
>;

/** One pull request a move took out of the merge queue: taken out, sent back, or not sent back. */
const MergeMoveEntrySchema = z.strictObject({
  prNumber: z.number().int().positive(),
  prId: z.string().min(1).max(200),
  headCommit: z.string().min(1).max(128).optional(),
  state: z.enum(["removed", "returned", "lost"]),
});

/** A move that is under way: who it is for and what it has taken out of the queue. */
const MergeMoveSchema = z.strictObject({
  id: z.string().min(1).max(300),
  groupId: WorkGroupDocGroupIdSchema,
  remote: z.string().min(1).max(512),
  repoSlug: z.string().min(1).max(200),
  targetPr: z.number().int().positive(),
  startedAt: IsoTimestampSchema,
  entries: z.array(MergeMoveEntrySchema),
});

export const WorkGroupMergesDocSchema = z.strictObject({
  tasks: z.array(WorkGroupMergeTaskRecordSchema),
  moves: z.array(MergeMoveSchema).optional(),
  /** Goes up with every change to `moves` and every send, so a reader can tell that one happened while it looked at the queue. */
  moveRevision: z.number().int().min(0).optional(),
});
export type WorkGroupMergesDoc = z.infer<typeof WorkGroupMergesDocSchema>;

export const MergeWorkGroupInputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  pr: z.number().int().positive(),
  waitMinutes: z.number().int().min(1).max(1440).optional(),
  headCommit: z.string().min(1).max(128).optional(),
  wait: z.boolean().default(true),
  moveForward: z.boolean().optional().describe("Move ahead of queued PRs without cancelling running checks (waits for running PRs to finish)."),
  jump: z.boolean().optional().describe("Jump to the front of the merge queue; interrupts and causes running checks to rerun (requires confirmJump: true)."),
  confirmJump: z.boolean().optional().describe("Confirm jumping to the front of the merge queue even though running checks will rerun."),
});
export type MergeWorkGroupInput = z.infer<typeof MergeWorkGroupInputSchema>;

export const MergeWorkGroupOutputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  prNumber: z.number().int().positive(),
  prUrl: z.string().min(1).max(1024),
  repoSlug: z.string().min(1).max(200),
  headCommit: z.string().min(1).max(128),
  method: WorkGroupMergeMethodSchema,
  status: WorkGroupMergeStatusSchema,
  enqueued: z.boolean(),
  inboxSeq: z.number().int().positive().nullable(),
  failedChecks: z.array(MergeFailedCheckSchema),
  reasons: z.array(MergeReasonSchema).optional(),
  conflictStatusUnavailable: z.boolean().optional(),
  movedForward: z.boolean().optional(),
  queuePosition: z.number().int().positive().nullable().optional(),
  movedPrs: z.array(z.number().int().positive()).optional(),
  movedForwardFailed: z.boolean().optional(),
  noMergeQueue: z.boolean().optional(),
  alreadyRunning: z.boolean().optional(),
  summary: z.string().min(1).max(2000),
});
export type MergeWorkGroupOutput = z.infer<typeof MergeWorkGroupOutputSchema>;
