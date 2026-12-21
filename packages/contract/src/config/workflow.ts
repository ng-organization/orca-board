import { z } from "zod";
import { IssueNumberSchema } from "../shared/collaboration-identifiers.ts";
import { RoleIdSchema } from "../shared/vocabulary.ts";
import { AccountBindingTableSchema } from "./account-bindings.ts";
import { AiProgramTableSchema } from "./ai-programs.ts";
import {
  ORCHESTRATION_MERGE_DEFAULTS,
  OrchestrationMergeConfigSchema,
  OrchestrationWorktreeConfigSchema,
  ProjectOverridesTableSchema,
} from "./project-merge.ts";
import { RoleTableSchema, normalizeRoleAccountAliases } from "./roles.ts";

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
});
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

function validateRoleProgramRefs(
  roles: z.infer<typeof RoleTableSchema>,
  programsById: ReadonlyMap<string, z.infer<typeof AiProgramTableSchema>[number]>,
  ctx: z.RefinementCtx,
): void {
  for (let i = 0; i < roles.length; i += 1) {
    const role = roles[i];
    if (role === undefined) continue;
    const program = programsById.get(role.aiProgram);
    if (program === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["roles", i, "aiProgram"],
        message: `role "${role.id}" references unknown aiProgram "${role.aiProgram}"`,
      });
      continue;
    }
    if (role.invocation !== program.mode) {
      ctx.addIssue({
        code: "custom",
        path: ["roles", i, "invocation"],
        message: `role "${role.id}" invocation "${role.invocation}" does not match aiProgram "${program.id}" mode "${program.mode}"`,
      });
    }
    if (
      program.mode === "gemini_app" &&
      normalizeRoleAccountAliases(role.accountAlias).length > 1
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["roles", i, "accountAlias"],
        message: `role "${role.id}" using gemini_app program "${program.id}" supports at most one accountAlias`,
      });
    }
  }
}

function validateWorkflowRefs(
  workflow: WorkflowTable,
  roleIds: ReadonlySet<string>,
  ctx: z.RefinementCtx,
): void {
  for (let i = 0; i < workflow.length; i += 1) {
    const node = workflow[i];
    if (node === undefined) continue;
    if (!roleIds.has(node.ownerRole)) {
      ctx.addIssue({
        code: "custom",
        path: ["workflow", i, "ownerRole"],
        message: `workflow node "${node.id}" references unknown ownerRole "${node.ownerRole}"`,
      });
    }
  }
}

export const DEFAULT_ORCHESTRATION_LIMITS = {
  stallMinutes: 20,
  quotaRelaunchGapMinutes: 10,
  newGroupGraceSeconds: 180,
  supervisorIntervalSeconds: 30,
  gcSweepGapSeconds: 300,
  accountQuotaCapPct: 100,
  fiveHourQuotaCapPct: 90,
  burnBeforeResetHours: 12,
  borrowMinRemainingPct: 10,
  quotaMaxStaleSeconds: 1800,
} as const;

export const OrchestrationLimitsSchema = z.strictObject({
  stallMinutes: z.number().int().min(1).max(1440).default(DEFAULT_ORCHESTRATION_LIMITS.stallMinutes),
  quotaRelaunchGapMinutes: z.number().int().min(1).max(1440).default(DEFAULT_ORCHESTRATION_LIMITS.quotaRelaunchGapMinutes),
  newGroupGraceSeconds: z.number().int().min(0).max(3600).default(DEFAULT_ORCHESTRATION_LIMITS.newGroupGraceSeconds),
  supervisorIntervalSeconds: z.number().int().min(1).max(600).default(DEFAULT_ORCHESTRATION_LIMITS.supervisorIntervalSeconds),
  gcSweepGapSeconds: z.number().int().min(0).max(86400).default(DEFAULT_ORCHESTRATION_LIMITS.gcSweepGapSeconds),
  accountQuotaCapPct: z.number().int().min(1).max(100).default(DEFAULT_ORCHESTRATION_LIMITS.accountQuotaCapPct),
  fiveHourQuotaCapPct: z.number().int().min(1).max(100).default(DEFAULT_ORCHESTRATION_LIMITS.fiveHourQuotaCapPct),
  burnBeforeResetHours: z.number().int().min(0).max(168).default(DEFAULT_ORCHESTRATION_LIMITS.burnBeforeResetHours),
  borrowMinRemainingPct: z.number().int().min(1).max(100).default(DEFAULT_ORCHESTRATION_LIMITS.borrowMinRemainingPct),
  quotaMaxStaleSeconds: z.number().int().min(60).max(86400).default(DEFAULT_ORCHESTRATION_LIMITS.quotaMaxStaleSeconds),
});
export type OrchestrationLimits = z.infer<typeof OrchestrationLimitsSchema>;

export const DEFAULT_MAIN_AHEAD_IGNORE_PATTERNS = ["docs/**", "*.md"] as const;

function noControlPathSchema(label: string) {
  return z
    .string()
    .min(1)
    .max(1024)
    .refine(isNonBlankText, `${label} must not be blank`)
    .refine((value) => !/\p{Cc}/u.test(value), `${label} must not contain control characters`);
}

function noWhitespaceTokenSchema(maxLength: number, label: string) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => !/[\s\p{Cc}]/u.test(value), `${label} must not contain whitespace or control characters`);
}

export const MainAheadWatchEntrySchema = z.strictObject({
  id: z
    .string()
    .regex(
      /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/u,
      "mainAhead watch id must match ^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$",
    ),
  repoDir: noControlPathSchema("repoDir"),
  deployedDir: noControlPathSchema("deployedDir"),
  remote: noWhitespaceTokenSchema(64, "remote").default("origin"),
  branch: noWhitespaceTokenSchema(128, "branch").default("main"),
  ignorePatterns: z
    .array(z.string().min(1).max(200))
    .max(64)
    .default(() => [...DEFAULT_MAIN_AHEAD_IGNORE_PATTERNS]),
});
export type MainAheadWatchEntry = z.infer<typeof MainAheadWatchEntrySchema>;

export const MainAheadWatchTableSchema = z
  .array(MainAheadWatchEntrySchema)
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry === undefined) continue;
      if (seen.has(entry.id)) {
        ctx.addIssue({
          code: "custom",
          path: [i, "id"],
          message: `duplicate mainAhead watch id "${entry.id}"`,
        });
      }
      seen.add(entry.id);
    }
  });
export type MainAheadWatchTable = z.infer<typeof MainAheadWatchTableSchema>;

export const OrchestrationTablesSchema = z
  .strictObject({
    roles: RoleTableSchema,
    aiPrograms: AiProgramTableSchema,
    workflow: WorkflowTableSchema,
    accountBindings: AccountBindingTableSchema.default([]),
    merge: OrchestrationMergeConfigSchema.default(() => ({ ...ORCHESTRATION_MERGE_DEFAULTS })),
    projectOverrides: ProjectOverridesTableSchema.default([]),
    limits: OrchestrationLimitsSchema.default(() => ({ ...DEFAULT_ORCHESTRATION_LIMITS })),
    mainAhead: MainAheadWatchTableSchema.default([]),
    worktree: OrchestrationWorktreeConfigSchema.default(() => ({ parentDirs: [] })),
    reportKinds: z.tuple([
      z.literal("done"),
      z.literal("decide"),
      z.literal("stuck"),
    ]),
  })
  .superRefine((tables, ctx) => {
    const programsById = new Map(
      tables.aiPrograms.map((program) => [program.id, program]),
    );
    const roleIds = new Set(tables.roles.map((role) => role.id));
    validateRoleProgramRefs(tables.roles, programsById, ctx);
    validateWorkflowRefs(tables.workflow, roleIds, ctx);
  });
export type OrchestrationTables = z.infer<typeof OrchestrationTablesSchema>;
