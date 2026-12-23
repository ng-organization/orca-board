import { z } from "zod";
import { ReasoningEffortSchema } from "../conversation/conversation-telemetry.ts";
import { LOCAL_MACHINE_CODE } from "../shared/identifiers.ts";
import { LIAISON_ROLE_ID, RoleIdSchema } from "../shared/vocabulary.ts";
import {
  AiProgramIdSchema, AiProgramModeSchema, FixedModelIdSchema, ModelTierSchema, TargetMachineSchema,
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

export const MAX_ROLE_ACCOUNT_ALIASES = 32;

export const ACCOUNT_SELECTION_STRATEGIES = ["quota_and_load", "ordered_first_available"] as const;
export const AccountSelectionStrategySchema = z.enum(ACCOUNT_SELECTION_STRATEGIES);
export type AccountSelectionStrategy = z.infer<typeof AccountSelectionStrategySchema>;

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
    aliases.forEach((alias, i) => {
      if (aliases.indexOf(alias) === i) return;
      ctx.addIssue({
        code: "custom",
        path: [i],
        message: `duplicate accountAlias "${alias}" in role account pool`,
      });
    });
  });

export const RoleAccountAliasSchema = z.union([AccountAliasSchema, RoleAccountAliasArraySchema]);
export type RoleAccountAlias = z.infer<typeof RoleAccountAliasSchema>;

/**
 * Normalizes a role's polymorphic `accountAlias` (`string | string[] | undefined`)
 * into an ordered readonly array of semantic aliases.
 */
export function normalizeRoleAccountAliases(
  accountAlias: RoleAccountAlias | undefined,
): readonly string[] {
  if (accountAlias === undefined) return [];
  return Array.isArray(accountAlias) ? accountAlias : [accountAlias];
}

export function isMasterPinnedRole(
  role: Pick<RoleEntry, "id" | "canSpawnChildren">,
): boolean {
  return role.id === LIAISON_ROLE_ID || role.canSpawnChildren;
}

export const RoleKindSchema = z.enum(["work_group", "side"]);
export type RoleKind = z.infer<typeof RoleKindSchema>;

export const MAX_ROLE_FALLBACKS = 16;

/** Role settings a fallback may replace; everything else is fixed by the role itself (ADR 0032 section 4.2). */
const RoleFallbackOverridesSchema = z.strictObject({
  invocation: AiProgramModeSchema.optional(),
  aiProgram: AiProgramIdSchema.optional(),
  model: FixedModelIdSchema.optional(),
  effort: ReasoningEffortSchema.optional(),
  accountAlias: RoleAccountAliasSchema.optional(),
  accountSelectionStrategy: AccountSelectionStrategySchema.optional(),
  allowBorrowExpiring: z.boolean().optional(),
  machine: TargetMachineSchema.optional(),
});
export type RoleFallbackOverrides = z.infer<typeof RoleFallbackOverridesSchema>;

export const RoleFallbackSchema = RoleFallbackOverridesSchema.extend({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/u, "fallback id must match ^[a-z][a-z0-9_-]{0,31}$"),
  order: z.number().int("order must be a positive integer").min(1, "order must be a positive integer"),
  when: z.strictObject({ peerVendorIs: z.strictObject({ role: RoleIdSchema, vendor: z.string().min(1).max(64) }) }).optional(),
  /** Tier of the model this fallback runs; computed by the loader, never written in TOML. */
  modelTier: ModelTierSchema.optional(),
});
export type RoleFallback = z.infer<typeof RoleFallbackSchema>;

const RoleFallbacksSchema = z
  .array(RoleFallbackSchema)
  .max(MAX_ROLE_FALLBACKS, `a role supports at most ${String(MAX_ROLE_FALLBACKS)} fallbacks`)
  .superRefine((fallbacks, ctx) => {
    fallbacks.forEach((fallback, index) => {
      if (fallbacks.findIndex((other) => other.id === fallback.id) !== index) {
        ctx.addIssue({ code: "custom", path: [index, "id"], message: `duplicate fallback id "${fallback.id}"` });
      }
      const sameOrder = fallbacks.find((other) => other !== fallback && other.order === fallback.order);
      if (sameOrder !== undefined) {
        ctx.addIssue({
          code: "custom", path: [index, "order"],
          message: `fallback "${fallback.id}" has the same order ${String(fallback.order)} as fallback "${sameOrder.id}"`,
          params: { hint: "Give every fallback of a role a different positive integer order." },
        });
      }
    });
  });

/**
 * `kind`, `rootRoleId` and `fallbacks` are always filled in by the config loader. They stay optional here
 * because role tables pinned in older rosters lack them: read absent as "work_group", the role's own id, and none.
 */
const RoleEntryObjectSchema = z.strictObject({
  id: RoleIdSchema,
  layer: RoleLayerSchema,
  kind: RoleKindSchema.optional(),
  /** Topmost role of the `extends` chain; computed by the loader, never written in TOML. */
  rootRoleId: RoleIdSchema.optional(),
  displayName: z.string().min(1).max(80),
  summary: z.string().min(1).max(300),
  charter: CharterOverrideSchema.optional(),
  invocation: AiProgramModeSchema,
  aiProgram: AiProgramIdSchema,
  model: FixedModelIdSchema,
  /** Tier of `model`, absent when no `[model_tiers]` prefix matches; computed by the loader, never written in TOML. */
  modelTier: ModelTierSchema.optional(),
  minModelTier: ModelTierSchema.optional(),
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
  fallbacks: RoleFallbacksSchema.optional(),
});
export type RoleEntry = z.infer<typeof RoleEntryObjectSchema>;

/** One launch candidate: the role with every setting filled in, plus the fallback it came from (`null` = main config). */
export interface RoleCandidate {
  readonly fallback: RoleFallback | null;
  readonly role: Omit<RoleEntry, "fallbacks">;
}

/** Only picks fields: candidates are also expanded while validating, when values may still be malformed. */
function pickFallbackSettings({ ...settings }: Partial<RoleFallback>): RoleFallbackOverrides {
  delete settings.id;
  delete settings.order;
  delete settings.when;
  delete settings.modelTier;
  return settings;
}

export function sortRoleFallbacks(fallbacks: readonly RoleFallback[]): RoleFallback[] {
  return [...fallbacks].sort((a, b) => a.order - b.order);
}

/**
 * Expands a role into `[main config, ...fallbacks by ascending order]`. This is the only definition of what a
 * fallback looks like once it takes effect; config validation and role launching must both go through it.
 * A fallback that switches the AI program without naming accounts drops the role's accounts: an alias is bound
 * to one account tool per device, so it means nothing to another program.
 */
export function resolveRoleCandidates(role: RoleEntry): readonly RoleCandidate[] {
  const { fallbacks = [], ...main } = role;
  return [
    { fallback: null, role: main },
    ...sortRoleFallbacks(fallbacks).map((fallback): RoleCandidate => {
      const overrides = pickFallbackSettings(fallback);
      const base = { ...main };
      if (overrides.aiProgram !== undefined && overrides.aiProgram !== main.aiProgram) delete base.accountAlias;
      if (overrides.model !== undefined) delete base.modelTier;
      return {
        fallback,
        role: {
          ...base, ...overrides,
          ...(overrides.model !== undefined && fallback.modelTier !== undefined ? { modelTier: fallback.modelTier } : {}),
          invocation: overrides.invocation ?? main.invocation,
          aiProgram: overrides.aiProgram ?? main.aiProgram, model: overrides.model ?? main.model,
        },
      };
    }),
  ];
}

/**
 * Schema path (below the role) to blame when a check over `fields` fails for `candidate`, or `null` when the
 * fallback sets none of them: it then fails exactly as the main config does, which is already reported.
 */
export function roleCandidateIssuePath(
  role: RoleEntry,
  candidate: RoleCandidate,
  fields: readonly [keyof RoleFallbackOverrides, ...(keyof RoleFallbackOverrides)[]],
): (string | number)[] | null {
  const { fallback } = candidate;
  if (fallback === null) return [fields[0]];
  const field = fields.find((name) => fallback[name] !== undefined);
  return field === undefined ? null : ["fallbacks", (role.fallbacks ?? []).indexOf(fallback), field];
}

export function describeRoleCandidate(candidate: RoleCandidate): string {
  const role = `role "${candidate.role.id}"`;
  return candidate.fallback === null ? role : `${role} fallback "${candidate.fallback.id}"`;
}

function checkRoleCandidates(role: RoleEntry, ctx: z.RefinementCtx): void {
  for (const candidate of resolveRoleCandidates(role)) {
    const { machine, invocation, accountAlias } = candidate.role;
    const machinePath = roleCandidateIssuePath(role, candidate, ["machine"]);
    if (machinePath !== null && isMasterPinnedRole(role) && machine !== undefined && machine !== LOCAL_MACHINE_CODE) {
      ctx.addIssue({
        code: "custom",
        path: machinePath,
        message: `${describeRoleCandidate(candidate)} must run on "${LOCAL_MACHINE_CODE}" (liaison and roles with canSpawnChildren=true cannot be pinned to remote machine "${machine}")`,
      });
    }
    const accountPath = roleCandidateIssuePath(role, candidate, ["accountAlias", "invocation", "aiProgram"]);
    if (accountPath !== null && invocation === "gemini_app" && normalizeRoleAccountAliases(accountAlias).length > 1) {
      ctx.addIssue({
        code: "custom",
        path: accountPath,
        message: `${describeRoleCandidate(candidate)} with invocation "gemini_app" supports at most one accountAlias`,
      });
    }
  }
}

function checkSideRole(role: RoleEntry, ctx: z.RefinementCtx): void {
  if (role.kind !== "side") return;
  const hint = 'Roles with kind = "side" need layer = 1 and can_spawn_children = false.';
  if (role.layer !== 1) {
    ctx.addIssue({ code: "custom", path: ["layer"], message: `side role "${role.id}" must be on layer 1`, params: { hint } });
  }
  if (role.canSpawnChildren) {
    ctx.addIssue({ code: "custom", path: ["canSpawnChildren"], message: `side role "${role.id}" cannot spawn children`, params: { hint } });
  }
}

export const RoleEntrySchema = RoleEntryObjectSchema.superRefine((role, ctx) => {
  checkRoleCandidates(role, ctx);
  checkSideRole(role, ctx);
  if (role.mustDifferVendorFrom.includes(role.id)) {
    ctx.addIssue({
      code: "custom",
      path: ["mustDifferVendorFrom"],
      message: `role "${role.id}" cannot list itself in mustDifferVendorFrom`,
    });
  }
});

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
