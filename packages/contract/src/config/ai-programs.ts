import { z } from "zod";
import type { QuotaProvider } from "../quota/quota-schemas.ts";

export const AI_PROGRAM_MODES = ["cli", "gemini_app"] as const;
export const AiProgramModeSchema = z.enum(AI_PROGRAM_MODES);
export type AiProgramMode = z.infer<typeof AiProgramModeSchema>;

export const AI_PROGRAM_ADAPTERS = [
  "builtin:claude_code",
  "builtin:agy",
  "builtin:codex",
  "builtin:gemini_app",
  "custom",
] as const;
export const AiProgramAdapterSchema = z.enum(AI_PROGRAM_ADAPTERS);
export type AiProgramAdapter = z.infer<typeof AiProgramAdapterSchema>;

export const AI_PROGRAM_STATUS_REPORTINGS = ["osc7501", "unknown"] as const;
export const AiProgramStatusReportingSchema = z.enum(
  AI_PROGRAM_STATUS_REPORTINGS,
);
export type AiProgramStatusReporting = z.infer<
  typeof AiProgramStatusReportingSchema
>;

export const AiProgramIdSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9_-]{0,31}$/u,
    "aiProgram id must match ^[a-z][a-z0-9_-]{0,31}$",
  );
export type AiProgramId = z.infer<typeof AiProgramIdSchema>;

export const TargetMachineSchema = z
  .string()
  .regex(
    /^(?:m1|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$/u,
    'machine must be "m1" or a valid herdr-core machine identifier',
  );
export type TargetMachine = z.infer<typeof TargetMachineSchema>;

export const ModelVendorRulesSchema = z.record(
  z.string().min(1).max(64),
  z.string().min(1).max(64),
);
export type ModelVendorRules = z.infer<typeof ModelVendorRulesSchema>;

function defaultStatusReporting(
  adapter: AiProgramAdapter,
  mode: AiProgramMode,
): AiProgramStatusReporting {
  if (adapter === "custom" || adapter === "builtin:gemini_app" || mode === "gemini_app") {
    return "unknown";
  }
  return "osc7501";
}

const AiProgramBaseObjectSchema = z.strictObject({
  id: AiProgramIdSchema,
  mode: AiProgramModeSchema,
  defaultMachine: TargetMachineSchema.default("m1"),
  adapter: AiProgramAdapterSchema,
  command: z.array(z.string().min(1).max(200)).min(1).max(32).optional(),
  modelCheckCommand: z
    .array(z.string().min(1).max(200))
    .min(1)
    .max(32)
    .optional(),
  modelVendorRules: ModelVendorRulesSchema,
  statusReporting: AiProgramStatusReportingSchema.optional(),
});

export const PinnedAiProgramEntrySchema = AiProgramBaseObjectSchema.extend({
  statusReporting: AiProgramStatusReportingSchema.default("osc7501"),
});
export type PinnedAiProgramEntry = z.infer<typeof PinnedAiProgramEntrySchema>;

export const AiProgramEntrySchema = AiProgramBaseObjectSchema.superRefine(
  (entry, ctx) => {
    if (entry.adapter === "custom" && entry.command === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["command"],
        message: 'adapter "custom" requires a non-empty command template',
      });
    }
    if (entry.adapter === "builtin:gemini_app" && entry.mode !== "gemini_app") {
      ctx.addIssue({
        code: "custom",
        path: ["mode"],
        message: 'adapter "builtin:gemini_app" requires mode "gemini_app"',
      });
    }
  },
).transform((entry) => ({
  ...entry,
  statusReporting:
    entry.statusReporting ?? defaultStatusReporting(entry.adapter, entry.mode),
}));
export type AiProgramEntry = z.infer<typeof AiProgramEntrySchema>;

export const AiProgramTableSchema = z
  .array(AiProgramEntrySchema)
  .min(1)
  .superRefine((programs, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < programs.length; i += 1) {
      const entry = programs[i];
      if (entry === undefined) continue;
      if (seen.has(entry.id)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "id"],
          message: `duplicate aiProgram id "${entry.id}"`,
        });
      }
      seen.add(entry.id);
    }
  });
export type AiProgramTable = z.infer<typeof AiProgramTableSchema>;

function matchesVendorPrefix(modelLower: string, prefixLower: string): boolean {
  if (!modelLower.startsWith(prefixLower)) {
    return false;
  }
  if (prefixLower.length >= 2) {
    return true;
  }
  const next = modelLower[prefixLower.length];
  return next === undefined || !/[a-z]/u.test(next);
}

/**
 * Resolves the model vendor from `modelId` using the program's prefix rules
 * (longest prefix wins; single-letter prefixes require a non-letter boundary
 * so `"o"` matches `"o3"` but not `"opus"`).
 */
export function resolveModelVendor(
  modelId: string,
  program: Pick<AiProgramEntry, "modelVendorRules">,
): string | null {
  const normalized = modelId.trim().toLowerCase();
  if (normalized.length === 0) {
    return null;
  }
  const rules = Object.entries(program.modelVendorRules)
    .map(([prefix, vendor]) => [prefix.trim().toLowerCase(), vendor] as const)
    .filter(([prefix]) => prefix.length > 0)
    .sort((a, b) => b[0].length - a[0].length);
  for (const [prefix, vendor] of rules) {
    if (matchesVendorPrefix(normalized, prefix)) {
      return vendor;
    }
  }
  return null;
}

/**
 * Maps an AI program strictly by its `adapter` to its quota provider domain.
 * Custom adapters and `builtin:gemini_app` have no quota provider (`null`).
 */
export function resolveQuotaProviderForAiProgram(
  program: Pick<AiProgramEntry, "adapter">,
): QuotaProvider | null {
  switch (program.adapter) {
    case "builtin:claude_code":
      return "claude_code";
    case "builtin:agy":
      return "agy";
    case "builtin:codex":
      return "codex";
    case "builtin:gemini_app":
    case "custom":
      return null;
  }
}
