/** 64 bits: unguessable for a one-time code, yet short enough for an AI to copy back without slips. */
const PROBE_CODE_BYTES = 8;

const GROUP_FIELDS = ["leadTerminalId", "issueNumber"] as const;
const QUESTION_FIELDS = ["askedBy"] as const;

interface TakeoverFacts {
  readonly groups: readonly { readonly groupId: string; readonly leadTerminalId: string; readonly issueNumber: number }[];
  readonly questions: readonly { readonly questionId: string; readonly askedBy: string }[];
}
interface TakeoverAnswers {
  readonly groups: readonly { readonly groupId: string; readonly leadTerminalId?: string; readonly issueNumber?: number }[];
  readonly questions: readonly { readonly questionId: string; readonly askedBy?: string }[];
}

type FieldProblemCode = "answer_missing" | "answer_wrong";
type TakeoverProblem =
  | { code: "unanswered"; section: "groups" | "questions"; id: string }
  | { code: FieldProblemCode; section: "groups"; id: string; field: (typeof GROUP_FIELDS)[number] }
  | { code: FieldProblemCode; section: "questions"; id: string; field: (typeof QUESTION_FIELDS)[number] };
type TakeoverCheck = { ok: true } | { ok: false; problems: TakeoverProblem[] };

/** Every answer given for an id has to be right, so repeating it with different guesses never passes. */
function compareField(
  expected: string | number,
  answered: readonly (string | number | undefined)[],
): FieldProblemCode | null {
  if (answered.some((value) => value !== undefined && value !== expected)) return "answer_wrong";
  return answered.includes(undefined) ? "answer_missing" : null;
}

function checkGroup(id: string, answers: TakeoverAnswers, facts: TakeoverFacts): TakeoverProblem[] {
  const fact = facts.groups.find((group) => group.groupId === id);
  if (fact === undefined) return [];
  const given = answers.groups.filter((group) => group.groupId === id);
  if (given.length === 0) return [{ code: "unanswered", section: "groups", id }];
  return GROUP_FIELDS.flatMap((field): TakeoverProblem[] => {
    const code = compareField(fact[field], given.map((answer) => answer[field]));
    return code === null ? [] : [{ code, section: "groups", id, field }];
  });
}

function checkQuestion(id: string, answers: TakeoverAnswers, facts: TakeoverFacts): TakeoverProblem[] {
  const fact = facts.questions.find((question) => question.questionId === id);
  if (fact === undefined) return [];
  const given = answers.questions.filter((question) => question.questionId === id);
  if (given.length === 0) return [{ code: "unanswered", section: "questions", id }];
  return QUESTION_FIELDS.flatMap((field): TakeoverProblem[] => {
    const code = compareField(fact[field], given.map((answer) => answer[field]));
    return code === null ? [] : [{ code, section: "questions", id, field }];
  });
}

/** `facts` must be looked up when the answers arrive: whatever ended since the ids were handed out is not required. */
export function checkTakeoverAnswers(input: {
  readonly asked: { readonly groupIds: readonly string[]; readonly questionIds: readonly string[] };
  readonly answers: TakeoverAnswers;
  readonly facts: TakeoverFacts;
}): TakeoverCheck {
  const { asked, answers, facts } = input;
  const problems = [
    ...asked.groupIds.flatMap((id) => checkGroup(id, answers, facts)),
    ...asked.questionIds.flatMap((id) => checkQuestion(id, answers, facts)),
  ];
  return problems.length === 0 ? { ok: true } : { ok: false, problems };
}

export function createProbeCode(randomBytes: (size: number) => Uint8Array): string {
  return Buffer.from(randomBytes(PROBE_CODE_BYTES)).toString("hex");
}

export function matchesProbeCode(current: string, received: string): boolean {
  return received === current;
}
