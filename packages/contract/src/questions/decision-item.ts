import { z } from "zod";
import { IssueNumberSchema } from "../shared/collaboration-identifiers.ts";
import { IsoTimestampSchema, ProjectIdSchema } from "../shared/identifiers.ts";
import { SlotHolderRefSchema } from "../work-groups/slot-schemas.ts";

/** Longest inbox entry id; `WorkGroupInboxEntrySchema` uses the same length. */
const INBOX_ENTRY_ID_MAX_LENGTH = 180;
const ANSWER_TEXT_MAX_LENGTH = 4000;

function nonBlankText(maxLength: number, label: string) {
  return z.string().min(1).max(maxLength).refine((value) => value.trim().length > 0, `${label} must not be blank`);
}

export const InboxEntryIdSchema = z.string().min(1).max(INBOX_ENTRY_ID_MAX_LENGTH);
export const InboxAnswerTextSchema = nonBlankText(ANSWER_TEXT_MAX_LENGTH, "answer text");

/** All three are required: an option whose effects were not stated is `null` as a whole, never `false`. */
export const OptionEffectSchema = z.strictObject({
  costsMoney: z.boolean(),
  sendsOut: z.boolean(),
  irreversible: z.boolean(),
});
export type OptionEffect = z.infer<typeof OptionEffectSchema>;

const DecisionDetailsShape = {
  ifUndecided: nonBlankText(1000, "ifUndecided").optional(),
  /** `decide`: a person has to choose. `act`: a person has to do something by hand. Missing means `decide`. */
  needs: z.enum(["decide", "act"]).optional(),
  steps: z.array(nonBlankText(1000, "step")).min(1).max(20).optional(),
  device: z.enum(["phone", "computer", "any"]).optional(),
  /** One item per option. `null`, or no list at all, means the reporter did not say: ask again before acting on it. */
  optionEffects: z.array(OptionEffectSchema.nullable()).min(2).max(4).optional(),
};

/** What a `decide` report may carry on top of the question itself. */
export const DecisionFieldsShape = {
  ...DecisionDetailsShape,
  /** Entry id of the previous version when the same matter is asked again. */
  replaces: InboxEntryIdSchema.optional(),
};

interface DecisionFields {
  readonly options: readonly string[];
  readonly needs?: "decide" | "act" | undefined;
  readonly steps?: readonly string[] | undefined;
  readonly device?: string | undefined;
  readonly optionEffects?: readonly unknown[] | undefined;
}

/** The rules that span several fields. */
export function checkDecisionFields(fields: DecisionFields, ctx: z.RefinementCtx): void {
  const reject = (path: string, message: string): void => { ctx.addIssue({ code: "custom", path: [path], message }); };
  if (fields.needs === "act") {
    if (fields.steps === undefined) reject("steps", "steps are required when needs is act");
  } else {
    if (fields.steps !== undefined) reject("steps", "steps are only allowed when needs is act");
    if (fields.device !== undefined) reject("device", "device is only allowed when needs is act");
  }
  if (fields.optionEffects !== undefined && fields.optionEffects.length !== fields.options.length) {
    reject("optionEffects", "optionEffects must have one item per option");
  }
}

/** A `decide` report as kept in an inbox entry. Entries recovered from a label, and those older than this field, have none. */
export const InboxAskSchema = z.strictObject({
  question: z.string().min(1).max(1000),
  options: z.array(z.string().min(1).max(500)).min(2).max(4),
  recommendation: z.string().min(1).max(500),
  reason: z.string().min(1).max(2000),
  ...DecisionDetailsShape,
  /** Goes up by one each time the matter is asked again with `replaces`. */
  version: z.number().int().min(1),
  /** When the first version was reported. */
  since: IsoTimestampSchema,
  /** Whether the reporter was the lead of the group at that moment. */
  fromLead: z.boolean(),
  /** The issue the reporter was on, or `null` when it cannot be told. */
  issueNumber: IssueNumberSchema.nullable(),
  projectId: ProjectIdSchema.nullable(),
});
export type InboxAsk = z.infer<typeof InboxAskSchema>;

export const InboxAnswerSchema = z.strictObject({
  at: IsoTimestampSchema,
  by: z.strictObject({
    kind: z.enum(["owner", "coordinator", "dispatcher", "lead", "self"]),
    terminalId: SlotHolderRefSchema.nullable(),
  }),
  text: InboxAnswerTextSchema,
  /** `sent`: delivered by the backend. `received`: the AI already had it and only recorded it. */
  via: z.enum(["sent", "received"]),
  deliveredTo: SlotHolderRefSchema.nullable(),
});
export type InboxAnswer = z.infer<typeof InboxAnswerSchema>;
