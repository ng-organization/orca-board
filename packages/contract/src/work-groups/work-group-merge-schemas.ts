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
  reportedAt: IsoTimestampSchema.optional(),
});
export type WorkGroupMergeTaskRecord = z.infer<
  typeof WorkGroupMergeTaskRecordSchema
>;

export const WorkGroupMergesDocSchema = z.strictObject({
  tasks: z.array(WorkGroupMergeTaskRecordSchema),
});
export type WorkGroupMergesDoc = z.infer<typeof WorkGroupMergesDocSchema>;

export const MergeWorkGroupInputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  pr: z.number().int().positive(),
  waitMinutes: z.number().int().min(1).max(1440).optional(),
  headCommit: z.string().min(1).max(128).optional(),
  wait: z.boolean().default(true),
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
  summary: z.string().min(1).max(2000),
});
export type MergeWorkGroupOutput = z.infer<typeof MergeWorkGroupOutputSchema>;
