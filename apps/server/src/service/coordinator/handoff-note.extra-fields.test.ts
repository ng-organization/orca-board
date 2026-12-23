// 条目里多写了格式以外的字段：要报出来，不能悄悄丢掉旧对接写的话。
import { expect, it } from "vitest";
import { checkHandoffNote } from "./handoff-note.ts";

type Source = Parameters<typeof checkHandoffNote>[0]["source"];

const FROM_COORDINATOR: Source = { kind: "previous_coordinator" };
const FROM_FACTS: Source = { kind: "facts", previousSessionId: null };
const ALL_NONE = { groups: "none", questions: "none", commitments: "none", workarounds: "none", retractions: "none" };

function check(source: Source, sections: Record<string, unknown>): ReturnType<typeof checkHandoffNote> {
  return checkHandoffNote({ source, sections: { ...ALL_NONE, ...sections }, facts: { groups: [], questions: [] } });
}

it("组那一条多写了一句备注：报出是第几条、多了哪个字段", () => {
  const groups = [
    { groupId: "wg-1160-d4e5f6", issueNumber: 1160, check: "checked" },
    { groupId: "wg-1192-a1b2c3", issueNumber: 1286, check: "checked", note: "负责人说**今晚先别合**，等 `check:dup` 绿了再说。" },
  ];
  expect(check(FROM_COORDINATOR, { groups })).toEqual({
    ok: false,
    problems: [{ code: "entry_invalid", section: "groups", index: 1, field: "note" }],
  });
});

it("拆除条件写进了承诺格：报多了拆除条件", () => {
  const commitments = [{ text: "先手动重启看板，修好再改回来。", removeWhen: "#1160合入以后。", check: "checked" }];
  expect(check(FROM_COORDINATOR, { commitments })).toEqual({
    ok: false,
    problems: [{ code: "entry_invalid", section: "commitments", index: 0, field: "removeWhen" }],
  });
});

it("一条里多写了好几个字段：逐个报，按写的先后", () => {
  const retractions = [{ why: "额度回来了", text: "上午说的“先停掉 `agy`”作废。", check: "checked", by: "交办人" }];
  expect(check(FROM_COORDINATOR, { retractions })).toEqual({
    ok: false,
    problems: [
      { code: "entry_invalid", section: "retractions", index: 0, field: "why" },
      { code: "entry_invalid", section: "retractions", index: 0, field: "by" },
    ],
  });
});

it("按事实拼的「旧对接没写」标记里夹带了正文：报多了正文", () => {
  const workarounds = [{ code: "not_written_by_previous", check: "unchecked", text: "其实有一条：派活先走 `hc run --bg`。" }];
  expect(check(FROM_FACTS, { workarounds })).toEqual({
    ok: false,
    problems: [{ code: "entry_invalid", section: "workarounds", index: 0, field: "text" }],
  });
});
