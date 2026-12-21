import { z } from "zod";
import { AiProgramIdSchema, TargetMachineSchema } from "../config/ai-programs.ts";
import { AccountAliasSchema, FixedModelIdSchema } from "../config/roles.ts";
import { ProjectIdSchema } from "../shared/identifiers.ts";
import { RoleIdSchema } from "../shared/vocabulary.ts";
import { WorkGroupTerminalRefSchema } from "./work-group-schemas.ts";

export const DEFAULT_SIDE_CONCLUSION_MARKER = "REVIEW-DONE";

export const SideIdSchema = z
  .string()
  .regex(/^side-[a-z0-9-]+$/u, "sideId must match ^side-[a-z0-9-]+$")
  .max(64);
export type SideId = z.infer<typeof SideIdSchema>;

const NoControlCharsSchema = z
  .string()
  .refine((value) => !/\p{Cc}/u.test(value), "must not contain control characters");

const SideAbsolutePathSchema = NoControlCharsSchema.pipe(z.string().trim().min(1).max(1024)).refine(
  (value) => value.startsWith("/") && !value.split(/[\\/]/u).includes(".."),
  "must be an absolute path without '..' segments",
);

export const StartSideTaskInputSchema = z.strictObject({
  role: RoleIdSchema,
  purpose: z.string().trim().min(1).max(500),
  prompt: z.string().trim().min(1).max(32_000),
  projectId: ProjectIdSchema.optional(),
  outputFile: SideAbsolutePathSchema.optional(),
  cwd: SideAbsolutePathSchema.optional(),
  machine: TargetMachineSchema.optional(),
  authorRole: RoleIdSchema.optional(),
  authorVendor: z.string().trim().min(1).max(64).optional(),
  marker: NoControlCharsSchema.pipe(z.string().trim().min(1).max(120)).optional(),
});
export type StartSideTaskInput = z.infer<typeof StartSideTaskInputSchema>;

export const StartSideTaskOutputSchema = z.strictObject({
  sideId: SideIdSchema,
  role: RoleIdSchema,
  terminalId: WorkGroupTerminalRefSchema,
  machine: TargetMachineSchema,
  aiProgram: AiProgramIdSchema,
  model: FixedModelIdSchema,
  vendor: z.string().min(1).max(64),
  accountAlias: AccountAliasSchema.optional(),
  outputFile: z.string().min(1).max(1024),
  marker: z.string().min(1).max(120),
  degradedToSameVendor: z.boolean(),
  warning: z.string().min(1).max(2000).optional(),
  labels: z.record(z.string(), z.string()),
});
export type StartSideTaskOutput = z.infer<typeof StartSideTaskOutputSchema>;
