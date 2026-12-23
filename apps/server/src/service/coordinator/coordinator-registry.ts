import { z } from "zod";

/*
 * The coordinator registry: one stored document per project, the only place that says who the coordinator is.
 * It is read back long after it was written, so every object is strict and every type is derived from the schema.
 */

const IdSchema = z.string().min(1);
/** Epoch milliseconds. */
const TimeSchema = z.int().nonnegative();
const DurationSchema = z.int().positive();
const TokensSchema = z.int().nonnegative();
/** Notes, confirmations and notices are opaque to the registry. */
const BodySchema = z.json();

const StageSchema = z.enum([
  "waiting_idle", "starting_next", "requesting_handoff", "verifying_takeover", "swapping", "rolling_back",
]);
/** What the current coordinator was doing when last looked at. Being dead is not one of these, see `current.gone`. */
const CurrentConditionSchema = z.enum([
  "idle", "answering", "waiting_for_answer", "quota_exhausted", "login_expired", "unreadable",
]);
const FailureCodeSchema = z.enum([
  "timed_out", "backend_restarted", "candidate_start_failed", "candidate_mismatch", "candidate_gone",
  "promotion_not_written", "current_alive",
]);

const CandidateSchema = z.strictObject({ terminalId: IdSchema, accountId: IdSchema }).readonly();
const TermHolderSchema = z.strictObject({ terminalId: IdSchema, accountId: IdSchema, term: z.int().positive() });
const LaunchSchema = z.strictObject({ accountId: IdSchema, model: IdSchema, effort: IdSchema.nullable() }).readonly();
const LimitsSchema = z.strictObject({
  idleWaitMs: DurationSchema,
  stepMs: DurationSchema,
  retryAfterMs: DurationSchema,
}).readonly();
const HandoffSchema = z.strictObject({ origin: z.enum(["current", "facts"]), body: BodySchema }).readonly();

const ReplacementSchema = z.strictObject({
  id: IdSchema,
  kind: z.enum(["replace", "start"]),
  reason: z.enum(["manual", "settings_changed", "nearly_full", "no_coordinator"]),
  stage: StageSchema,
  /** Null in the stages that are retried until done. */
  deadlineAt: TimeSchema.nullable(),
  /** End of all waiting for the turn to end, which can happen twice. Null for a start. */
  idleDeadlineAt: TimeSchema.nullable(),
  launch: LaunchSchema,
  limits: LimitsSchema,
  candidate: CandidateSchema.nullable(),
  /** Nobody is going to write the note: it is assembled from facts, and no end of turn is waited for. */
  onFacts: z.boolean(),
  /** The current coordinator was asked for a note, so it has to be told if the replacement is called off. */
  currentAsked: z.boolean(),
  handoff: HandoffSchema.nullable(),
  confirmation: z.strictObject({ body: BodySchema }).readonly().nullable(),
  probe: z.strictObject({ code: IdSchema, answered: z.boolean() }).readonly().nullable(),
  waitDisconnected: z.boolean(),
  labelsSwitched: z.boolean(),
}).readonly();

/** `sendingTo` is the terminal it was handed to while the outcome is unknown; at most one entry of both queues has it. */
const InstructionSchema = z.strictObject({
  id: IdSchema,
  code: z.enum(["you_are_coordinator", "not_replaced"]),
  term: z.int().positive(),
  sendingTo: IdSchema.nullable(),
}).readonly();
const MessageSchema = z.strictObject({ id: IdSchema, text: z.string(), sendingTo: IdSchema.nullable() }).readonly();

export const CoordinatorRegistrySchema = z.strictObject({
  projectId: IdSchema,
  /** Null only before the first coordinator ever; a dead one stays, with `gone` set, until the next takes over. */
  current: TermHolderSchema.extend({ gone: z.boolean() }).readonly().nullable(),
  pendingClose: z.array(TermHolderSchema.extend({ credentialRevoked: z.boolean() }).readonly()).readonly(),
  /** Newest last, the current one included. */
  recentTerminalIds: z.array(IdSchema).readonly(),
  /** The only slot: a replacement and a start exclude each other. */
  replacement: ReplacementSchema.nullable(),
  lastHandoff: HandoffSchema.nullable(),
  instructions: z.array(InstructionSchema).readonly(),
  messages: z.array(MessageSchema).readonly(),
  notices: z.array(z.strictObject({ id: IdSchema, body: BodySchema, batchId: IdSchema.nullable() }).readonly()).readonly(),
  processedIds: z.strictObject({ reports: z.array(IdSchema).readonly(), others: z.array(IdSchema).readonly() }).readonly(),
  lastFailure: z.strictObject({ stage: StageSchema, code: FailureCodeSchema, at: TimeSchema }).readonly().nullable(),
  lastDeferral: z.strictObject({ current: CurrentConditionSchema, at: TimeSchema }).readonly().nullable(),
  retryNotBefore: TimeSchema.nullable(),
  /** `tokens` is null when the usage could not be read, which is not the same as 0. */
  usage: z.strictObject({ tokens: TokensSchema.nullable(), at: TimeSchema }).readonly().nullable(),
  thresholdTooHigh: z.strictObject({ at: TimeSchema, tokensBefore: TokensSchema, swapAtTokens: TokensSchema }).readonly().nullable(),
}).refine(({ current, recentTerminalIds }) => current === null || recentTerminalIds.at(-1) === current.terminalId, {
  // `previousTerminalId` relies on it: without it a replacement would never finish swapping.
  path: ["recentTerminalIds"],
  error: "the current coordinator must be the newest of the recent terminals",
}).readonly();

export type CoordinatorRegistry = z.infer<typeof CoordinatorRegistrySchema>;
export type Replacement = z.infer<typeof ReplacementSchema>;
export type Stage = z.infer<typeof StageSchema>;
export type CurrentCondition = z.infer<typeof CurrentConditionSchema>;
export type FailureCode = z.infer<typeof FailureCodeSchema>;

type CoordinatorStanding = "current" | "candidate" | "pending_close" | "former" | "none";

/** The one answer to "is this terminal the coordinator". A former coordinator is recognized for the last 20 terms. */
export function coordinatorStanding(registry: CoordinatorRegistry, terminalId: string): CoordinatorStanding {
  if (registry.current?.terminalId === terminalId) return "current";
  if (registry.replacement?.candidate?.terminalId === terminalId) return "candidate";
  if (registry.pendingClose.some((previous) => previous.terminalId === terminalId)) return "pending_close";
  return registry.recentTerminalIds.includes(terminalId) ? "former" : "none";
}

/** While swapping: the coordinator before the current one, still known after its terminal has been closed. */
export function previousTerminalId(registry: CoordinatorRegistry): string | null {
  return registry.recentTerminalIds.at(-2) ?? null;
}
