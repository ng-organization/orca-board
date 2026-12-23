import { z } from "zod";
import { MachineCodeSchema } from "../shared/identifiers.ts";

/** `*_preserved` means the directory was kept, and names the check it did not pass. */
export const WORK_GROUP_WORKTREE_CLEANUP_STATUSES = [
  "removed",
  "dirty_preserved",
  "already_absent",
  "branch_changed_preserved",
  "detached_preserved",
  "unmerged_preserved",
  "unpushed_preserved",
  "check_failed_preserved",
] as const;
export const WorkGroupWorktreeCleanupStatusSchema = z.enum(
  WORK_GROUP_WORKTREE_CLEANUP_STATUSES,
);
export type WorkGroupWorktreeCleanupStatus = z.infer<
  typeof WorkGroupWorktreeCleanupStatusSchema
>;

export const WORK_GROUP_CLEANUP_DETAIL_MAX = 2000;
export const WorkGroupDisbandWorktreeItemSchema = z.strictObject({
  machineCode: MachineCodeSchema,
  worktreePath: z.string().min(1).max(1024),
  status: WorkGroupWorktreeCleanupStatusSchema,
  detail: z.string().min(1).max(WORK_GROUP_CLEANUP_DETAIL_MAX).optional(),
});
export type WorkGroupDisbandWorktreeItem = z.infer<
  typeof WorkGroupDisbandWorktreeItemSchema
>;

export const WORK_GROUP_SCRATCH_CLEANUP_STATUSES = [
  "removed",
  "unpushed_preserved",
  "check_failed_preserved",
  "remove_failed",
] as const;
export const WorkGroupDisbandScratchDirItemSchema = z.strictObject({
  machineCode: MachineCodeSchema,
  path: z.string().min(1).max(1024),
  status: z.enum(WORK_GROUP_SCRATCH_CLEANUP_STATUSES),
  detail: z.string().min(1).max(WORK_GROUP_CLEANUP_DETAIL_MAX).optional(),
});
export type WorkGroupDisbandScratchDirItem = z.infer<
  typeof WorkGroupDisbandScratchDirItemSchema
>;
