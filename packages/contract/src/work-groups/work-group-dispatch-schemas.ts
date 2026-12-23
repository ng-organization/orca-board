import { z } from "zod";
import { AiProgramIdSchema, FixedModelIdSchema, TargetMachineSchema } from "../config/ai-programs.ts";
import { ReportPayloadSchema } from "../config/workflow.ts";
import {
  MAX_AGENT_NAME_LENGTH,
  ProjectIdSchema,
} from "../shared/identifiers.ts";
import { RoleIdSchema } from "../shared/vocabulary.ts";
import type { HerdrDocName } from "./slot-schemas.ts";
import {
  WorkGroupInboxEntrySchema,
  WorkGroupTerminalRefSchema,
} from "./work-group-schemas.ts";

export const WORK_GROUP_DISPATCH_INBOX_DOC_NAME: HerdrDocName = "oin-dispatch";
export const WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID = "dispatch" as const;
export const DEFAULT_LEAD_ROLE_ID = "lead" as const;
export const DEFAULT_DISPATCHER_ROLE_ID = "dispatcher" as const;
export const ORCA_BASE_TERMINAL_NAME = "orca-base" as const;
export const ORCA_BASE_ROLE_LABEL = "base" as const;

export const DispatchWorkGroupsInputSchema = z.strictObject({
  projectId: ProjectIdSchema,
  event: z.string().trim().min(1).max(32_000),
  role: RoleIdSchema.optional(),
  machine: TargetMachineSchema.optional(),
  name: z.string().trim().min(1).max(MAX_AGENT_NAME_LENGTH).optional(),
  cwd: z.string().trim().min(1).max(1024).optional(),
});
export type DispatchWorkGroupsInput = z.infer<
  typeof DispatchWorkGroupsInputSchema
>;

/** What a launch trusted by confirming the trust dialog on its own: just the directory it was started in. */
export const TrustConfirmedSchema = z.enum(["directory"]);
export type TrustConfirmed = z.infer<typeof TrustConfirmedSchema>;

export const DispatchWorkGroupsOutputSchema = z.strictObject({
  dispatchId: z.string().min(1).max(120),
  terminalId: WorkGroupTerminalRefSchema,
  address: WorkGroupTerminalRefSchema,
  machine: TargetMachineSchema,
  role: RoleIdSchema,
  aiProgram: AiProgramIdSchema,
  model: FixedModelIdSchema,
  inboxDocName: z.literal(WORK_GROUP_DISPATCH_INBOX_DOC_NAME),
  trustConfirmed: TrustConfirmedSchema.optional(),
});
export type DispatchWorkGroupsOutput = z.infer<
  typeof DispatchWorkGroupsOutputSchema
>;

export const ReportDispatchInputSchema = z.strictObject({
  from: WorkGroupTerminalRefSchema,
  seq: z.number().int().min(1),
  report: ReportPayloadSchema,
});
export type ReportDispatchInput = z.infer<typeof ReportDispatchInputSchema>;

export const ReportDispatchOutputSchema = z.strictObject({
  inboxDocName: z.literal(WORK_GROUP_DISPATCH_INBOX_DOC_NAME),
  entry: WorkGroupInboxEntrySchema,
  duplicate: z.boolean(),
});
export type ReportDispatchOutput = z.infer<typeof ReportDispatchOutputSchema>;

export const DispatchInboxDocSchema = z.strictObject({
  groupId: z.literal(WORK_GROUP_DISPATCH_INBOX_DOC_GROUP_ID),
  entries: z.array(WorkGroupInboxEntrySchema),
});
export type DispatchInboxDoc = z.infer<typeof DispatchInboxDocSchema>;
