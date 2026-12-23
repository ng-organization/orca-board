import { z } from "zod";
import { defineProcedure } from "../api-definition/procedure.ts";
import { AiProgramIdSchema, FixedModelIdSchema, TargetMachineSchema } from "../config/ai-programs.ts";
import { AccountAliasSchema } from "../config/roles.ts";
import { ProjectIdSchema } from "../shared/identifiers.ts";
import { RoleIdSchema } from "../shared/vocabulary.ts";
import { TrustConfirmedSchema } from "./work-group-dispatch-schemas.ts";
import { WorkGroupTerminalRefSchema } from "./work-group-schemas.ts";

export const DEFAULT_SIDE_CONCLUSION_MARKER = "REVIEW-DONE";

export const SideIdSchema = z
  .string()
  .regex(/^side-[a-z0-9-]+$/u, "sideId must match ^side-[a-z0-9-]+$")
  .max(64);
export type SideId = z.infer<typeof SideIdSchema>;

// 控制字符检查必须在 trim 之前：否则首尾的 \n、\t 会被先削掉而漏检。长度上限留在输入侧，OpenAPI 才带得出 minLength/maxLength。
function safeText(maxLength: number): z.ZodPipe<z.ZodString, z.ZodString> {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => !/\p{Cc}/u.test(value), "must not contain control characters")
    .pipe(z.string().trim().min(1));
}

const SideAbsolutePathSchema = safeText(1024).refine(
  (value) => value.startsWith("/") && !value.split(/[\\/]/u).includes(".."),
  "must be an absolute path without '..' segments",
);

const SideOutputFileSchema = SideAbsolutePathSchema.refine(
  (value) => !value.endsWith("/"),
  "must be a file path, not a directory",
);

export const StartSideTaskInputSchema = z.strictObject({
  role: RoleIdSchema,
  purpose: z.string().trim().min(1).max(500),
  prompt: z.string().trim().min(1).max(32_000),
  projectId: ProjectIdSchema.optional(),
  outputFile: SideOutputFileSchema.optional(),
  cwd: SideAbsolutePathSchema.optional(),
  machine: TargetMachineSchema.optional(),
  authorRole: RoleIdSchema.optional(),
  authorVendor: z.string().trim().min(1).max(64).optional(),
  marker: safeText(120).optional(),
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
  trustConfirmed: TrustConfirmedSchema.optional(),
  labels: z.record(z.string(), z.string()),
});
export type StartSideTaskOutput = z.infer<typeof StartSideTaskOutputSchema>;

export const startSideTaskProcedure = defineProcedure({
  method: "POST",
  path: "/side/start",
  summary: "Start a one-off layer-1 side task terminal without creating a work group",
  description:
    "Starts a layer-1 non-spawning side task role (such as researcher, side_reviewer, or prototyper) after enforcing vendor-difference rules, binding configured account wrappers, defaulting the conclusion file under the server state directory, and tagging the terminal with group=side.",
  tags: ["side"],
  access: { auth: "bearer", allowedIdentities: ["owner", "role"] },
  cli: { exposeToAiCli: false },
})
  .input(StartSideTaskInputSchema)
  .output(StartSideTaskOutputSchema);

export const SIDE_COMMON_SCHEMAS = {
  StartSideTaskInput: { schema: StartSideTaskInputSchema },
  StartSideTaskOutput: { schema: StartSideTaskOutputSchema },
} as const;
