// 验收测试：#1342 答复「要你定」的服务（接口口径第 4–7 节、补充一第 1、5 节、补充二）。不起后台：假 herdr-core 加真的存储、事件总线、看板服务。
// 看外面看得到的：发给了哪个终端、话里有什么、收件箱那一条变成什么样、返回什么。
import { afterEach, expect, it } from "vitest";
import {
  DISPATCH, GROUP_A, GROUP_B, LEAD, OTHER_PROJECT, OWNER, PROJECT, QUESTION, askEntry, groupRole, liaison, outcomeOf, runAsksCleanups,
  standalone, startAsksRig, type AsksRig, type Caller, type Fields,
} from "../testing/work-group-asks-test-fixture.ts";

afterEach(runAsksCleanups);

const TEXT = "选 A，**先不做迁移。**周五再说";
const INBOX_A = `oin-${GROUP_A}`;
const CLOSED_NOTE = "has closed";
const give = (entryId: string, fields: Fields = {}): Fields => ({ entryId, text: TEXT, ...fields });

/** 甲组收件箱里放好 `entries` 的一套。 */
async function rigWith(entries: readonly Fields[], groupId = GROUP_A): Promise<AsksRig> {
  const rig = await startAsksRig();
  rig.putInbox(groupId, entries);
  return rig;
}

it("交办人答组员的：话送到报的那个 AI，带编号、问的什么、答了什么；收件箱写上几点、谁、答了什么、送给了谁", async () => {
  const rig = await rigWith([askEntry("t5#1"), askEntry("t6#1")]);

  const result = await rig.answer(OWNER, give("t5#1"));

  expect(result).toMatchObject({ ok: true, output: { status: "answered", entry: { id: "t5#1", answer: { text: TEXT } } } });
  const [text = ""] = rig.textsTo("t5");
  for (const part of ["t5#1", QUESTION, TEXT]) expect(text).toContain(part);
  expect(text, "报的人还在，不该说关了").not.toContain(CLOSED_NOTE);
  expect(rig.entry("t5#1").answer).toEqual({ at: rig.nowIso, by: { kind: "owner", terminalId: null }, text: TEXT, via: "sent", deliveredTo: "m1:t5", viaLiaison: false, copiedToLiaison: true });
  expect(rig.entry("t6#1").answer).toBeUndefined();
});

it.each<readonly [string, Fields]>([
  ["分开存的条目", askEntry("t1#1")],
  ["升级前的旧条目（只看得出是 lead 报的）", askEntry("t1#1", {}, null)],
])("负责人报了以后换号重起，旧终端还开着：答复送给花名册里现在的负责人，还是原来那一条——%s", async (label, entry) => {
  const rig = await rigWith([entry]);
  await rig.core.addTerminal("t4", { group: GROUP_A, "orca.role": "lead" });
  rig.putRoster(GROUP_A, { leadTerminalId: "m1:t4" });

  expect(outcomeOf(await rig.answer(OWNER, give("t1#1")))).toBe("answered");

  expect([rig.textsTo("t1").length, rig.textsTo("t4").length], label).toEqual([0, 1]);
  expect(rig.inbox().map((item) => item.id)).toEqual(["t1#1"]);
  expect(rig.entry("t1#1").answer).toMatchObject({ deliveredTo: "m1:t4" });
});

it.each<{ readonly label: string; readonly id: string; readonly groupId: string; readonly closed: readonly string[]; readonly to: string }>([
  { label: "组员关了 → 本组现任负责人", id: "t5#1", groupId: GROUP_A, closed: ["t5"], to: "t1" },
  { label: "组员和负责人都关了 → 本项目的对接", id: "t5#1", groupId: GROUP_A, closed: ["t5", "t1"], to: "t8" },
  { label: "负责人关了 → 本项目的对接", id: "t1#1", groupId: GROUP_A, closed: ["t1"], to: "t8" },
  { label: "调度关了 → 本项目的对接", id: "t9#1", groupId: DISPATCH, closed: ["t9"], to: "t8" },
])("报的人不在了：$label，写明原来问的已经关了；对接收到的也只有一份", async ({ id, groupId, closed, to }) => {
  const rig = await rigWith([askEntry(id)], groupId);
  for (const terminal of closed) await rig.core.finish(terminal);

  expect(outcomeOf(await rig.answer(OWNER, give(id, { groupId })))).toBe("answered");

  expect(rig.textsTo(to)).toHaveLength(1);
  expect(rig.textsTo(to)[0]).toContain(CLOSED_NOTE);
  expect(rig.textsTo(to)[0]).toContain(TEXT);
  for (const terminal of closed) expect(rig.textsTo(terminal), terminal).toEqual([]);
  expect(rig.entry(id, groupId).answer).toMatchObject({ deliveredTo: `m1:${to}` });
});

it("都不在了，或只剩别的项目的对接：报 BACKEND_UNAVAILABLE，一句没发，那一条一字没变、仍算没答", async () => {
  const rig = await rigWith([askEntry("t5#1")]);
  for (const terminal of ["t5", "t1", "t8"]) await rig.core.finish(terminal);
  await rig.core.addTerminal("t18", { "orca.role": "liaison", "orca.project": OTHER_PROJECT });
  const before = rig.inbox();

  expect(outcomeOf(await rig.answer(OWNER, give("t5#1")))).toBe("BACKEND_UNAVAILABLE");

  expect(rig.core.sends).toEqual([]);
  expect(rig.inbox()).toEqual(before);
});

it("调度收件箱里认不出项目的：只有一个对接就送给它，不止一个就报错、不猜", async () => {
  const rig = await rigWith([askEntry("t9#1", {}, { projectId: null }), askEntry("t9#2", {}, { projectId: null })], DISPATCH);
  await rig.core.finish("t9");
  expect(outcomeOf(await rig.answer(OWNER, give("t9#1", { groupId: DISPATCH })))).toBe("answered");
  expect(rig.textsTo("t8")).toHaveLength(1);

  await rig.core.addTerminal("t18", { "orca.role": "liaison", "orca.project": OTHER_PROJECT });
  expect(outcomeOf(await rig.answer(OWNER, give("t9#2", { groupId: DISPATCH })))).toBe("BACKEND_UNAVAILABLE");
  expect([...rig.textsTo("t18"), ...rig.textsTo("t8")]).toHaveLength(1);
  expect(rig.entry("t9#2", DISPATCH).answer).toBeUndefined();
});

it("先送再写：话送出去那一刻还没写成已答；送不到就报错，仍算没答", async () => {
  const rig = await rigWith([askEntry("t5#1"), askEntry("t6#1")]);
  const answeredWhenSent: boolean[] = [];
  rig.beforeSend = (to) => {
    if (to === "t6") throw new Error("terminal is gone");
    if (to === "t5") answeredWhenSent.push(rig.entry("t5#1").answer !== undefined);
  };

  expect(outcomeOf(await rig.answer(OWNER, give("t5#1")))).toBe("answered");
  expect(answeredWhenSent).toEqual([false]);

  expect(outcomeOf(await rig.answer(OWNER, give("t6#1")))).toBe("BACKEND_UNAVAILABLE");
  expect(rig.entry("t6#1").answer).toBeUndefined();
});

it("送成了、没写成：不说成已答；再答一次会再送一遍，宁可重复", async () => {
  const rig = await rigWith([askEntry("t5#1")]);
  rig.beforeWrite = (docName) => { if (docName === INBOX_A) throw new Error("disk is gone"); };
  expect(outcomeOf(await rig.answer(OWNER, give("t5#1")))).toBe("BACKEND_UNAVAILABLE");
  expect(rig.entry("t5#1").answer).toBeUndefined();

  rig.beforeWrite = () => undefined;
  expect(outcomeOf(await rig.answer(OWNER, give("t5#1")))).toBe("answered");
  expect(rig.textsTo("t5")).toHaveLength(2);
});

it("写的时候撞上别人也在写：只重写，不重送，别人写的那条也还在", async () => {
  const rig = await rigWith([askEntry("t5#1")]);
  rig.core.injectConcurrentWrite(INBOX_A, () => ({ groupId: GROUP_A, entries: [askEntry("t5#1"), askEntry("t6#1")] }));

  expect(outcomeOf(await rig.answer(OWNER, give("t5#1")))).toBe("answered");

  expect(rig.textsTo("t5")).toHaveLength(1);
  expect(rig.inbox().map((item) => [item.id, item.answer?.text])).toEqual([["t5#1", TEXT], ["t6#1", undefined]]);
});

it("答过的再答：不送，返回上次几点答的、答了什么", async () => {
  const rig = await rigWith([askEntry("t5#1")]);
  await rig.answer(OWNER, give("t5#1"));
  const first = rig.entry("t5#1").answer;
  rig.nowIso = "2026-12-20T09:30:00.000Z";

  const again = await rig.answer(LEAD, give("t5#1", { text: "改主意了" }));

  expect(again).toMatchObject({ ok: true, output: { status: "already_answered", entry: { answer: first } } });
  expect(rig.textsTo("t5")).toHaveLength(1);
  expect(rig.entry("t5#1").answer).toEqual(first);
});

it("两个人同时答：只送一遍，后到的拿到先到的那份", async () => {
  const rig = await rigWith([askEntry("t5#1")]);

  const results = await Promise.all([rig.answer(OWNER, give("t5#1", { text: "选 A" })), rig.answer(LEAD, give("t5#1", { text: "选 B" }))]);

  expect(results.map(outcomeOf).sort()).toEqual(["already_answered", "answered"]);
  expect(rig.textsTo("t5")).toHaveLength(1);
  const written = rig.entry("t5#1").answer;
  expect(rig.textsTo("t5")[0]).toContain(written?.text);
  for (const result of results) expect(result).toMatchObject({ output: { entry: { answer: written } } });
});

it("问法改过还拿旧的来答、或版本号对不上：不送，返回最新那一版，它仍算没答", async () => {
  const chain = [
    askEntry("t5#1", { supersededBy: "t5#2" }), askEntry("t5#2", { supersededBy: "t5#3" }, { version: 2 }),
    askEntry("t5#3", {}, { version: 3, question: "只迁一半行不行" }),
  ];
  const rig = await rigWith(chain);
  const latest = { status: "superseded", entry: { id: "t5#3", ask: { version: 3, question: "只迁一半行不行" } } };
  for (const input of [give("t5#1"), give("t5#1", { version: 1 }), give("t5#2"), give("t5#3", { version: 2 })]) {
    expect(await rig.answer(OWNER, input), JSON.stringify(input)).toMatchObject({ ok: true, output: latest });
  }
  expect(rig.core.sends).toEqual([]);
  expect(rig.inbox().filter((item) => item.answer !== undefined)).toEqual([]);

  expect(outcomeOf(await rig.answer(OWNER, give("t5#3", { version: 3 })))).toBe("answered");
});

it("收下和送出去是两步：收下时不送不写；中间别人答了、或问法改了，就不再送", async () => {
  const rig = await rigWith([askEntry("t5#1"), askEntry("t6#1")]);
  const before = rig.inbox();
  const first = await rig.accept(OWNER, give("t5#1"));
  const second = await rig.accept(OWNER, give("t6#1"));
  expect(rig.core.sends).toEqual([]);
  expect(rig.inbox()).toEqual(before);

  await rig.answer(LEAD, give("t5#1", { text: "选 B" }));
  rig.putInbox(GROUP_A, [...rig.inbox().slice(0, 1), askEntry("t6#1", { supersededBy: "t6#2" }), askEntry("t6#2", {}, { version: 2 })]);
  const sent = rig.core.sends.length;

  expect(await rig.deliver(first)).toMatchObject({ output: { status: "already_answered", entry: { answer: { text: "选 B" } } } });
  expect(await rig.deliver(second)).toMatchObject({ output: { status: "superseded", entry: { id: "t6#2" } } });
  expect(rig.core.sends).toHaveLength(sent);
});

it("--received 只记不送，也不抄给对接；记过再记返回上次的", async () => {
  const rig = await rigWith([askEntry("t5#1")]);
  const worker = groupRole("worker", "m1:t5");

  expect(outcomeOf(await rig.answer(worker, give("t5#1", { received: true })))).toBe("answered");
  expect(outcomeOf(await rig.answer(worker, give("t5#1", { received: true, text: "又一遍" })))).toBe("already_answered");

  expect(rig.core.sends).toEqual([]);
  expect(rig.entry("t5#1").answer).toMatchObject({ text: TEXT, via: "received", deliveredTo: null, by: { kind: "self", terminalId: "m1:t5" } });
});

const WORKER = groupRole("worker", "m1:t5");
const A = [GROUP_A, "t5#1"] as const;
const A_LEAD = [GROUP_A, "t1#1"] as const;
const D = [DISPATCH, "t9#1"] as const;
it.each<readonly [string, Caller, readonly [string, string], boolean, string | null]>([
  ["交办人答负责人的", OWNER, A_LEAD, false, "owner"],
  ["交办人答调度的", OWNER, D, false, "owner"],
  ["对接答本项目组员的", liaison(), A, false, "coordinator"],
  ["对接答本项目负责人的", liaison(), A_LEAD, false, "coordinator"],
  ["对接答本项目调度的", liaison(), D, false, "coordinator"],
  ["别的项目的对接答组里的", liaison(OTHER_PROJECT), A, false, null],
  ["别的项目的对接答调度的", liaison(OTHER_PROJECT), D, false, null],
  ["调度答本项目组里的", standalone(), A_LEAD, false, "dispatcher"],
  ["调度答自己报的", standalone(), D, false, null],
  ["调度记自己报的", standalone(), D, true, "self"],
  ["不带调度标签的 AI", standalone("m1:t20"), A, false, null],
  ["别的项目的调度", standalone("m1:t19"), A, false, null],
  ["负责人答本组组员的", LEAD, A, false, "lead"],
  ["负责人答自己报的", LEAD, A_LEAD, false, null],
  ["负责人记自己报的", LEAD, A_LEAD, true, "self"],
  ["负责人答调度的", LEAD, D, false, null],
  ["乙组负责人答甲组的", groupRole("lead", "m1:t2", GROUP_B), A, false, null],
  ["换下来的旧负责人记负责人报的", groupRole("lead", "m1:t3"), A_LEAD, true, null],
  ["组员答自己报的", WORKER, A, false, null],
  ["组员答负责人的", WORKER, A_LEAD, false, null],
  ["组员记负责人报的", WORKER, A_LEAD, true, null],
  ["组员记别的组员报的", groupRole("worker", "m1:t6"), A, true, null],
])("谁能答：%s", async (label, caller, [groupId, entryId], received, by) => {
  const rig = await rigWith([askEntry("t5#1"), askEntry("t1#1")]);
  rig.putInbox(DISPATCH, [askEntry("t9#1")]);
  await rig.core.addTerminal("t19", { "orca.dispatch": "dispatch-2", "orca.project": OTHER_PROJECT });
  await rig.core.addTerminal("t20", { "orca.project": PROJECT });

  const result = await rig.answer(caller, give(entryId, { groupId, received }));

  expect(outcomeOf(result), label).toBe(by === null ? "FORBIDDEN" : "answered");
  expect(rig.entry(entryId, groupId).answer?.by.kind).toBe(by ?? undefined);
  expect(rig.core.sends.length === 0, "拒绝的、只记的都不发话").toBe(by === null || received);
});

it("负责人换过号的，由现在的负责人记", async () => {
  const rig = await rigWith([askEntry("t1#1")]);
  await rig.core.addTerminal("t4", { group: GROUP_A, "orca.role": "lead" });
  rig.putRoster(GROUP_A, { leadTerminalId: "m1:t4" });

  expect(outcomeOf(await rig.answer(groupRole("lead", "m1:t4"), give("t1#1", { received: true })))).toBe("answered");
  expect(rig.entry("t1#1").answer).toMatchObject({ via: "received", by: { kind: "self", terminalId: "m1:t4" } });
});

it("交办人答的抄一份给对接（哪一件、答了什么）；负责人、对接、调度答的不抄；抄不到不影响已答，只记日志", async () => {
  const rig = await rigWith(["t5#1", "t5#2", "t5#3", "t5#4", "t5#5"].map((id) => askEntry(id)));
  await rig.answer(OWNER, give("t5#1"));
  expect(rig.textsTo("t8")).toHaveLength(1);
  for (const part of ["t5#1", TEXT]) expect(rig.textsTo("t8")[0]).toContain(part);

  for (const [caller, id] of [[LEAD, "t5#2"], [liaison(), "t5#3"], [standalone(), "t5#4"]] as const) {
    expect(outcomeOf(await rig.answer(caller, give(id))), id).toBe("answered");
  }
  expect(rig.textsTo("t8")).toHaveLength(1);

  rig.beforeSend = (to) => { if (to === "t8") throw new Error("terminal is gone"); };
  const logged = rig.logs.length;
  expect(outcomeOf(await rig.answer(OWNER, give("t5#5")))).toBe("answered");
  expect(rig.entry("t5#5").answer).toMatchObject({ deliveredTo: "m1:t5" });
  expect(rig.logs.length).toBeGreaterThan(logged);
});

it("不写是哪个组：组里的只找本组；交办人在所有收件箱里找，找到不止一条就请他写明", async () => {
  const rig = await rigWith([askEntry("t5#1"), askEntry("t6#1")]);
  rig.putInbox(GROUP_B, [askEntry("t5#1")]);
  rig.putInbox(DISPATCH, [askEntry("t9#1")]);

  expect(outcomeOf(await rig.answer(OWNER, give("t5#1")))).toBe("INVALID_INPUT");
  expect(outcomeOf(await rig.answer(OWNER, give("t404#1")))).toBe("INVALID_INPUT");
  expect(rig.core.sends).toEqual([]);
  expect(outcomeOf(await rig.answer(OWNER, give("t9#1"))), "调度的收件箱也找").toBe("answered");
  expect(outcomeOf(await rig.answer(LEAD, give("t5#1")))).toBe("answered");
  expect([rig.entry("t5#1").answer?.text, rig.entry("t5#1", GROUP_B).answer]).toEqual([TEXT, undefined]);
});

it("不是「要你定」的不收，请他当普通的话发；升级前的旧条目、单子已经做完的照样能答", async () => {
  const rig = await rigWith([askEntry("t5#1", { kind: "stuck" }, null), askEntry("t5#2", {}, null), askEntry("t5#3")]);
  rig.putRoster(GROUP_A, { completedIssues: [1342] });
  const refused = await rig.answer(OWNER, give("t5#1"));
  expect(refused).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  expect(JSON.stringify(refused)).toContain("send a normal message instead");
  for (const id of ["t5#2", "t5#3"]) expect(outcomeOf(await rig.answer(OWNER, give(id))), id).toBe("answered");
});

it("答成一条推一句「收件箱变了」，只有项目和组；再答、没送到、只收下都不推；推送和日志里没有答复原文", async () => {
  const rig = await rigWith([askEntry("t5#1"), askEntry("t6#1")]);
  rig.beforeSend = (to) => { if (to === "t6" || to === "t8") throw new Error("terminal is gone"); };
  await rig.accept(OWNER, give("t5#1"));
  expect(await rig.inboxChanges()).toEqual([]);

  for (const id of ["t5#1", "t5#1", "t6#1"]) await rig.answer(OWNER, give(id));

  const changes = await rig.inboxChanges();
  expect(changes).toMatchObject([{ kind: "inbox_changed", projectId: PROJECT, groupId: GROUP_A }]);
  expect(Object.keys(changes[0] ?? {}).sort()).toEqual(["groupId", "kind", "projectId", "seq", "serverTime"]);
  expect(JSON.stringify([await rig.events(), rig.logs])).not.toContain("先不做迁移");
});
