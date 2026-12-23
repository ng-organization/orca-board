import { IssueNumberSchema } from "@orca-board/contract";
import { z } from "zod";

const NONE = "none";
const NOT_WRITTEN = "not_written_by_previous";

/** Checks only: the value itself is passed on untouched, so what the coordinator wrote survives byte for byte. */
const NonBlankTextSchema = z.string().refine((value) => value.trim().length > 0);
const CheckSchema = z.enum(["checked", "unchecked"]);

// Key order is the order in which problems of one entry are reported.
const GroupEntrySchema = z.object({ groupId: NonBlankTextSchema, issueNumber: IssueNumberSchema, check: CheckSchema });
const QuestionEntrySchema = z.object({ questionId: NonBlankTextSchema, text: NonBlankTextSchema, check: CheckSchema });
const TextEntrySchema = z.object({ text: NonBlankTextSchema, check: CheckSchema });
const WorkaroundEntrySchema = z.object({ text: NonBlankTextSchema, removeWhen: NonBlankTextSchema, check: CheckSchema });
const NotWrittenEntrySchema = z.object({ code: z.literal(NOT_WRITTEN), check: z.literal("unchecked") });

/** A submission or entry that is not an object reads as an empty one, so everything it lacks is reported. */
const RawRecordSchema = z.looseObject({}).catch({});
const RawEntriesSchema = z.array(RawRecordSchema).min(1);

type RawRecord = z.infer<typeof RawRecordSchema>;
type NotWrittenEntry = z.infer<typeof NotWrittenEntrySchema>;
type SectionValue<Entry> = typeof NONE | Entry[];

interface HandoffSections {
  groups: SectionValue<z.infer<typeof GroupEntrySchema>>;
  questions: SectionValue<z.infer<typeof QuestionEntrySchema>>;
  commitments: SectionValue<z.infer<typeof TextEntrySchema> | NotWrittenEntry>;
  workarounds: SectionValue<z.infer<typeof WorkaroundEntrySchema> | NotWrittenEntry>;
  retractions: SectionValue<z.infer<typeof TextEntrySchema> | NotWrittenEntry>;
}
type Section = keyof HandoffSections;
type FactSection = "groups" | "questions";

type HandoffSource = { kind: "previous_coordinator" } | { kind: "facts"; previousSessionId: string | null };
interface HandoffNote {
  source: HandoffSource;
  sections: HandoffSections;
}
interface HandoffFacts {
  readonly groups: readonly { readonly groupId: string; readonly leadTerminalId: string; readonly issueNumber: number }[];
  readonly questions: readonly { readonly questionId: string; readonly askedBy: string; readonly text: string }[];
}

type HandoffNoteProblem =
  | { code: "section_empty"; section: Section }
  | { code: "entry_invalid"; section: Section; index: number; field: string }
  | { code: "not_listed"; section: FactSection; id: string };
interface HandoffNoteExtra {
  section: FactSection;
  id: string;
}
type HandoffNoteCheck =
  | { ok: true; note: HandoffNote; extras: HandoffNoteExtra[] }
  | { ok: false; problems: HandoffNoteProblem[] };

type PickEntrySchema<Entry> = (entry: RawRecord) => z.ZodType<Entry>;

/** Extra fields are reported only once everything else is right: dropping them would lose what the coordinator wrote. */
function readEntry<Entry extends object>(
  rawEntry: RawRecord,
  schema: z.ZodType<Entry>,
): { entry: Entry } | { invalidFields: string[] } {
  const parsed = schema.safeParse(rawEntry);
  if (!parsed.success) {
    return { invalidFields: [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))] };
  }
  const extraFields = Object.keys(rawEntry).filter((field) => !Object.hasOwn(parsed.data, field));
  return extraFields.length > 0 ? { invalidFields: extraFields } : { entry: parsed.data };
}

function readSection<Entry extends object>(
  section: Section,
  raw: unknown,
  pickSchema: PickEntrySchema<Entry>,
  problems: HandoffNoteProblem[],
): SectionValue<Entry> {
  if (raw === NONE) return NONE;
  const rawEntries = RawEntriesSchema.safeParse(raw);
  if (!rawEntries.success) {
    problems.push({ code: "section_empty", section });
    return [];
  }
  const entries: Entry[] = [];
  for (const [index, rawEntry] of rawEntries.data.entries()) {
    const result = readEntry(rawEntry, pickSchema(rawEntry));
    if ("entry" in result) {
      entries.push(result.entry);
      continue;
    }
    for (const field of result.invalidFields) problems.push({ code: "entry_invalid", section, index, field });
  }
  return entries;
}

/** The "not written" marker is the backend's own; the previous coordinator cannot use it to skip a section. */
function orNotWritten<Entry>(source: HandoffSource, schema: z.ZodType<Entry>): PickEntrySchema<Entry | NotWrittenEntry> {
  return (entry) => (source.kind === "facts" && entry["code"] === NOT_WRITTEN ? NotWrittenEntrySchema : schema);
}

/** Ids come from the raw entries: an entry with another field missing still counts as listed. */
function compareIds(raw: unknown, idField: string, factIds: readonly string[]): { missing: string[]; extra: string[] } {
  const rawEntries = RawEntriesSchema.safeParse(raw);
  const listed = new Set<string>();
  for (const entry of rawEntries.success ? rawEntries.data : []) {
    const id = NonBlankTextSchema.safeParse(entry[idField]);
    if (id.success) listed.add(id.data);
  }
  const known = new Set(factIds);
  return {
    missing: factIds.filter((id) => !listed.has(id)),
    extra: [...listed].filter((id) => !known.has(id)),
  };
}

export function checkHandoffNote(input: {
  readonly source: HandoffSource;
  readonly sections: unknown;
  readonly facts: HandoffFacts;
}): HandoffNoteCheck {
  const { source, facts } = input;
  const raw = RawRecordSchema.parse(input.sections);
  const problems: HandoffNoteProblem[] = [];
  const sections: HandoffSections = {
    groups: readSection("groups", raw["groups"], () => GroupEntrySchema, problems),
    questions: readSection("questions", raw["questions"], () => QuestionEntrySchema, problems),
    commitments: readSection("commitments", raw["commitments"], orNotWritten(source, TextEntrySchema), problems),
    workarounds: readSection("workarounds", raw["workarounds"], orNotWritten(source, WorkaroundEntrySchema), problems),
    retractions: readSection("retractions", raw["retractions"], orNotWritten(source, TextEntrySchema), problems),
  };

  const groups = compareIds(raw["groups"], "groupId", facts.groups.map((group) => group.groupId));
  const questions = compareIds(raw["questions"], "questionId", facts.questions.map((question) => question.questionId));
  for (const id of groups.missing) problems.push({ code: "not_listed", section: "groups", id });
  for (const id of questions.missing) problems.push({ code: "not_listed", section: "questions", id });
  if (problems.length > 0) return { ok: false, problems };

  return {
    ok: true,
    note: { source, sections },
    extras: [
      ...groups.extra.map((id): HandoffNoteExtra => ({ section: "groups", id })),
      ...questions.extra.map((id): HandoffNoteExtra => ({ section: "questions", id })),
    ],
  };
}

function listOrNone<Entry>(entries: Entry[]): SectionValue<Entry> {
  return entries.length > 0 ? entries : NONE;
}

/**
 * For a previous coordinator that cannot write its own note. Lead terminals and askers are left out on purpose:
 * the new coordinator has to look them up to pass the takeover check.
 */
export function buildHandoffNoteFromFacts(input: {
  readonly facts: HandoffFacts;
  readonly previousSessionId: string | null;
}): HandoffNote {
  const { facts, previousSessionId } = input;
  const notWritten = (): NotWrittenEntry[] => [{ code: NOT_WRITTEN, check: "unchecked" }];
  return {
    source: { kind: "facts", previousSessionId },
    sections: {
      groups: listOrNone(facts.groups.map(({ groupId, issueNumber }) => ({ groupId, issueNumber, check: "checked" }))),
      questions: listOrNone(facts.questions.map(({ questionId, text }) => ({ questionId, text, check: "checked" }))),
      commitments: notWritten(),
      workarounds: notWritten(),
      retractions: notWritten(),
    },
  };
}
