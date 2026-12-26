import { z } from "zod";
import { AiProgramIdSchema, FixedModelIdSchema } from "../config/ai-programs.ts";
import { ReportKindSchema } from "../config/workflow.ts";
import { IssueNumberSchema } from "../shared/collaboration-identifiers.ts";
import { IsoTimestampSchema, ProjectIdSchema, TerminalIdSchema } from "../shared/identifiers.ts";
import { RoleIdSchema } from "../shared/vocabulary.ts";
import { WorkGroupDocGroupIdSchema } from "./work-group-schemas.ts";

export const JOURNAL_NOTE_MAX_LENGTH = 500;

export const JOURNAL_NO_COMMIT = "none";

export const JOURNAL_VERDICT_KINDS = ["review_passed", "review_rejected", "judge_passed", "judge_rejected"] as const;
const JournalVerdictKindSchema = z.enum(JOURNAL_VERDICT_KINDS);
export type JournalVerdictKind = z.infer<typeof JournalVerdictKindSchema>;

export const JOURNAL_ENTRY_KINDS = [
  "group_started",
  "role_started",
  "role_ended",
  "lead_relaunched",
  "reported",
  "report_label_only",
  "handed_over",
  ...JOURNAL_VERDICT_KINDS,
  "merge_requested",
  "merge_ejected",
  "merge_timed_out",
  "merged",
  "pr_closed",
  "issue_switched",
  "rework_reason",
  "mistake",
  "group_disbanded",
] as const;
const JournalEntryKindSchema = z.enum(JOURNAL_ENTRY_KINDS);
export type JournalEntryKind = z.infer<typeof JournalEntryKindSchema>;

export const JOURNAL_NOTE_KINDS = ["rework_reason", "mistake", ...JOURNAL_VERDICT_KINDS] as const;
const JournalNoteKindSchema = z.enum(JOURNAL_NOTE_KINDS);

export const JOURNAL_STEPS = ["write_tests", "implement", "review", "judge"] as const;
const JournalStepSchema = z.enum(JOURNAL_STEPS);

/** @public `overview.part.ts` (#1347) imports it. */
export const JournalPrecisionSchema = z.enum(["exact", "no_later_than", "unknown"]);

const JournalSourceSchema = z.enum(["live", "backfill", "ai"]);

export function isJournalVerdictKind(kind: string): kind is JournalVerdictKind {
  return JournalVerdictKindSchema.safeParse(kind).success;
}

export function journalVerdictStep(kind: JournalVerdictKind): "review" | "judge" {
  return kind === "review_passed" || kind === "review_rejected" ? "review" : "judge";
}


export interface JournalTerminalRef {
  readonly terminalId: string;
  readonly createdMs: number | null;
}

interface JournalReportRef {
  readonly groupId: string;
  readonly terminalId: string;
  readonly seq: number;
}

function terminalKey(ref: JournalTerminalRef): string {
  return ref.createdMs === null ? ref.terminalId : `${ref.terminalId}@${String(ref.createdMs)}`;
}

export const groupStartedJournalId = (groupId: string): string => groupId;
export const groupDisbandedJournalId = (groupId: string): string => groupId;
export const roleStartedJournalId = (terminal: JournalTerminalRef): string => terminalKey(terminal);
export const roleEndedJournalId = (terminal: JournalTerminalRef): string => terminalKey(terminal);
export const leadRelaunchedJournalId = (previous: JournalTerminalRef, next: JournalTerminalRef): string => `${terminalKey(previous)}->${terminalKey(next)}`;
export const reportedJournalId = (report: JournalReportRef): string => `${report.groupId}/${report.terminalId}#${String(report.seq)}`;
export const reportLabelOnlyJournalId = (report: JournalReportRef): string => reportedJournalId(report);
export const handedOverJournalId = (report: JournalReportRef): string => `${reportedJournalId(report)}/handed_over`;

export function verdictJournalId(verdict: {
  readonly kind: JournalVerdictKind;
  readonly groupId: string;
  readonly terminal: JournalTerminalRef | null;
  readonly commit: string;
  readonly fallbackId: string;
}): string {
  const step = journalVerdictStep(verdict.kind);
  const outcome = verdict.kind.slice(step.length + 1);
  if (verdict.terminal === null || verdict.commit === JOURNAL_NO_COMMIT) {
    return `${step}/${verdict.fallbackId}/${outcome}`;
  }
  return `${step}/${verdict.groupId}/${terminalKey(verdict.terminal)}/${verdict.commit}/${outcome}`;
}

export const mergeRequestedJournalId = (mergeTaskId: string): string => mergeTaskId;
export const mergeEjectedJournalId = (mergeTaskId: string): string => `${mergeTaskId}/ejected`;
export const mergeTimedOutJournalId = (mergeTaskId: string): string => `${mergeTaskId}/timed_out`;
export const mergedJournalId = (repo: string, prNumber: number): string => `${repo.toLowerCase()}#${String(prNumber)}`;
export const prClosedJournalId = (repo: string, prNumber: number): string => mergedJournalId(repo, prNumber);

export const issueSwitchedJournalId = (causeId: string): string => causeId;
export const reworkReasonJournalId = (requestId: string): string => requestId;
export const mistakeJournalId = (requestId: string): string => requestId;

const GROUP = "wg-[0-9]+-[a-z0-9]{6}";
const TERMINAL = "m[1-9][0-9]{0,5}:[A-Za-z0-9][A-Za-z0-9._:-]{0,127}";
const TERMINAL_KEY = `${TERMINAL}(?:@[0-9]+)?`;
const REPORT = `${GROUP}/${TERMINAL}#[1-9][0-9]*`;
const REQUEST = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const MERGE_TASK = `merge:${GROUP}#[1-9][0-9]*:[0-9a-f]+`;
const REPO = "[a-z0-9][a-z0-9_-]*/[a-z0-9._-]+";
const PULL_REQUEST = `${REPO}#[1-9][0-9]*`;

function verdictPattern(kind: JournalVerdictKind): string {
  const step = journalVerdictStep(kind);
  return `${step}/(?:${GROUP}/${TERMINAL_KEY}/[0-9a-f]{40}|${REPORT}|${REQUEST})/${kind.slice(step.length + 1)}`;
}

const JOURNAL_ID_PATTERNS: Readonly<Record<JournalEntryKind, string>> = {
  group_started: GROUP,
  role_started: TERMINAL_KEY,
  role_ended: TERMINAL_KEY,
  lead_relaunched: `${TERMINAL_KEY}->${TERMINAL_KEY}`,
  reported: REPORT,
  report_label_only: REPORT,
  handed_over: `${REPORT}/handed_over`,
  review_passed: verdictPattern("review_passed"),
  review_rejected: verdictPattern("review_rejected"),
  judge_passed: verdictPattern("judge_passed"),
  judge_rejected: verdictPattern("judge_rejected"),
  merge_requested: MERGE_TASK,
  merge_ejected: `${MERGE_TASK}/ejected`,
  merge_timed_out: `${MERGE_TASK}/timed_out`,
  merged: PULL_REQUEST,
  pr_closed: PULL_REQUEST,
  issue_switched: `(?:${REPORT}|${REQUEST})`,
  rework_reason: REQUEST,
  mistake: REQUEST,
  group_disbanded: GROUP,
};

export function isValidJournalId(kind: JournalEntryKind, id: string): boolean {
  return new RegExp(`^(?:${JOURNAL_ID_PATTERNS[kind]})$`, "u").test(id);
}

export function parseRoleStartedJournalId(id: string): JournalTerminalRef | null {
  if (!isValidJournalId("role_started", id)) return null;
  const [terminalId = "", createdMs] = id.split("@");
  return { terminalId, createdMs: createdMs === undefined ? null : Number(createdMs) };
}


const JournalCommitSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{40}|none)$/u, "commit must be 40 lowercase hex characters (git rev-parse HEAD), or none");

const JournalRepoSchema = z.string().max(200).regex(new RegExp(`^${REPO}$`, "u"), "repo must be a lowercase owner/repository");

const JournalNoteTextSchema = z
  .string()
  .max(JOURNAL_NOTE_MAX_LENGTH)
  .refine((value) => value.trim().length > 0, "note must not be blank");

export const JournalEntrySchema = z.strictObject({
  kind: JournalEntryKindSchema,
  id: z.string().min(1).max(400),
  occurredAt: IsoTimestampSchema.nullable(),
  precision: JournalPrecisionSchema,
  recordedAt: IsoTimestampSchema,
  source: JournalSourceSchema,
  projectId: ProjectIdSchema,
  repo: JournalRepoSchema.nullable(),
  groupId: WorkGroupDocGroupIdSchema,
  issue: IssueNumberSchema.nullable(),
  role: RoleIdSchema.nullable(),
  isLead: z.boolean().nullable(),
  step: JournalStepSchema.nullable(),
  terminalId: TerminalIdSchema.nullable(),
  agent: AiProgramIdSchema.nullable(),
  model: FixedModelIdSchema.nullable(),
  reportKind: ReportKindSchema.nullable(),
  prNumber: z.number().int().positive().nullable(),
  commit: JournalCommitSchema.nullable(),
  note: JournalNoteTextSchema.nullable(),
});


export const JOURNAL_STAGES = [
  "breakdown",
  "write_tests",
  "coding",
  "awaiting_review",
  "reviewing",
  "judging",
  "awaiting_judge",
  "awaiting_merge",
  "merging",
  "ejected",
  "pr_closed",
] as const;
/** @public `overview.part.ts` (#1347) imports it. */
export const JournalStageSchema = z.enum(JOURNAL_STAGES);

const JournalProgressStepSchema = z.strictObject({
  stage: JournalStageSchema,
  since: IsoTimestampSchema.nullable(),
  precision: JournalPrecisionSchema,
  terminalId: TerminalIdSchema.nullable(),
  endedAt: IsoTimestampSchema.nullable(),
});

export const JournalProgressSchema = z.strictObject({
  done: z.boolean(),
  startedAt: IsoTimestampSchema.nullable(),
  mergedAt: IsoTimestampSchema.nullable(),
  rejections: z.strictObject({ review: z.number().int().nonnegative(), judge: z.number().int().nonnegative() }),
  atLeast: z.boolean(),
  fixesAfterMerge: z.array(z.strictObject({ prNumber: z.number().int().positive(), mergedAt: IsoTimestampSchema })),
  steps: z.array(JournalProgressStepSchema),
});


export const NoteJournalInputSchema = z
  .strictObject({
    kind: JournalNoteKindSchema,
    issue: IssueNumberSchema,
    note: JournalNoteTextSchema,
    requestId: z.uuid().meta({
      description: "Generated by the command; reuse it to resend the same note",
      "x-orca-cli-generate": "uuid",
    }),
    reviewTerminalId: TerminalIdSchema.optional().describe("Verdicts only: the terminal that reviewed, like m2:t_9"),
    commit: JournalCommitSchema.optional().describe("Verdicts only: the full 40-character commit, or none"),
    groupId: WorkGroupDocGroupIdSchema.optional().describe("Required with the owner credential"),
  })
  .superRefine((input, ctx) => {
    if (isJournalVerdictKind(input.kind)) {
      if (input.commit === undefined) {
        ctx.addIssue({ code: "custom", path: ["commit"], message: "a verdict needs the commit (git rev-parse HEAD), or none" });
      }
      return;
    }
    for (const field of ["reviewTerminalId", "commit"] as const) {
      if (input[field] !== undefined) {
        ctx.addIssue({ code: "custom", path: [field], message: `${field} is for review and judge verdicts only` });
      }
    }
  });

export const NoteJournalOutputSchema = z.strictObject({
  entry: JournalEntrySchema,
  duplicate: z.boolean(),
});

const KindsFilterSchema = z.array(JournalEntryKindSchema).min(1);

const ProjectIdFilterSchema = z
  .string()
  .refine((value) => ProjectIdSchema.safeParse(value).success, "projectId must look like repo:<hex> or local:m<N>:<hex>");

export const ListJournalByIssueInputSchema = z.strictObject({
  projectId: ProjectIdFilterSchema,
  issue: IssueNumberSchema,
  kinds: KindsFilterSchema.optional(),
  groupId: WorkGroupDocGroupIdSchema.optional(),
});

export const ListJournalByTimeInputSchema = z.strictObject({
  from: IsoTimestampSchema,
  to: IsoTimestampSchema,
  kinds: KindsFilterSchema.optional(),
  projectId: ProjectIdFilterSchema.optional(),
  groupId: WorkGroupDocGroupIdSchema.optional(),
});

export const ListOpenJournalInputSchema = z.strictObject({
  projectId: ProjectIdFilterSchema.optional(),
  groupId: WorkGroupDocGroupIdSchema.optional(),
});

const UnrecordedCountSchema = z.number().int().nonnegative();

export const ListJournalByTimeOutputSchema = z.strictObject({
  entries: z.array(JournalEntrySchema),
  unrecordedCount: UnrecordedCountSchema,
});

export const ListJournalByIssueOutputSchema = ListJournalByTimeOutputSchema.extend({
  progress: JournalProgressSchema,
});

export const OpenJournalIssueSchema = z.strictObject({
  projectId: ProjectIdSchema,
  repo: JournalRepoSchema.nullable(),
  issue: IssueNumberSchema,
  groupId: WorkGroupDocGroupIdSchema,
  progress: JournalProgressSchema,
});

export const ListOpenJournalOutputSchema = z.strictObject({
  issues: z.array(OpenJournalIssueSchema),
  unrecordedCount: UnrecordedCountSchema,
});
