// 验收测试：#1342 报上来的「要你定」分开存、改问法、标签补来的换成正式的（接口口径第 2、3 节，补充一第 1、5 节）。
// 从上报的正式入口进（reportWorkGroup、reportDispatch），看收件箱文档里存成什么样；不起后台。
import { ReportPayloadSchema } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import {
  DISPATCH, GROUP_A, GROUP_B, ISSUE_A, OTHER_PROJECT, OWNER, PROJECT, askEntry, rosterDoc, runAsksCleanups, startAsksRig,
  type AsksRig, type Fields,
} from "../testing/work-group-asks-test-fixture.ts";

afterEach(runAsksCleanups);

const SPENDS = { costsMoney: true, sendsOut: false, irreversible: false };
const LOSES = { costsMoney: false, sendsOut: true, irreversible: true };
const FIELDS = {
  question: "**要不要现在迁移？**旧库还有 3 张表在用", options: ["现在迁", "先不迁", "只迁一半"], recommendation: "先不迁", reason: "没有回滚窗口",
};
const DECIDE = { kind: "decide", ...FIELDS };
const FULL_FIELDS = { ...FIELDS, ifUndecided: "今晚的发布要往后推", optionEffects: [SPENDS, null, LOSES] };
const FULL = { kind: "decide", ...FULL_FIELDS };
const ANSWER = { at: "2026-12-20T07:30:00.000Z", by: { kind: "owner", terminalId: null }, text: "先不迁", via: "sent", deliveredTo: "m1:t5" };

async function reportOk(rig: AsksRig, from: string, seq: number, payload: Fields, groupId = GROUP_A): Promise<void> {
  expect(await rig.report(groupId, from, seq, payload)).toMatchObject({ ok: true });
}
function reportToDispatch(rig: AsksRig, seq: number, payload: Fields, from = "t9") {
  return rig.workGroups().reportDispatch(OWNER.identity, { from, seq, report: ReportPayloadSchema.parse(payload) });
}

it("报的时候写了三个选项：问题、选项、推荐、理由、不定会怎样各是各的，哪个花钱、往外发、找不回对得上；那句 summary 照旧", async () => {
  const rig = await startAsksRig();
  await reportOk(rig, "t5", 1, FULL);
  expect(rig.entry("t5#1").ask).toMatchObject({
    ...FULL_FIELDS, version: 1, since: rig.nowIso, fromLead: false, issueNumber: ISSUE_A, projectId: PROJECT,
  });
  expect(rig.entry("t5#1").summary).toBe(`${DECIDE.question} -> ${DECIDE.recommendation} (${DECIDE.reason})`);
});

it("要人动手的带着步骤和设备；负责人报的当场照花名册认", async () => {
  const rig = await startAsksRig();
  const act = { ...DECIDE, needs: "act", steps: ["打开设置", "点「同意」"], device: "phone" };
  await reportOk(rig, "t1", 1, act);
  expect(rig.entry("t1#1").ask).toMatchObject({ needs: "act", steps: act.steps, device: "phone", fromLead: true });
});

it("老写法照收：四样各是各的；没写花不花钱的不会变成「不花」", async () => {
  const rig = await startAsksRig();
  await reportOk(rig, "t5", 1, DECIDE);
  const ask = rig.entry("t5#1").ask;
  expect(ask).toMatchObject({ ...FIELDS, version: 1 });
  expect(JSON.stringify(ask?.["optionEffects"] ?? null)).not.toContain("false");
});

it("改问法：新的一条版本加一、起算时间沿用，旧的写上被谁顶掉，两处一次写完；同一次重发什么都不变", async () => {
  const rig = await startAsksRig();
  await reportOk(rig, "t5", 1, DECIDE);
  const since = rig.nowIso;
  rig.nowIso = "2026-12-20T10:00:00.000Z";
  const reworded = { ...DECIDE, question: "只迁一半行不行", replaces: "t5#1" };
  await reportOk(rig, "t5", 2, reworded);

  expect(rig.entry("t5#2").ask).toMatchObject({ question: "只迁一半行不行", version: 2, since });
  expect(rig.entry("t5#1").supersededBy).toBe("t5#2");
  const half = rig.core.docSets.map((set) => JSON.stringify(set)).filter((set) => set.includes(`"oin-${GROUP_A}"`))
    .filter((set) => set.includes('"id":"t5#2"') !== set.includes('"supersededBy":"t5#2"'));
  expect(half, "没有哪次只写了一半").toEqual([]);

  const settled = rig.inbox();
  await reportOk(rig, "t5", 2, reworded);
  expect(rig.inbox()).toEqual(settled);
});

it("负责人换过号的，现任可以改前任那条的问法", async () => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [askEntry("t1#1")]);
  await rig.core.addTerminal("t4", { group: GROUP_A, "orca.role": "lead" });
  rig.putRoster(GROUP_A, { leadTerminalId: "m1:t4" });
  await reportOk(rig, "t4", 1, { ...DECIDE, replaces: "t1#1" });
  expect(rig.entry("t1#1").supersededBy).toBe("t4#1");
  expect(rig.entry("t4#1").ask).toMatchObject({ version: 2, fromLead: true });
});

it("replaces 指得不对就拒绝，说明各不相同；收件箱一字不变，也不去叫负责人", async () => {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, [
    askEntry("t6#1"), askEntry("t5#1", { kind: "stuck" }, null), askEntry("t5#2", { answer: ANSWER }),
    askEntry("t5#3", { supersededBy: "t5#4" }), askEntry("t5#4", {}, { version: 2 }),
  ]);
  const before = rig.inbox();
  const messages: string[] = [];
  for (const [seq, replaces] of [[11, "t5#404"], [12, "t5#1"], [13, "t6#1"], [14, "t5#2"], [15, "t5#3"]] as const) {
    const result = await rig.report(GROUP_A, "t5", seq, { ...DECIDE, replaces });
    expect(result, replaces).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    messages.push(!result.ok && result.code === "INVALID_INPUT" ? (result.message ?? "") : "");
  }
  expect(messages.every((message) => message.length > 0)).toBe(true);
  expect(new Set(messages.map((message) => message.replaceAll(/t\d+#\d+/gu, ""))).size).toBe(messages.length);
  expect(rig.inbox()).toEqual(before);
  expect(rig.textsTo("t1")).toEqual([]);
});

it("只从标签补来的只有那句话；正式的到了换成全的，已写的答复和「被谁顶掉」留住", async () => {
  const rig = await startAsksRig();
  const recovered = { recoveredFromLabel: true, summary: "Recovered decide report #1 from m1:t5" };
  rig.putInbox(GROUP_A, [askEntry("t5#1", { ...recovered, answer: ANSWER }, null), askEntry("t5#2", { ...recovered, supersededBy: "t5#3" }, null)]);
  rig.putRoster(GROUP_A, { members: [{ terminalId: "m1:t5", address: "t5", role: "worker", deliveredReportSeq: 2 }] });
  expect(rig.entry("t5#1").ask).toBeUndefined();

  await reportOk(rig, "t5", 1, FULL);
  await reportOk(rig, "t5", 2, FULL);

  expect(rig.entry("t5#1")).toMatchObject({ ask: { options: FULL.options, version: 1 }, answer: ANSWER });
  expect(rig.entry("t5#2")).toMatchObject({ ask: { options: FULL.options }, supersededBy: "t5#3" });
});

it("报给调度的也分开存、也能改问法；每条说得出是哪个项目，认不出写空", async () => {
  const rig = await startAsksRig();
  await rig.core.addTerminal("t19", { "orca.dispatch": "dispatch-2", "orca.project": OTHER_PROJECT });
  await rig.core.addTerminal("t29", { "orca.dispatch": "dispatch-3" });
  for (const from of ["t9", "t19", "t29"]) expect(await reportToDispatch(rig, 1, FULL, from), from).toMatchObject({ ok: true });
  expect(await reportToDispatch(rig, 2, { ...DECIDE, replaces: "t9#1" })).toMatchObject({ ok: true });

  expect(rig.entry("t9#1", DISPATCH)).toMatchObject({
    supersededBy: "t9#2", ask: { optionEffects: FULL.optionEffects, projectId: PROJECT, issueNumber: null, fromLead: false, version: 1 },
  });
  expect(rig.entry("t9#2", DISPATCH).ask).toMatchObject({ version: 2, projectId: PROJECT });
  for (const id of ["t19#1", "t29#1"]) expect(rig.entry(id, DISPATCH).ask, "看板上没有的项目、没写项目的").toMatchObject({ projectId: null });
});

it("推「收件箱变了」：新来一条、换成正式的、改问法、组解散各一次；重复上报没有写入，不推", async () => {
  const rig = await startAsksRig();
  const pushed = async (): Promise<number> => (await rig.inboxChanges()).length;
  await reportOk(rig, "t5", 1, DECIDE);
  expect(await rig.inboxChanges()).toMatchObject([{ projectId: PROJECT, groupId: GROUP_A }]);
  await reportOk(rig, "t5", 1, DECIDE);
  expect(await pushed(), "重复上报").toBe(1);
  await reportOk(rig, "t5", 2, { ...DECIDE, replaces: "t5#1" });
  expect(await pushed(), "改问法是一次写").toBe(2);
  rig.putInbox(GROUP_B, [askEntry("t7#1", { recoveredFromLabel: true }, null)]);
  rig.core.writeDocDirect(`owg-${GROUP_B}`, rosterDoc(GROUP_B, { members: [{ terminalId: "m1:t7", address: "t7", role: "worker", deliveredReportSeq: 1 }] }));
  await reportOk(rig, "t7", 1, DECIDE, GROUP_B);
  expect(await pushed(), "换成正式的").toBe(3);
  expect(await rig.workGroups().disbandWorkGroup(OWNER.identity, { groupId: GROUP_B, force: false })).toMatchObject({ ok: true });
  expect((await rig.inboxChanges()).at(-1)).toMatchObject({ projectId: PROJECT, groupId: GROUP_B });
});
