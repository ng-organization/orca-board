import { z } from "zod";
import { IsoTimestampSchema } from "../shared/identifiers.ts";
import {
  WorkGroupDocGroupIdSchema,
  WorkGroupTerminalRefSchema,
} from "./work-group-schemas.ts";

export const SUPERVISOR_NOTICE_KINDS = [
  "report",
  "lead_missing",
  "lead_error",
  "lead_stalled",
  "quota_relaunched",
  "quota_relaunch_failed",
  "main_ahead",
] as const;
export const SupervisorNoticeKindSchema = z.enum(SUPERVISOR_NOTICE_KINDS);
export type SupervisorNoticeKind = z.infer<typeof SupervisorNoticeKindSchema>;

export const SupervisorNoticeSchema = z.strictObject({
  kind: SupervisorNoticeKindSchema,
  dedupeKey: z.string().min(1).max(256),
  time: IsoTimestampSchema,
  summary: z.string().min(1).max(2000),
  groupId: WorkGroupDocGroupIdSchema.optional(),
  terminal: WorkGroupTerminalRefSchema.optional(),
  links: z.array(z.string().min(1).max(512)).default([]),
  meta: z.record(z.string(), z.unknown()).optional(),
});
export type SupervisorNotice = z.infer<typeof SupervisorNoticeSchema>;

export const WAIT_ALL_WORK_GROUPS_REASONS = [
  "notices",
  "timeout",
  "aborted",
] as const;
export const WaitAllWorkGroupsReasonSchema = z.enum(
  WAIT_ALL_WORK_GROUPS_REASONS,
);
export type WaitAllWorkGroupsReason = z.infer<
  typeof WaitAllWorkGroupsReasonSchema
>;

export const WaitAllWorkGroupsInputSchema = z.strictObject({
  timeoutSeconds: z.number().positive().max(3600).default(30),
  groupIds: z.array(WorkGroupDocGroupIdSchema).min(1).max(100).optional(),
  includeMainAhead: z.boolean().default(true),
});
export type WaitAllWorkGroupsInput = z.infer<
  typeof WaitAllWorkGroupsInputSchema
>;

export const WaitAllWorkGroupsOutputSchema = z.strictObject({
  timedOut: z.boolean(),
  reason: WaitAllWorkGroupsReasonSchema,
  notices: z.array(SupervisorNoticeSchema),
});
export type WaitAllWorkGroupsOutput = z.infer<
  typeof WaitAllWorkGroupsOutputSchema
>;
