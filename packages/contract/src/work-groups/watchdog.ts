import { z } from "zod";
import { defineProcedure } from "../api-definition/procedure.ts";
import { IsoTimestampSchema, TerminalIdSchema } from "../shared/identifiers.ts";

const OWNER_ONLY_ACCESS = {
  auth: "bearer",
  allowedIdentities: ["owner"],
} as const;
const OWNER_CLI = { exposeToAiCli: false, exposeToOwnerCli: true } as const;

export const DEFAULT_WATCHDOG_STATS_WINDOW_DAYS = 7;
/** `byReason` key for feedback submitted without a reason kind. */
export const WATCHDOG_UNSPECIFIED_REASON = "unspecified";

export const WatchdogVerdictSchema = z.enum(["true_stuck", "false_positive"]);
export type WatchdogVerdict = z.infer<typeof WatchdogVerdictSchema>;

export const WatchdogReasonKindSchema = z
  .string()
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/u, "reasonKind must be lower snake_case");

export const WatchdogNoteSchema = z.string().trim().min(1).max(2000);

export const GetWatchdogStatusOutputSchema = z.strictObject({
  running: z.boolean(),
  lastScanAt: IsoTimestampSchema.nullable(),
  monitoredTerminalCount: z.number().int().nonnegative(),
  stallMinutes: z.number().int().positive(),
});
export type GetWatchdogStatusOutput = z.infer<typeof GetWatchdogStatusOutputSchema>;

export const SubmitWatchdogFeedbackInputSchema = z.strictObject({
  terminalId: TerminalIdSchema,
  verdict: WatchdogVerdictSchema,
  reasonKind: WatchdogReasonKindSchema.optional(),
  note: WatchdogNoteSchema.optional(),
});
export type SubmitWatchdogFeedbackInput = z.infer<typeof SubmitWatchdogFeedbackInputSchema>;

export const SubmitWatchdogFeedbackOutputSchema = z.strictObject({
  id: z.string().min(1),
  recordedAt: IsoTimestampSchema,
});
export type SubmitWatchdogFeedbackOutput = z.infer<typeof SubmitWatchdogFeedbackOutputSchema>;

export const GetWatchdogStatsInputSchema = z.strictObject({
  windowDays: z.number().int().min(1).max(365).optional(),
});
export type GetWatchdogStatsInput = z.infer<typeof GetWatchdogStatsInputSchema>;

export const WatchdogFeedbackCountsSchema = z.strictObject({
  totalCount: z.number().int().nonnegative(),
  trueStuckCount: z.number().int().nonnegative(),
  falsePositiveCount: z.number().int().nonnegative(),
});
export type WatchdogFeedbackCounts = z.infer<typeof WatchdogFeedbackCountsSchema>;

export const GetWatchdogStatsOutputSchema = WatchdogFeedbackCountsSchema.extend({
  windowDays: z.number().int().positive(),
  falsePositiveRate: z.number().min(0).max(1),
  byReason: z.record(z.string(), WatchdogFeedbackCountsSchema),
});
export type GetWatchdogStatsOutput = z.infer<typeof GetWatchdogStatsOutputSchema>;

export const getWatchdogStatusProcedure = defineProcedure({
  method: "GET",
  path: "/watchdog/status",
  summary: "Report whether the patrol is running, its last scan time, and coverage",
  description:
    "Owner-only endpoint reading the live patrol state: running is false once its timer has stopped, lastScanAt is null until a scan completes, monitoredTerminalCount is the number of terminals the most recent scan examined, and stallMinutes is the configured threshold.",
  tags: ["watchdog"],
  access: OWNER_ONLY_ACCESS,
  cli: OWNER_CLI,
}).output(GetWatchdogStatusOutputSchema);

export const submitWatchdogFeedbackProcedure = defineProcedure({
  method: "POST",
  path: "/watchdog/feedback",
  summary: "Record whether a stuck-terminal wake-up was real or a false positive",
  description:
    "Owner-only endpoint appending one true_stuck or false_positive record to the persistent feedback ledger. The terminal only needs a well-formed ID; it may already be gone, as with unexpected exits.",
  tags: ["watchdog"],
  access: OWNER_ONLY_ACCESS,
  cli: OWNER_CLI,
})
  .input(SubmitWatchdogFeedbackInputSchema)
  .output(SubmitWatchdogFeedbackOutputSchema);

export const getWatchdogStatsProcedure = defineProcedure({
  method: "GET",
  path: "/watchdog/stats",
  summary: "Summarize stuck-terminal feedback and the false positive rate",
  description:
    "Owner-only endpoint counting feedback recorded within the last windowDays days (default 7), overall and by reason kind. falsePositiveRate is 0 when there are no records; feedback without a reason kind is grouped under unspecified.",
  tags: ["watchdog"],
  access: OWNER_ONLY_ACCESS,
  cli: OWNER_CLI,
})
  .input(GetWatchdogStatsInputSchema)
  .output(GetWatchdogStatsOutputSchema);
