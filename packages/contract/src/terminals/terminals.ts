import { z } from "zod";
import {
  IsoTimestampSchema,
  LOCAL_MACHINE_CODE,
  SharedTerminalSummaryFields,
  TerminalIdSchema,
  isProjectCompatibleWithMachine,
  isScopedToMachine,
} from "../shared/identifiers.ts";
import {
  ExecutableNameSchema,
  SanitizedTerminalTitleSchema,
} from "../shared/session-identifiers.ts";
import type { IdentityKind } from "../shared/vocabulary.ts";

export const TERMINAL_SCREEN_MAX_LINES = 2000;

export const TERMINAL_SCREEN_INCOMPLETE_REASONS = [
  "working",
  "blocked",
  "error",
  "truncated",
] as const;

export const TerminalScreenIncompleteReasonSchema = z.enum(
  TERMINAL_SCREEN_INCOMPLETE_REASONS,
);
export type TerminalScreenIncompleteReason = z.infer<
  typeof TerminalScreenIncompleteReasonSchema
>;

export const LIST_AGENTS_VISIBILITY_POLICY = {
  plainTerminalsOwnerOnly: true,
  nonOwnerPlainTerminalsBehavior: "omit_or_empty",
  plainTerminalCommandFormat: "executable_basename_only",
} as const;

export function shouldExposePlainTerminalsToIdentity(
  identityKind: IdentityKind,
): boolean {
  return identityKind === "owner";
}

function checkPlainTerminalConsistency(
  terminal: {
    readonly id: string;
    readonly projectId: string;
    readonly machineCode: string;
    readonly machineReachable?: boolean | undefined;
  },
  ctx: z.RefinementCtx,
): void {
  if (!isScopedToMachine(terminal.id, terminal.machineCode)) {
    ctx.addIssue({
      code: "custom",
      path: ["id"],
      message: "terminal id must match machineCode prefix",
    });
  }
  if (!isProjectCompatibleWithMachine(terminal.projectId, terminal.machineCode)) {
    ctx.addIssue({
      code: "custom",
      path: ["projectId"],
      message: "local projectId must match terminal machineCode",
    });
  }
  if (
    terminal.machineCode === LOCAL_MACHINE_CODE &&
    terminal.machineReachable === false
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["machineReachable"],
      message: "local machine m1 cannot be marked unreachable",
    });
  }
}

export const PlainTerminalSummarySchema = z
  .strictObject({
    id: TerminalIdSchema,
    ...SharedTerminalSummaryFields,
    title: SanitizedTerminalTitleSchema.nullable(),
    command: ExecutableNameSchema.nullable(),
    startedAt: IsoTimestampSchema,
    machineReachable: z.boolean().optional(),
  })
  .superRefine(checkPlainTerminalConsistency);
export type PlainTerminalSummary = z.infer<typeof PlainTerminalSummarySchema>;

export function comparePlainTerminalSummaries(
  a: PlainTerminalSummary,
  b: PlainTerminalSummary,
): number {
  if (a.name !== b.name) {
    return a.name < b.name ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function checkProjectGroupTerminals(
  groupId: string,
  requiredMachineCode: string | null,
  agentTerminalIds: ReadonlySet<string>,
  terminals: readonly PlainTerminalSummary[],
  ctx: z.RefinementCtx,
): void {
  const seenIds = new Set<string>();
  for (let i = 0; i < terminals.length; i += 1) {
    const terminal = terminals[i];
    if (terminal === undefined) continue;
    if (terminal.projectId !== groupId) {
      ctx.addIssue({
        code: "custom",
        path: ["terminals", i, "projectId"],
        message: "terminal projectId must match enclosing project id",
      });
    }
    if (
      requiredMachineCode !== null &&
      terminal.machineCode !== requiredMachineCode
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["terminals", i, "machineCode"],
        message: "terminal in local project must match project machineCode",
      });
    }
    if (seenIds.has(terminal.id)) {
      ctx.addIssue({
        code: "custom",
        path: ["terminals", i, "id"],
        message: "duplicate terminal id within project group",
      });
    }
    if (agentTerminalIds.has(terminal.id)) {
      ctx.addIssue({
        code: "custom",
        path: ["terminals", i, "id"],
        message: "plain terminal id must not duplicate an agent terminalId in the same project",
      });
    }
    seenIds.add(terminal.id);
  }
}

export const ReadTerminalScreenInputSchema = z.strictObject({
  terminalId: TerminalIdSchema,
  lines: z.number().int().min(0).max(TERMINAL_SCREEN_MAX_LINES).optional(),
});
export type ReadTerminalScreenInput = z.infer<
  typeof ReadTerminalScreenInputSchema
>;

export const ReadTerminalScreenOutputSchema = z
  .strictObject({
    terminalId: TerminalIdSchema,
    serverTime: IsoTimestampSchema,
    cols: z.number().int().min(1).max(1000),
    rows: z.number().int().min(1).max(1000),
    content: z.string(),
    incomplete: z.boolean(),
    incompleteReason: TerminalScreenIncompleteReasonSchema.nullable(),
  })
  .superRefine((output, ctx) => {
    if (output.incomplete && output.incompleteReason === null) {
      ctx.addIssue({
        code: "custom",
        path: ["incompleteReason"],
        message: "incompleteReason is required when incomplete is true",
      });
    }
    if (!output.incomplete && output.incompleteReason !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["incompleteReason"],
        message: "incompleteReason must be null when incomplete is false",
      });
    }
  });
export type ReadTerminalScreenOutput = z.infer<
  typeof ReadTerminalScreenOutputSchema
>;
