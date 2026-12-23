// 新对接接手前的两样核对：逐项确认、试探码。纯函数，事实和随机来源都由调用方传入。
import { expect, it } from "vitest";

/*
 * Contract of ./takeover-check.ts (three exports, all pure and synchronous).
 *
 * `asked` is what the backend handed out: bare ids. `facts` is looked up again when the answers arrive.
 * An asked id that is no longer in `facts` is not required; an id in `facts` that was never asked is ignored here.
 * Problems: groups before questions, in the order of `asked`, then the field order declared below.
 *   unanswered      the id is absent from `answers`
 *   answer_missing  the id came back, but this field did not
 *   answer_wrong    the field differs from the facts
 */
interface TakeoverFacts {
  groups: { groupId: string; leadTerminalId: string; issueNumber: number }[];
  questions: { questionId: string; askedBy: string }[];
}
interface TakeoverAnswers {
  groups: { groupId: string; leadTerminalId?: string; issueNumber?: number }[];
  questions: { questionId: string; askedBy?: string }[];
}
type TakeoverProblem =
  | { code: "unanswered"; section: "groups" | "questions"; id: string }
  | { code: "answer_missing" | "answer_wrong"; section: "groups"; id: string; field: "leadTerminalId" | "issueNumber" }
  | { code: "answer_missing" | "answer_wrong"; section: "questions"; id: string; field: "askedBy" };
type TakeoverCheck = { ok: true } | { ok: false; problems: TakeoverProblem[] };
interface TakeoverCheckModule {
  checkTakeoverAnswers: (input: {
    asked: { groupIds: string[]; questionIds: string[] };
    answers: TakeoverAnswers;
    facts: TakeoverFacts;
  }) => TakeoverCheck;
  /** All randomness comes from `randomBytes` (production passes the one from node:crypto). Letters and digits only: it travels as a command argument. */
  createProbeCode: (randomBytes: (size: number) => Uint8Array) => string;
  /** `current` is the code of this replacement; the caller keeps no older ones. */
  matchesProbeCode: (current: string, received: string) => boolean;
}

function isTakeoverCheckModule(loaded: unknown): loaded is TakeoverCheckModule {
  return typeof loaded === "object" && loaded !== null
    && ["checkTakeoverAnswers", "createProbeCode", "matchesProbeCode"].every((name) => typeof Reflect.get(loaded, name) === "function");
}

async function loadModule(): Promise<TakeoverCheckModule> {
  const loaded: unknown = await import("./takeover-check.ts");
  if (!isTakeoverCheckModule(loaded)) throw new Error("takeover-check.ts must export checkTakeoverAnswers, createProbeCode and matchesProbeCode");
  return loaded;
}

const GROUP_A = { groupId: "wg-1192-a1b2c3", leadTerminalId: "m1:t41", issueNumber: 1286 };
const GROUP_B = { groupId: "wg-1160-d4e5f6", leadTerminalId: "m2:t7", issueNumber: 1160 };
const QUESTION_A = { questionId: "q:merge1190ab", askedBy: "m1:t41" };
const QUESTION_B = { questionId: "q:quota1160cd", askedBy: "m2:t7" };
const FACTS: TakeoverFacts = { groups: [GROUP_A, GROUP_B], questions: [QUESTION_A, QUESTION_B] };
const ASKED = {
  groupIds: [GROUP_A.groupId, GROUP_B.groupId],
  questionIds: [QUESTION_A.questionId, QUESTION_B.questionId],
};

/** 可重复的伪随机来源：同一个种子每次吐同一串字节，连着取会一直变。 */
function seededBytes(seed: number): (size: number) => Uint8Array {
  let state = seed;
  return (size) => Uint8Array.from({ length: size }, () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor(state / 65_536) % 256;
  });
}

it("每个组的负责人和单号、每个问题的提问人都答对：通过，跟回答的先后无关", async () => {
  const { checkTakeoverAnswers } = await loadModule();
  const answers = { groups: [GROUP_B, GROUP_A], questions: [QUESTION_B, QUESTION_A] };
  expect(checkTakeoverAnswers({ asked: ASKED, answers, facts: FACTS })).toEqual({ ok: true });
});

it("只回编号不回内容：不过，逐个说出缺哪一项", async () => {
  const { checkTakeoverAnswers } = await loadModule();
  const answers = {
    groups: ASKED.groupIds.map((groupId) => ({ groupId })),
    questions: ASKED.questionIds.map((questionId) => ({ questionId })),
  };
  expect(checkTakeoverAnswers({ asked: ASKED, answers, facts: FACTS })).toEqual({
    ok: false,
    problems: [
      { code: "answer_missing", section: "groups", id: GROUP_A.groupId, field: "leadTerminalId" },
      { code: "answer_missing", section: "groups", id: GROUP_A.groupId, field: "issueNumber" },
      { code: "answer_missing", section: "groups", id: GROUP_B.groupId, field: "leadTerminalId" },
      { code: "answer_missing", section: "groups", id: GROUP_B.groupId, field: "issueNumber" },
      { code: "answer_missing", section: "questions", id: QUESTION_A.questionId, field: "askedBy" },
      { code: "answer_missing", section: "questions", id: QUESTION_B.questionId, field: "askedBy" },
    ],
  });
});

it("负责人写错（写成另一个组的负责人）：不过，说出是哪个组", async () => {
  const { checkTakeoverAnswers } = await loadModule();
  const answers = { ...FACTS, groups: [GROUP_A, { ...GROUP_B, leadTerminalId: GROUP_A.leadTerminalId }] };
  expect(checkTakeoverAnswers({ asked: ASKED, answers, facts: FACTS })).toEqual({
    ok: false,
    problems: [{ code: "answer_wrong", section: "groups", id: GROUP_B.groupId, field: "leadTerminalId" }],
  });
});

it("单号写错：不过，说出是哪个组", async () => {
  const { checkTakeoverAnswers } = await loadModule();
  const answers = { ...FACTS, groups: [{ ...GROUP_A, issueNumber: 1192 }, GROUP_B] };
  expect(checkTakeoverAnswers({ asked: ASKED, answers, facts: FACTS })).toEqual({
    ok: false,
    problems: [{ code: "answer_wrong", section: "groups", id: GROUP_A.groupId, field: "issueNumber" }],
  });
});

it("提问的人写错：不过，说出是哪个问题", async () => {
  const { checkTakeoverAnswers } = await loadModule();
  const answers = { ...FACTS, questions: [QUESTION_A, { ...QUESTION_B, askedBy: "m2:t70" }] };
  expect(checkTakeoverAnswers({ asked: ASKED, answers, facts: FACTS })).toEqual({
    ok: false,
    problems: [{ code: "answer_wrong", section: "questions", id: QUESTION_B.questionId, field: "askedBy" }],
  });
});

it("少确认一个组、少确认一个问题：不过，说出少的是哪个", async () => {
  const { checkTakeoverAnswers } = await loadModule();
  const answers = { groups: [GROUP_B], questions: [QUESTION_A] };
  expect(checkTakeoverAnswers({ asked: ASKED, answers, facts: FACTS })).toEqual({
    ok: false,
    problems: [
      { code: "unanswered", section: "groups", id: GROUP_A.groupId },
      { code: "unanswered", section: "questions", id: QUESTION_B.questionId },
    ],
  });
});

it("确认途中散掉的组、答完的问题不再要求，还在的照样要答对", async () => {
  const { checkTakeoverAnswers } = await loadModule();
  const facts = { groups: [GROUP_B], questions: [QUESTION_B] };
  const remaining = { groups: [GROUP_B], questions: [QUESTION_B] };
  expect(checkTakeoverAnswers({ asked: ASKED, answers: remaining, facts })).toEqual({ ok: true });
  expect(checkTakeoverAnswers({ asked: ASKED, answers: FACTS, facts })).toEqual({ ok: true });
  expect(checkTakeoverAnswers({ asked: ASKED, answers: { groups: [], questions: [QUESTION_B] }, facts }))
    .toEqual({ ok: false, problems: [{ code: "unanswered", section: "groups", id: GROUP_B.groupId }] });
});

it("试探码只由传入的随机来源决定，每次换新一个，只含字母和数字", async () => {
  const { createProbeCode } = await loadModule();
  const source = seededBytes(1286);
  const first = createProbeCode(source);
  const second = createProbeCode(source);
  expect(first).toMatch(/^[A-Za-z0-9]{8,}$/u);
  expect(second).not.toBe(first);
  expect(createProbeCode(seededBytes(1286))).toBe(first);
});

it("试探码一字不差才通过；错任何一位、少一位、多一位、空着都不过", async () => {
  const { createProbeCode, matchesProbeCode } = await loadModule();
  const code = createProbeCode(seededBytes(1286));
  const oneCharOff = Array.from(code, (char, index) => `${code.slice(0, index)}${char === "a" ? "b" : "a"}${code.slice(index + 1)}`);
  expect(matchesProbeCode(code, code)).toBe(true);
  const wrong = [...oneCharOff, code.slice(0, -1), `${code}a`, ""];
  expect(wrong.filter((received) => matchesProbeCode(code, received))).toEqual([]);
});

it("用了上一次换新的试探码：不过", async () => {
  const { createProbeCode, matchesProbeCode } = await loadModule();
  const source = seededBytes(1192);
  const previous = createProbeCode(source);
  const current = createProbeCode(source);
  expect(matchesProbeCode(current, previous)).toBe(false);
  expect(matchesProbeCode(current, current)).toBe(true);
});
