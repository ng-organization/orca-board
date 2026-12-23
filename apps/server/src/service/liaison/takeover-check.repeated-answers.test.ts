// 同一个编号答了几遍：每一遍都要对，不能靠多答几遍碰对。
import { expect, it } from "vitest";
import { checkTakeoverAnswers } from "./takeover-check.ts";

const GROUP = { groupId: "wg-1192-a1b2c3", leadTerminalId: "m1:t41", issueNumber: 1286 };
const QUESTION = { questionId: "q:merge1190ab", askedBy: "m1:t41" };
const WRONG_GROUP = { ...GROUP, leadTerminalId: "m2:t7" };
const WRONG_QUESTION = { ...QUESTION, askedBy: "m2:t7" };

type Input = Parameters<typeof checkTakeoverAnswers>[0];

function check(answers: Partial<Input["answers"]>): ReturnType<typeof checkTakeoverAnswers> {
  return checkTakeoverAnswers({
    asked: { groupIds: [GROUP.groupId], questionIds: [QUESTION.questionId] },
    answers: { groups: [GROUP], questions: [QUESTION], ...answers },
    facts: { groups: [GROUP], questions: [QUESTION] },
  });
}

const LEAD_WRONG = { code: "answer_wrong", section: "groups", id: GROUP.groupId, field: "leadTerminalId" };
const ASKER_WRONG = { code: "answer_wrong", section: "questions", id: QUESTION.questionId, field: "askedBy" };

it("同一个组答了两遍，一遍对一遍错：先对后错、先错后对都不过，只报一次", () => {
  expect(check({ groups: [GROUP, WRONG_GROUP] })).toEqual({ ok: false, problems: [LEAD_WRONG] });
  expect(check({ groups: [WRONG_GROUP, GROUP] })).toEqual({ ok: false, problems: [LEAD_WRONG] });
});

it("同一个问题答了两遍，一遍对一遍错：先对后错、先错后对都不过，只报一次", () => {
  expect(check({ questions: [QUESTION, WRONG_QUESTION] })).toEqual({ ok: false, problems: [ASKER_WRONG] });
  expect(check({ questions: [WRONG_QUESTION, QUESTION] })).toEqual({ ok: false, problems: [ASKER_WRONG] });
});

it("同一个编号答了两遍，一遍答全、一遍只回编号：不过，报缺哪几项", () => {
  const { groupId } = GROUP;
  const { questionId } = QUESTION;
  const missing = {
    ok: false,
    problems: [
      { code: "answer_missing", section: "groups", id: groupId, field: "leadTerminalId" },
      { code: "answer_missing", section: "groups", id: groupId, field: "issueNumber" },
      { code: "answer_missing", section: "questions", id: questionId, field: "askedBy" },
    ],
  };
  expect(check({ groups: [GROUP, { groupId }], questions: [QUESTION, { questionId }] })).toEqual(missing);
  expect(check({ groups: [{ groupId }, GROUP], questions: [{ questionId }, QUESTION] })).toEqual(missing);
});

it("同一项一遍没答、一遍答错：不论先后只报答错", () => {
  const { questionId } = QUESTION;
  expect(check({ questions: [{ questionId }, WRONG_QUESTION] })).toEqual({ ok: false, problems: [ASKER_WRONG] });
  expect(check({ questions: [WRONG_QUESTION, { questionId }] })).toEqual({ ok: false, problems: [ASKER_WRONG] });
});

it("同一个编号答了两遍、两遍都对：通过", () => {
  expect(check({ groups: [GROUP, GROUP], questions: [QUESTION, QUESTION] })).toEqual({ ok: true });
});
