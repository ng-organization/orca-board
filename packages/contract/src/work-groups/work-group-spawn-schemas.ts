import { z } from "zod";
import { AiProgramIdSchema, FixedModelIdSchema, ModelTierSchema, TargetMachineSchema } from "../config/ai-programs.ts";
import { AccountSelectionRecordSchema } from "../quota/account-selection-schemas.ts";
import { IssueNumberSchema } from "../shared/collaboration-identifiers.ts";
import { MAX_AGENT_NAME_LENGTH } from "../shared/identifiers.ts";
import { RoleIdSchema } from "../shared/vocabulary.ts";
import { SlotScopeSchema } from "./slot-schemas.ts";
import {
  FallbackSelectionSchema,
  TrustConfirmedSchema,
  WorkGroupDocGroupIdSchema,
  WorkGroupTerminalRefSchema,
} from "./work-group-schemas.ts";

export const WORK_GROUP_DEVICE_CHECK_IDS = [
  "hc_version",
  "leak_guard_shims",
  "gitleaks",
  "private_words",
  "gh_auth",
  "runtime",
  "keeps_running_after_logout",
] as const;
export const WorkGroupDeviceCheckIdSchema = z.enum(WORK_GROUP_DEVICE_CHECK_IDS);
export type WorkGroupDeviceCheckId = z.infer<typeof WorkGroupDeviceCheckIdSchema>;

export const WORK_GROUP_DEVICE_CHECK_STATUSES = [
  "pass",
  "fail",
  "not_applicable",
] as const;
export const WorkGroupDeviceCheckStatusSchema = z.enum(
  WORK_GROUP_DEVICE_CHECK_STATUSES,
);
export type WorkGroupDeviceCheckStatus = z.infer<
  typeof WorkGroupDeviceCheckStatusSchema
>;

export const WorkGroupDeviceCheckItemSchema = z.strictObject({
  id: WorkGroupDeviceCheckIdSchema,
  status: WorkGroupDeviceCheckStatusSchema,
  message: z.string().min(1).max(2000),
  fix: z.string().min(1).max(1000).optional(),
});
export type WorkGroupDeviceCheckItem = z.infer<
  typeof WorkGroupDeviceCheckItemSchema
>;

export const CheckWorkGroupDeviceInputSchema = z.strictObject({
  machine: TargetMachineSchema,
});
export type CheckWorkGroupDeviceInput = z.infer<
  typeof CheckWorkGroupDeviceInputSchema
>;

export const CheckWorkGroupDeviceOutputSchema = z.strictObject({
  ok: z.boolean(),
  machine: TargetMachineSchema,
  checks: z.array(WorkGroupDeviceCheckItemSchema),
  message: z.string().min(1).max(4000).optional(),
});
export type CheckWorkGroupDeviceOutput = z.infer<
  typeof CheckWorkGroupDeviceOutputSchema
>;

export const SpawnWorkGroupWorktreeInputSchema = z.strictObject({
  originUrl: z.string().min(1).max(1024),
  repoPath: z.string().min(1).max(1024),
  worktreePath: z.string().min(1).max(1024),
  branch: z.string().min(1).max(200),
  baseRef: z.string().min(1).max(200).optional(),
});
export type SpawnWorkGroupWorktreeInput = z.infer<
  typeof SpawnWorkGroupWorktreeInputSchema
>;

export const SpawnWorkGroupPretestsInputSchema = z.strictObject({
  repoPath: z.string().min(1).max(1024),
  pretestsCommit: z.string().min(1).max(200),
  headCommit: z.string().min(1).max(200),
});
export type SpawnWorkGroupPretestsInput = z.infer<
  typeof SpawnWorkGroupPretestsInputSchema
>;

export const SpawnWorkGroupInputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  role: RoleIdSchema,
  machine: TargetMachineSchema.optional(),
  name: z.string().trim().min(1).max(MAX_AGENT_NAME_LENGTH).optional(),
  ticket: IssueNumberSchema.optional(),
  prompt: z.string().min(1).max(32_000).optional(),
  worktree: SpawnWorkGroupWorktreeInputSchema.optional(),
  slotScopes: z.array(SlotScopeSchema).max(32).optional(),
  workflowNode: z.string().trim().min(1).max(64).optional(),
  pretests: SpawnWorkGroupPretestsInputSchema.optional(),
});
export type SpawnWorkGroupInput = z.infer<typeof SpawnWorkGroupInputSchema>;

/** Why a role with the command sandbox switched on was started without it (ADR 0041 section 5). */
export const COMMAND_SANDBOX_REFUSALS = [
  "not_claude",
  "no_working_directory",
  "not_macos",
  "claude_version_unknown",
  "claude_too_old",
  "user_settings_unreadable",
  "user_proxy_port",
  "user_settings_conflict",
  "sandbox_exec_failed",
  /** A step of the check broke down, or the repository could not be asked about. */
  "check_failed",
  "output_dir_failed",
] as const;
export type CommandSandboxRefusal = (typeof COMMAND_SANDBOX_REFUSALS)[number];

export const SpawnCommandSandboxSchema = z.union([
  z.strictObject({ enabled: z.literal(true) }),
  z.strictObject({ enabled: z.literal(false), reason: z.enum(COMMAND_SANDBOX_REFUSALS) }),
  z.strictObject({
    enabled: z.literal(false),
    /** The program exited before it got its task, and was started again without the sandbox. */
    reason: z.literal("sandbox_start_failed"),
    exitCode: z.number().int().optional(),
    nextStep: z.string().min(1).max(1000),
  }),
]);
export type SpawnCommandSandbox = z.infer<typeof SpawnCommandSandboxSchema>;

export const SpawnWorkGroupOutputSchema = z.strictObject({
  groupId: WorkGroupDocGroupIdSchema,
  terminalId: WorkGroupTerminalRefSchema,
  address: WorkGroupTerminalRefSchema,
  machine: TargetMachineSchema,
  role: RoleIdSchema,
  aiProgram: AiProgramIdSchema,
  model: FixedModelIdSchema,
  /** Absent when no `[model_tiers]` prefix matches the model. */
  modelTier: ModelTierSchema.optional(),
  rootRoleId: RoleIdSchema.optional(),
  fallbackSelection: FallbackSelectionSchema.optional(),
  degradedToSameVendor: z.boolean(),
  accountSelection: AccountSelectionRecordSchema.optional(),
  /** Present only for a role with `command_sandbox` on. */
  commandSandbox: SpawnCommandSandboxSchema.optional(),
  trustConfirmed: TrustConfirmedSchema.optional(),
  warning: z.string().min(1).max(2000).optional(),
});
export type SpawnWorkGroupOutput = z.infer<typeof SpawnWorkGroupOutputSchema>;
