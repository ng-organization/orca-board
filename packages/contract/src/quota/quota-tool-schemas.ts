import { z } from "zod";
import { hasUnscrubbedHomePath } from "../shared/opaque-id-and-home-path.ts";
import { containsEmailLikeText } from "./quota-email-scrub.ts";

const MAX_QUOTA_TOOL_NAME_LENGTH = 80;
const MAX_QUOTA_TOOL_COMMAND_ARG_LENGTH = 200;
const MAX_QUOTA_TOOL_COMMAND_ARGS = 24;
const MAX_QUOTA_TOOL_INSTALL_COMMAND_LENGTH = 240;

function quotaSafeTextSchema(maxLength: number, label: string) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((text) => text.trim().length > 0, `${label} must not be blank`)
    .refine(
      (text) => text.length > maxLength || !containsEmailLikeText(text),
      `${label} must not contain email-like text`,
    )
    .refine(
      (text) => text.length > maxLength || !hasUnscrubbedHomePath(text),
      `${label} must not contain unscrubbed home directory paths`,
    );
}

const QuotaToolNameSchema = quotaSafeTextSchema(
  MAX_QUOTA_TOOL_NAME_LENGTH,
  "Quota tool name",
);
const QuotaToolCommandArgSchema = quotaSafeTextSchema(
  MAX_QUOTA_TOOL_COMMAND_ARG_LENGTH,
  "Quota tool command argument",
);
const QuotaToolInstallCommandSchema = quotaSafeTextSchema(
  MAX_QUOTA_TOOL_INSTALL_COMMAND_LENGTH,
  "Quota tool install command",
);

export const QuotaToolConfigSchema = z.strictObject({
  tool_name: QuotaToolNameSchema.optional(),
  query_command: z
    .array(QuotaToolCommandArgSchema)
    .min(1)
    .max(MAX_QUOTA_TOOL_COMMAND_ARGS)
    .optional(),
  install_command: QuotaToolInstallCommandSchema.optional(),
});
export type QuotaToolConfig = z.infer<typeof QuotaToolConfigSchema>;

export const QuotaToolsSectionSchema = z.strictObject({
  claude_code: QuotaToolConfigSchema.optional(),
  agy: QuotaToolConfigSchema.optional(),
  codex: QuotaToolConfigSchema.optional(),
});
export type QuotaToolsSection = z.infer<typeof QuotaToolsSectionSchema>;

export const QuotaRecommendedToolSchema = z.strictObject({
  toolName: QuotaToolNameSchema,
  installCommand: QuotaToolInstallCommandSchema,
});
export type QuotaRecommendedTool = z.infer<typeof QuotaRecommendedToolSchema>;
