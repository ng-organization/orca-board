import { z } from "zod";
import { DecisionFieldsShape, checkDecisionFields } from "../questions/decision-item.ts";
import { IssueNumberSchema } from "../shared/collaboration-identifiers.ts";
import { RoleIdSchema } from "../shared/vocabulary.ts";
import { AccountBindingTableSchema } from "./account-bindings.ts";
import {
  AiProgramTableSchema, ModelTiersSchema, isModelTierAtLeast, resolveModelTier,
  type AiProgramEntry, type ModelTiers,
} from "./ai-programs.ts";
import {
  DEFAULT_ORCHESTRATION_LIMITS,
  MainAheadWatchTableSchema,
  ORCHESTRATION_MERGE_DEFAULTS,
  OrchestrationLimitsSchema,
  OrchestrationMergeConfigSchema,
  OrchestrationWorktreeConfigSchema,
  ProjectOverridesTableSchema,
} from "./project-merge.ts";
import {
  RoleTableSchema, describeRoleCandidate, normalizeRoleAccountAliases, resolveRoleCandidates, roleCandidateIssuePath,
  type RoleCandidate, type RoleEntry, type RoleTable,
} from "./roles.ts";

export const REPORT_KINDS = ["done", "decide", "stuck"] as const;
export const ReportKindSchema = z.enum(REPORT_KINDS);
export type ReportKind = z.infer<typeof ReportKindSchema>;

function isNonBlankText(value: string): boolean {
  return value.trim().length > 0;
}

function nonBlankTextSchema(maxLength: number, label: string) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine(isNonBlankText, `${label} must not be blank`);
}

export function isHttpEvidenceUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!/^https?:\/\//iu.test(trimmed) || /\s/u.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      parsed.hostname.length > 0
    );
  } catch (err: unknown) {
    if (err instanceof TypeError) return false;
    throw err;
  }
}

export const DoneReportPayloadSchema = z.strictObject({
  kind: z.literal("done"),
  summary: nonBlankTextSchema(2000, "summary"),
  links: z
    .array(z.string().min(1).max(512))
    .min(1)
    .refine(
      (links) => links.some(isHttpEvidenceUrl),
      "done report links must include at least one valid http(s) evidence URL",
    ),
  evidence: nonBlankTextSchema(4000, "evidence"),
  issueNumber: IssueNumberSchema.optional(),
});
export type DoneReportPayload = z.infer<typeof DoneReportPayloadSchema>;

export const DecideReportPayloadSchema = z.strictObject({
  kind: z.literal("decide"),
  question: nonBlankTextSchema(1000, "question"),
  options: z
    .array(z.string().min(1).max(500))
    .min(2)
    .max(4)
    .refine(
      (options) => options.filter(isNonBlankText).length >= 2,
      "decide report options must include at least two non-blank choices",
    ),
  recommendation: nonBlankTextSchema(500, "recommendation"),
  reason: nonBlankTextSchema(2000, "reason"),
  ...DecisionFieldsShape,
}).superRefine(checkDecisionFields);
export type DecideReportPayload = z.infer<typeof DecideReportPayloadSchema>;

export const StuckReportPayloadSchema = z.strictObject({
  kind: z.literal("stuck"),
  where: nonBlankTextSchema(500, "where"),
  tried: nonBlankTextSchema(2000, "tried"),
  needs: nonBlankTextSchema(1000, "needs"),
});
export type StuckReportPayload = z.infer<typeof StuckReportPayloadSchema>;

export const ReportPayloadSchema = z.discriminatedUnion("kind", [
  DoneReportPayloadSchema,
  DecideReportPayloadSchema,
  StuckReportPayloadSchema,
]);
export type ReportPayload = z.infer<typeof ReportPayloadSchema>;

export const WorkflowNodeSchema = z.strictObject({
  id: z
    .string()
    .regex(
      /^[a-z][a-z0-9_-]{0,31}$/u,
      "workflow node id must match ^[a-z][a-z0-9_-]{0,31}$",
    ),
  order: z.number().int().min(1),
  ownerRole: RoleIdSchema,
  inputs: z.array(z.string().min(1).max(120)).default([]),
  outputs: z.array(z.string().min(1).max(120)).default([]),
  handoffTo: z.array(z.string().min(1).max(64)).default([]),
  checks: z.array(z.string().min(1).max(80)).default([]),
});
export type WorkflowNode = z.infer<typeof WorkflowNodeSchema>;

function checkWorkflowHandoffs(
  nodes: readonly WorkflowNode[],
  nodeIds: ReadonlySet<string>,
  ctx: z.RefinementCtx,
): void {
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node === undefined) continue;
    for (let j = 0; j < node.handoffTo.length; j += 1) {
      const target = node.handoffTo[j];
      if (target !== undefined && !nodeIds.has(target)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "handoffTo", j],
          message: `workflow node "${node.id}" hands off to unknown node "${target}"`,
        });
      }
    }
  }
}

export const WorkflowTableSchema = z
  .array(WorkflowNodeSchema)
  .min(1)
  .superRefine((nodes, ctx) => {
    const seenIds = new Set<string>();
    const seenOrders = new Set<number>();
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (node === undefined) continue;
      if (seenIds.has(node.id)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "id"],
          message: `duplicate workflow node id "${node.id}"`,
        });
      }
      if (seenOrders.has(node.order)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "order"],
          message: `duplicate workflow node order ${String(node.order)}`,
        });
      }
      seenIds.add(node.id);
      seenOrders.add(node.order);
    }
    checkWorkflowHandoffs(nodes, seenIds, ctx);
  });
export type WorkflowTable = z.infer<typeof WorkflowTableSchema>;

type RoleTables = {
  readonly roles: RoleTable;
  readonly programsById: ReadonlyMap<string, AiProgramEntry>;
  readonly modelTiers: ModelTiers;
};

function checkCandidateProgram(
  role: RoleEntry, candidate: RoleCandidate, programsById: RoleTables["programsById"],
  report: (path: (string | number)[] | null, message: string) => void,
): void {
  const label = describeRoleCandidate(candidate);
  const { aiProgram, invocation, accountAlias } = candidate.role;
  const program = programsById.get(aiProgram);
  if (program === undefined) {
    report(roleCandidateIssuePath(role, candidate, ["aiProgram"]), `${label} references unknown aiProgram "${aiProgram}"`);
    return;
  }
  if (invocation !== program.mode) {
    report(
      roleCandidateIssuePath(role, candidate, ["invocation", "aiProgram"]),
      `${label} invocation "${invocation}" does not match aiProgram "${program.id}" mode "${program.mode}"`,
    );
  }
  if (program.mode === "gemini_app" && normalizeRoleAccountAliases(accountAlias).length > 1) {
    report(
      roleCandidateIssuePath(role, candidate, ["accountAlias", "aiProgram", "invocation"]),
      `${label} using gemini_app program "${program.id}" supports at most one accountAlias`,
    );
  }
}

/** Records each model's tier in the role table, so a table pinned by a work group keeps the tiers it was checked with. */
function withModelTiers(role: RoleEntry, modelTiers: ModelTiers): RoleEntry {
  const record = <T extends Pick<RoleEntry, "modelTier">>(entry: T, model: string): T => {
    const modelTier = resolveModelTier(model, modelTiers);
    const recorded = { ...entry };
    delete recorded.modelTier;
    return modelTier === null ? recorded : { ...recorded, modelTier };
  };
  const fallbacks = role.fallbacks?.map((fallback) => record(fallback, fallback.model ?? role.model));
  return { ...record(role, role.model), ...(fallbacks !== undefined ? { fallbacks } : {}) };
}

function describeTierViolation(candidate: RoleCandidate, modelTiers: ModelTiers): { readonly message: string; readonly hint: string } | null {
  const { model, minModelTier } = candidate.role;
  if (minModelTier === undefined) return null;
  const tier = resolveModelTier(model, modelTiers);
  if (tier !== null && isModelTierAtLeast(tier, minModelTier)) return null;
  const label = describeRoleCandidate(candidate);
  return tier === null
    ? {
        message: `${label} model "${model}" matches no [model_tiers] prefix, so min_model_tier = "${minModelTier}" cannot be checked`,
        hint: "Add a prefix for this model to the right tier under [model_tiers] in the local orchestration.toml; a local tier list replaces the default one, so repeat the prefixes you still need.",
      }
    : {
        message: `${label} model "${model}" is tier "${tier}", below min_model_tier = "${minModelTier}"`,
        hint: `Use a model of tier "${minModelTier}" or above.`,
      };
}

function validateRoleCandidates(tables: RoleTables, ctx: z.RefinementCtx): void {
  tables.roles.forEach((role, i) => {
    for (const candidate of resolveRoleCandidates(role)) {
      const report = (path: (string | number)[] | null, message: string, hint?: string): void => {
        if (path === null) return;
        ctx.addIssue({ code: "custom", path: ["roles", i, ...path], message, ...(hint !== undefined ? { params: { hint } } : {}) });
      };
      checkCandidateProgram(role, candidate, tables.programsById, report);
      const violation = describeTierViolation(candidate, tables.modelTiers);
      if (violation !== null) report(roleCandidateIssuePath(role, candidate, ["model"]), violation.message, violation.hint);
    }
  });
}

function validatePeerVendorConditions(tables: RoleTables, ctx: z.RefinementCtx): void {
  const rootRoleIds = new Set(tables.roles.filter((role) => (role.rootRoleId ?? role.id) === role.id).map((role) => role.id));
  const vendors = new Set([...tables.programsById.values()].flatMap((program) => Object.values(program.modelVendorRules)));
  tables.roles.forEach((role, i) => {
    (role.fallbacks ?? []).forEach((fallback, j) => {
      const peer = fallback.when?.peerVendorIs;
      if (peer === undefined) return;
      const path = ["roles", i, "fallbacks", j, "when", "peerVendorIs"];
      if (!rootRoleIds.has(peer.role)) {
        ctx.addIssue({
          code: "custom", path: [...path, "role"],
          message: `role "${role.id}" fallback "${fallback.id}" condition peer_vendor_is.role "${peer.role}" is not a root role`,
          params: { hint: "Name an existing role that does not declare extends." },
        });
      }
      if (!vendors.has(peer.vendor)) {
        ctx.addIssue({
          code: "custom", path: [...path, "vendor"],
          message: `role "${role.id}" fallback "${fallback.id}" condition peer_vendor_is.vendor "${peer.vendor}" is not a known vendor`,
          params: { hint: `Use a vendor from ai_programs.*.model_vendor_rules: ${[...vendors].sort().join(", ")}.` },
        });
      }
    });
  });
}

function validateWorkflowRefs(
  workflow: WorkflowTable,
  rolesById: ReadonlyMap<string, RoleEntry>,
  ctx: z.RefinementCtx,
): void {
  for (let i = 0; i < workflow.length; i += 1) {
    const node = workflow[i];
    if (node === undefined) continue;
    const owner = rolesById.get(node.ownerRole);
    if (owner?.kind === "side") {
      ctx.addIssue({
        code: "custom",
        path: ["workflow", i, "ownerRole"],
        message: `workflow node "${node.id}" cannot be owned by side role "${node.ownerRole}"`,
        params: { hint: 'Side roles stay outside work groups; pick a role without kind = "side".' },
      });
    }
    if (owner === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["workflow", i, "ownerRole"],
        message: `workflow node "${node.id}" references unknown ownerRole "${node.ownerRole}"`,
      });
    }
  }
}

export const OrchestrationTablesSchema = z
  .strictObject({
    /** Omitted by callers that predate tiers: no prefix is known then, so no role may declare `minModelTier`. */
    modelTiers: ModelTiersSchema.default(() => ({ strong: [], medium: [], light: [] })),
    roles: RoleTableSchema,
    aiPrograms: AiProgramTableSchema,
    workflow: WorkflowTableSchema,
    accountBindings: AccountBindingTableSchema.default([]),
    merge: OrchestrationMergeConfigSchema.default(() => ({ ...ORCHESTRATION_MERGE_DEFAULTS })),
    projectOverrides: ProjectOverridesTableSchema.default([]),
    limits: OrchestrationLimitsSchema.default(() => ({ ...DEFAULT_ORCHESTRATION_LIMITS })),
    mainAhead: MainAheadWatchTableSchema.default([]),
    worktree: OrchestrationWorktreeConfigSchema.default(() => ({ parentDirs: [] })),
    reportKinds: z.tuple([z.literal("done"), z.literal("decide"), z.literal("stuck")]),
  })
  .superRefine((tables, ctx) => {
    const programsById = new Map(tables.aiPrograms.map((program) => [program.id, program]));
    const roleTables: RoleTables = { roles: tables.roles, programsById, modelTiers: tables.modelTiers };
    validateRoleCandidates(roleTables, ctx);
    validatePeerVendorConditions(roleTables, ctx);
    validateWorkflowRefs(tables.workflow, new Map(tables.roles.map((role) => [role.id, role])), ctx);
  })
  .transform((tables) => ({ ...tables, roles: tables.roles.map((role) => withModelTiers(role, tables.modelTiers)) }));
export type OrchestrationTables = z.infer<typeof OrchestrationTablesSchema>;
