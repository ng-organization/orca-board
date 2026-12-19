import { z } from "zod";
import { RoleIdSchema } from "../shared/vocabulary.ts";
import { AiProgramTableSchema } from "./ai-programs.ts";
import { RoleTableSchema } from "./roles.ts";

export const REPORT_KINDS = ["done", "decide", "stuck"] as const;
export const ReportKindSchema = z.enum(REPORT_KINDS);
export type ReportKind = z.infer<typeof ReportKindSchema>;

export const DoneReportPayloadSchema = z.strictObject({
  kind: z.literal("done"),
  summary: z.string().min(1).max(2000),
  links: z.array(z.string().min(1).max(512)).min(1),
  evidence: z.string().min(1).max(4000),
});
export type DoneReportPayload = z.infer<typeof DoneReportPayloadSchema>;

export const DecideReportPayloadSchema = z.strictObject({
  kind: z.literal("decide"),
  question: z.string().min(1).max(1000),
  options: z.array(z.string().min(1).max(500)).min(2).max(4),
  recommendation: z.string().min(1).max(500),
  reason: z.string().min(1).max(2000),
});
export type DecideReportPayload = z.infer<typeof DecideReportPayloadSchema>;

export const StuckReportPayloadSchema = z.strictObject({
  kind: z.literal("stuck"),
  where: z.string().min(1).max(500),
  tried: z.string().min(1).max(2000),
  needs: z.string().min(1).max(1000),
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

export const ReportContractEntrySchema = z.strictObject({
  id: ReportKindSchema,
  requiredFields: z.array(z.string().min(1).max(64)).min(1),
});
export type ReportContractEntry = z.infer<typeof ReportContractEntrySchema>;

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

export const OrchestrationTablesSchema = z
  .strictObject({
    roles: RoleTableSchema,
    aiPrograms: AiProgramTableSchema,
    workflow: WorkflowTableSchema,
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
