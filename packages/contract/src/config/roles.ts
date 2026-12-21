import { z } from "zod";
import { ReasoningEffortSchema } from "../conversation/conversation-telemetry.ts";
import { LOCAL_MACHINE_CODE } from "../shared/identifiers.ts";
import { LIAISON_ROLE_ID, RoleIdSchema } from "../shared/vocabulary.ts";
import {
  AiProgramIdSchema,
  AiProgramModeSchema,
  TargetMachineSchema,
  type AiProgramEntry,
} from "./ai-programs.ts";

export const TOOL_POLICIES = ["read_only", "verifier", "worker"] as const;
export const ToolPolicySchema = z.enum(TOOL_POLICIES);
export type ToolPolicy = z.infer<typeof ToolPolicySchema>;

export const RoleLayerSchema = z.union([z.literal(1), z.literal(2)]);
export type RoleLayer = z.infer<typeof RoleLayerSchema>;

export const MAX_ROLE_CHARTER_LINES = 150;

const UNFILLED_PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /\{\{[^}]+\}\}/u,
  /\b(?:TBD|FIXME)\b/u,
  /\bTODO:/u,
];

const AMBIGUOUS_MODEL_ALIASES: ReadonlySet<string> = new Set([
  "latest",
  "auto",
  "default",
  "current",
  "stable",
  "any",
  "none",
  "best",
  "fable",
  "opus",
  "opusplan",
  "sonnet",
  "haiku",
  "flash",
  "flash-lite",
  "pro",
  "mini",
  "nano",
  "claude",
  "gemini",
  "gpt",
  "codex",
]);

const BRACKET_CONTEXT_SUFFIX_PATTERN = /\[\d+[kKmM]?\]$/u;
const FLOATING_MODEL_SUFFIX_PATTERN = /[-:]latest$/iu;

function isFixedModelId(value: string): boolean {
  const base = value.replace(BRACKET_CONTEXT_SUFFIX_PATTERN, "").toLowerCase();
  return (
    base.length > 0 &&
    !AMBIGUOUS_MODEL_ALIASES.has(base) &&
    !FLOATING_MODEL_SUFFIX_PATTERN.test(base)
  );
}

export function validateRoleCharterText(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return "charter body must not be empty";
  }
  const lineCount = trimmed.split(/\r?\n/u).length;
  if (lineCount > MAX_ROLE_CHARTER_LINES) {
    return `charter exceeds ${String(MAX_ROLE_CHARTER_LINES)} lines (${String(lineCount)})`;
  }
  for (const pattern of UNFILLED_PLACEHOLDER_PATTERNS) {
    if (pattern.test(trimmed)) {
      return "charter contains unfilled placeholder marker";
    }
  }
  return null;
}

export const CharterOverrideSchema = z.string().superRefine((text, ctx) => {
  const reason = validateRoleCharterText(text);
  if (reason !== null) {
    ctx.addIssue({ code: "custom", message: reason });
  }
});

export const FixedModelIdSchema = z
  .string()
  .trim()
  .min(1, "model must be a fixed model id, not empty")
  .max(160)
  .refine(
    (value) => !/[\s\p{Cc}]/u.test(value),
    "model must not contain whitespace or control characters",
  )
  .refine(
    isFixedModelId,
    "model must be a fixed model id, not an ambiguous or floating alias (e.g. latest/auto/default/*-latest/opus/opusplan/best/flash-lite)",
  );

export const MAX_ROLE_ACCOUNT_ALIASES = 32;

export const ACCOUNT_SELECTION_STRATEGIES = [
  "quota_and_load",
  "ordered_first_available",
] as const;
export const AccountSelectionStrategySchema = z.enum(
  ACCOUNT_SELECTION_STRATEGIES,
);
export type AccountSelectionStrategy = z.infer<
  typeof AccountSelectionStrategySchema
>;

export const AccountAliasSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (value) => !/^\d+$/u.test(value),
    "accountAlias must be a semantic alias, not a numeric account index",
  )
  .regex(
    /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u,
    "accountAlias must start with a letter and contain only letters, digits, hyphens, or underscores",
  );

const RoleAccountAliasArraySchema = z
  .array(AccountAliasSchema)
  .min(1, "accountAlias array must not be empty")
  .max(
    MAX_ROLE_ACCOUNT_ALIASES,
    `accountAlias array must contain at most ${String(MAX_ROLE_ACCOUNT_ALIASES)} entries`,
  )
  .superRefine((aliases, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < aliases.length; i += 1) {
      const alias = aliases[i];
      if (alias === undefined) continue;
      if (seen.has(alias)) {
        ctx.addIssue({
          code: "custom",
          path: [i],
          message: `duplicate accountAlias "${alias}" in role account pool`,
        });
      }
      seen.add(alias);
    }
  });

export const RoleAccountAliasSchema = z.union([
  AccountAliasSchema,
  RoleAccountAliasArraySchema,
]);
export type RoleAccountAlias = z.infer<typeof RoleAccountAliasSchema>;

/**
 * Normalizes a role's polymorphic `accountAlias` (`string | string[] | undefined`)
 * into an ordered readonly array of semantic aliases.
 */
export function normalizeRoleAccountAliases(
  accountAlias: RoleAccountAlias | undefined,
): readonly string[] {
  if (accountAlias === undefined) {
    return [];
  }
  return Array.isArray(accountAlias) ? accountAlias : [accountAlias];
}

export function isMasterPinnedRole(
  role: Pick<RoleEntry, "id" | "canSpawnChildren">,
): boolean {
  return role.id === LIAISON_ROLE_ID || role.canSpawnChildren;
}

export const RoleEntrySchema = z
  .strictObject({
    id: RoleIdSchema,
    layer: RoleLayerSchema,
    displayName: z.string().min(1).max(80),
    summary: z.string().min(1).max(300),
    charter: CharterOverrideSchema.optional(),
    invocation: AiProgramModeSchema,
    aiProgram: AiProgramIdSchema,
    model: FixedModelIdSchema,
    effort: ReasoningEffortSchema.optional(),
    accountAlias: RoleAccountAliasSchema.optional(),
    accountSelectionStrategy: AccountSelectionStrategySchema.optional(),
    allowBorrowExpiring: z.boolean().optional(),
    machine: TargetMachineSchema.optional(),
    canSpawnChildren: z.boolean().default(false),
    mustDifferVendorFrom: z.array(RoleIdSchema).default([]),
    escalateQuestionsToParent: z.boolean().default(false),
    maxConcurrentPerProject: z.number().int().min(1).max(64).optional(),
    toolPolicy: ToolPolicySchema,
  })
  .superRefine((role, ctx) => {
    if (
      isMasterPinnedRole(role) &&
      role.machine !== undefined &&
      role.machine !== LOCAL_MACHINE_CODE
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["machine"],
        message: `role "${role.id}" must run on "${LOCAL_MACHINE_CODE}" (liaison and roles with canSpawnChildren=true cannot be pinned to remote machine "${role.machine}")`,
      });
    }
    if (
      role.invocation === "gemini_app" &&
      normalizeRoleAccountAliases(role.accountAlias).length > 1
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["accountAlias"],
        message: `role "${role.id}" with invocation "gemini_app" supports at most one accountAlias`,
      });
    }
    if (role.mustDifferVendorFrom.includes(role.id)) {
      ctx.addIssue({
        code: "custom",
        path: ["mustDifferVendorFrom"],
        message: `role "${role.id}" cannot list itself in mustDifferVendorFrom`,
      });
    }
  });
export type RoleEntry = z.infer<typeof RoleEntrySchema>;

function checkRoleVendorReferences(
  roles: readonly RoleEntry[],
  roleIds: ReadonlySet<string>,
  ctx: z.RefinementCtx,
): void {
  for (let i = 0; i < roles.length; i += 1) {
    const entry = roles[i];
    if (entry === undefined) continue;
    for (let j = 0; j < entry.mustDifferVendorFrom.length; j += 1) {
      const target = entry.mustDifferVendorFrom[j];
      if (target !== undefined && !roleIds.has(target)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "mustDifferVendorFrom", j],
          message: `unknown role "${target}" referenced in mustDifferVendorFrom`,
        });
      }
    }
  }
}

export const RoleTableSchema = z
  .array(RoleEntrySchema)
  .min(1)
  .superRefine((roles, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < roles.length; i += 1) {
      const entry = roles[i];
      if (entry === undefined) continue;
      if (seen.has(entry.id)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "id"],
          message: `duplicate role id "${entry.id}"`,
        });
      }
      seen.add(entry.id);
    }
    if (!seen.has(LIAISON_ROLE_ID)) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: `role table must include the "${LIAISON_ROLE_ID}" role`,
      });
    }
    checkRoleVendorReferences(roles, seen, ctx);
  });
export type RoleTable = z.infer<typeof RoleTableSchema>;

/**
 * Resolves the target execution machine for a role. Liaison and any role that
 * can spawn children are always pinned to `m1` regardless of the AI program's
 * remote `defaultMachine` (ADR 0026).
 */
export function resolveRoleTargetMachine(
  role: Pick<RoleEntry, "id" | "canSpawnChildren" | "machine">,
  program: Pick<AiProgramEntry, "defaultMachine">,
): string {
  if (isMasterPinnedRole(role)) {
    return LOCAL_MACHINE_CODE;
  }
  return role.machine ?? program.defaultMachine;
}
