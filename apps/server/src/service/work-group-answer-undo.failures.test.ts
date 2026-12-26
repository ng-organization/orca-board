// 验收测试：#1537 收下还没送的那句，中途出错也不丢、不谎报。假时钟；发话、写文档、读终端的失败由共享夹具注入。
import {
  DEFAULT_ORCHESTRATION_LIMITS, ReportPayloadSchema, WorkGroupDocGroupIdSchema, WorkGroupInboxDocSchema, type Identity, type WorkGroupInboxEntry,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { GROUP_A, LEAD, askEntry, groupRole, runAsksCleanups, standalone, startAsksRig, type AsksRig, type Fields } from "../testing/work-group-asks-test-fixture.ts";
import { createWorkGroupAnswerService, type WorkGroupAnswerService } from "./work-group-answer-service.ts";

const OWNER: Identity = { kind: "owner" };
const START_MS = Date.parse("2026-12-20T08:00:00.000Z");
const TEXT = "选 A，**先不做迁移。**周五再说";
const ID = "t5#1";
/** 上一次后台收下、已经过了点的一句。 */
const PENDING = {
  text: TEXT, by: { kind: "owner", terminalId: null }, version: 1,
  acceptedAt: "2026-12-20T07:59:00.000Z", sendAt: "2026-12-20T07:59:10.000Z", toLiaison: false,
};
const CHECK = { askedAt: "2026-12-20T07:30:00.000Z", notFoundAt: null, notFoundText: null };
const TARGET = { groupId: GROUP_A, entryId: ID };

afterEach(async () => {
  vi.useRealTimers();
  await runAsksCleanups();
});

interface World {
  readonly rig: AsksRig;
  readonly service: WorkGroupAnswerService;
  entry(id?: string): WorkGroupInboxEntry;
}

async function startWorld(entries: readonly Fields[] = [askEntry(ID)]): Promise<World> {
  const rig = await startAsksRig();
  rig.putInbox(GROUP_A, entries);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(START_MS);
  const service = createWorkGroupAnswerService({
    ...rig.serviceDeps(), now: () => new Date(), getOrchestration: () => ({ limits: DEFAULT_ORCHESTRATION_LIMITS }),
  });
  return {
    rig, service,
    entry: (id = ID) => {
      const found = WorkGroupInboxDocSchema.parse(rig.core.readDoc(`oin-${GROUP_A}`).value).entries.find((item) => item.id === id);
      if (found === undefined) throw new Error(`no ${id}`);
      return found;
    },
  };
}

const accept = (world: World, fields: Fields = {}) => world.service.answer(OWNER, { entryId: ID, groupId: GROUP_A, text: TEXT, undoable: true, ...fields });

it("等着的时候 AI 抢答没送成：交办人那句照旧到点送，只送一遍", async () => {
  const world = await startWorld();
  await accept(world);
  world.rig.beforeSend = () => { throw new Error("busy"); };
  expect(await world.service.answer(LEAD.identity, { entryId: ID, text: "负责人答" }, LEAD.boundAgentId)).toMatchObject({ ok: false });
  world.rig.beforeSend = () => undefined;
  expect(world.entry().pending?.text).toBe(TEXT);
  await vi.advanceTimersByTimeAsync(70_000);
  expect(world.rig.textsTo("t5")).toEqual([expect.stringContaining(TEXT)]);
});

it("到点没人可送、又写不进文档：写得进以后换成没送出，不会一直停在等着送", async () => {
  const world = await startWorld();
  await accept(world);
  for (const id of ["t5", "t1", "t8"]) await world.rig.core.finish(id);
  world.rig.beforeWrite = () => { throw new Error("disk"); };
  await vi.advanceTimersByTimeAsync(10_000);
  world.rig.beforeWrite = () => undefined;
  await vi.advanceTimersByTimeAsync(70_000);
  expect(world.entry().pending).toBeUndefined();
  expect(world.entry().unsent?.reason).toBe("nobody_left");
});

it.each([1, 3])("送到了、记的时候连着 %i 次写不进：最后写成已回答，不许说没送出", async (times) => {
  const world = await startWorld();
  await accept(world);
  let fails = times;
  world.rig.beforeWrite = () => {
    fails -= 1;
    if (fails >= 0) throw new Error("disk");
  };
  await vi.advanceTimersByTimeAsync(10_000);
  expect(world.rig.textsTo("t5")).toHaveLength(1);
  expect(world.entry().unsent, "对方已经收到了").toBeUndefined();
  await vi.advanceTimersByTimeAsync(240_000);
  expect(world.entry()).toMatchObject({ answer: { text: TEXT, via: "sent" } });
  expect(world.rig.textsTo("t5"), "再试只补记，不许再送").toHaveLength(1);
  expect([world.entry().pending, world.entry().unsent]).toEqual([undefined, undefined]);
});

it("到点时对应电脑连不上：记 send_failed，不说成没有人接", async () => {
  const world = await startWorld([askEntry(ID, { from: "m2:t3" })]);
  await world.rig.core.addTerminal("m2:t3", { group: GROUP_A, "orca.role": "worker" });
  expect(await accept(world)).toMatchObject({ ok: true });
  await world.rig.core.setRemoteState("unreachable");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(world.entry().unsent?.reason).toBe("send_failed");
});

it("占位补齐后同一条变成第 2 版：不送，那句记在这一条上，不会丢", async () => {
  const world = await startWorld();
  await accept(world);
  world.rig.putInbox(GROUP_A, [askEntry(ID, { pending: world.entry().pending }, { version: 2 })]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(world.rig.core.sends).toHaveLength(0);
  expect(world.entry().unsent).toMatchObject({ text: TEXT, reason: "question_changed" });
});

it("问的人和负责人都关了、送给了对接：viaLiaison 是 true", async () => {
  const world = await startWorld();
  for (const id of ["t5", "t1"]) await world.rig.core.finish(id);
  expect(await accept(world, { undoable: false })).toMatchObject({ ok: true });
  expect(world.rig.textsTo("t8")).toHaveLength(1);
  expect(world.entry().answer).toMatchObject({ viaLiaison: true, copiedToLiaison: false });
});

it("送到一半来撤回：回已送到，只送一遍", async () => {
  const world = await startWorld();
  await accept(world);
  let release = (): void => undefined;
  world.rig.beforeSend = (to) => to === "t5" ? new Promise<void>((resolve) => { release = resolve; }) : undefined;
  await vi.advanceTimersByTimeAsync(10_000);
  const undoing = world.service.undoAnswer(OWNER, TARGET);
  await vi.advanceTimersByTimeAsync(100);
  release();
  expect(await undoing).toMatchObject({ ok: true, output: { status: "already_answered", entry: { answer: { text: TEXT } } } });
  expect(world.entry().pending).toBeUndefined();
  expect(world.rig.textsTo("t5")).toHaveLength(1);
});

it("撤回写到一半到点了：回撤掉了，对方始终没收到", async () => {
  const world = await startWorld();
  await accept(world);
  await vi.advanceTimersByTimeAsync(9_990);
  let release = (): void => undefined;
  world.rig.beforeWrite = () => new Promise<void>((resolve) => { release = resolve; });
  const undoing = world.service.undoAnswer(OWNER, TARGET);
  await vi.advanceTimersByTimeAsync(100);
  release();
  world.rig.beforeWrite = () => undefined;
  expect(await undoing).toMatchObject({ ok: true, output: { status: "undone" } });
  await vi.advanceTimersByTimeAsync(70_000);
  expect(world.rig.core.sends).toHaveLength(0);
});

it("到点时终端列表读不出来：那句留着，读得出来以后 60 秒内送到", async () => {
  const world = await startWorld();
  await accept(world);
  const spy = vi.spyOn(world.rig.client, "listTerminals").mockRejectedValue(new Error("core down"));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(world.entry().pending?.text).toBe(TEXT);
  spy.mockRestore();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(world.rig.textsTo("t5")).toHaveLength(1);
});

it("后台起来时有一份读不出来：不抛错，读得出来以后照送", async () => {
  const world = await startWorld([askEntry(ID, { pending: PENDING })]);
  const good = world.rig.core.readDoc(`oin-${GROUP_A}`).value;
  world.rig.core.writeDocDirect(`oin-${GROUP_A}`, { groupId: GROUP_A, entries: "broken" });
  await world.service.start();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(world.rig.core.sends).toHaveLength(0);
  world.rig.core.writeDocDirect(`oin-${GROUP_A}`, good);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(world.rig.textsTo("t5")).toHaveLength(1);
});

it("后台关了以后到点：不送，那句留在文档里", async () => {
  const world = await startWorld();
  await accept(world);
  world.service.close();
  await vi.advanceTimersByTimeAsync(70_000);
  expect(world.rig.core.sends).toHaveLength(0);
  expect(world.entry().pending?.text).toBe(TEXT);
});

it("到点正在读终端时后台关了：不送，那句留在文档里", async () => {
  const world = await startWorld();
  await accept(world);
  const listed = await world.rig.client.listTerminals(true);
  let release = (): void => undefined;
  vi.spyOn(world.rig.client, "listTerminals").mockImplementation(() => new Promise((resolve) => { release = () => { resolve(listed); }; }));
  await vi.advanceTimersByTimeAsync(10_000);
  world.service.close();
  release();
  await vi.advanceTimersByTimeAsync(100);
  expect(world.rig.core.sends).toHaveLength(0);
  expect(world.entry().pending?.text).toBe(TEXT);
});

it("收下时写进去了、返回却出错：再点一次以后到点照送", async () => {
  const world = await startWorld();
  let isReplyLost = true;
  world.rig.beforeWrite = () => {
    if (!isReplyLost) return;
    isReplyLost = false;
    world.rig.putInbox(GROUP_A, [askEntry(ID, { pending: { ...PENDING, acceptedAt: "2026-12-20T08:00:00.000Z", sendAt: "2026-12-20T08:00:10.000Z" } })]);
    throw new Error("reply lost");
  };
  expect(await accept(world)).toMatchObject({ ok: false });
  expect(await accept(world)).toMatchObject({ ok: true, output: { status: "pending" } });
  await vi.advanceTimersByTimeAsync(70_000);
  expect(world.rig.textsTo("t5")).toHaveLength(1);
});

it("请核一条不是「要你定」的：拒绝，不发话", async () => {
  const world = await startWorld([askEntry(ID, { kind: "done" }, null)]);
  expect(await world.service.checkAnswer(OWNER, TARGET)).toMatchObject({ ok: false, code: "INVALID_INPUT" });
  expect(world.rig.core.sends).toHaveLength(0);
});

it("请核已答的、被顶掉的：返回那次回答、最新一版，都不发话", async () => {
  const world = await startWorld([askEntry(ID, { supersededBy: "t5#2" }), askEntry("t5#2", {}, { version: 2 })]);
  expect(await world.service.checkAnswer(OWNER, TARGET)).toMatchObject({ ok: true, output: { entry: { id: "t5#2" } } });
  await world.service.answer(OWNER, { entryId: "t5#2", groupId: GROUP_A, text: TEXT });
  const sent = world.rig.core.sends.length;
  expect(await world.service.checkAnswer(OWNER, { groupId: GROUP_A, entryId: "t5#2" })).toMatchObject({ ok: true, output: { entry: { answer: { text: TEXT } } } });
  expect(world.rig.core.sends).toHaveLength(sent);
});

it("调度收件箱里的：能收下、撤回，到点送到调度", async () => {
  const world = await startWorld();
  world.rig.putInbox("dispatch", [askEntry("t9#1")]);
  const input = { entryId: "t9#1", groupId: "dispatch", text: TEXT, undoable: true };
  expect(await world.service.answer(OWNER, input)).toMatchObject({ ok: true, output: { status: "pending" } });
  expect(await world.service.undoAnswer(OWNER, { groupId: "dispatch", entryId: "t9#1" })).toMatchObject({ ok: true, output: { status: "undone" } });
  await world.service.answer(OWNER, input);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(world.rig.textsTo("t9")).toHaveLength(1);
});

it("撤回期里负责人读整组收件箱：看不到还没送的那句", async () => {
  const world = await startWorld([askEntry(ID, { check: CHECK })]);
  await accept(world);
  const seen = await world.rig.workGroups().getWorkGroup(LEAD.identity, { groupId: WorkGroupDocGroupIdSchema.parse(GROUP_A) });
  expect(seen).toMatchObject({ ok: true });
  expect(JSON.stringify(seen)).not.toContain(TEXT);
});

it("撤回期里 AI 回没找到：返回里看不到还没送的那句", async () => {
  const world = await startWorld([askEntry(ID, { check: CHECK })]);
  await accept(world);
  const replied = await world.service.answer(groupRole("worker", "m1:t5").identity, { entryId: ID, text: "没找到", notFound: true }, "m1:t5");
  expect(replied).toMatchObject({ ok: true, output: { status: "not_found" } });
  expect(JSON.stringify(replied)).not.toContain(TEXT);
});

it("新问法已经又收下一句：旧的那句到点不送，也不再记成没送出", async () => {
  const world = await startWorld();
  await accept(world);
  world.rig.putInbox(GROUP_A, [askEntry(ID, { supersededBy: "t5#2", pending: world.entry().pending }), askEntry("t5#2", {}, { version: 2 })]);
  await vi.advanceTimersByTimeAsync(5_000);
  await accept(world, { entryId: "t5#2", text: "新的" });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(world.entry("t5#2").pending?.text).toBe("新的");
  expect(world.entry("t5#2").unsent).toBeUndefined();
});

it("到点时问法又改了一次：那句记在最新那一版上", async () => {
  const world = await startWorld();
  await accept(world);
  const { pending } = world.entry();
  world.rig.putInbox(GROUP_A, [askEntry(ID, { supersededBy: "t5#2", pending }), askEntry("t5#2", {}, { version: 2 })]);
  let isFirst = true;
  world.rig.beforeWrite = () => {
    if (!isFirst) return;
    isFirst = false;
    world.rig.putInbox(GROUP_A, [
      askEntry(ID, { supersededBy: "t5#2", pending }), askEntry("t5#2", { supersededBy: "t5#3" }, { version: 2 }), askEntry("t5#3", {}, { version: 3 }),
    ]);
  };
  await vi.advanceTimersByTimeAsync(10_000);
  expect(world.entry("t5#3").unsent).toMatchObject({ text: TEXT, reason: "question_changed" });
  expect(world.entry("t5#2").unsent).toBeUndefined();
});

it("收下以后问的人都关了，再点一次：返回现有的那份，不报错", async () => {
  const world = await startWorld();
  await accept(world);
  for (const id of ["t5", "t1", "t8"]) await world.rig.core.finish(id);
  expect(await accept(world, { text: "第二句" })).toMatchObject({ ok: true, output: { status: "pending", entry: { pending: { text: TEXT } } } });
});

it.each([[10, "不到清旧的数"], [60, "超过清旧的数"]])("另有 %i 条已读（%s）时换了新问法：等着的那句到点记在新的上，不跟着旧的被清掉", async (readCount) => {
  const filler = [...Array(readCount).keys()].map((index) => askEntry(`t6#${String(index + 1)}`, { kind: "done", read: true }, null));
  const world = await startWorld([askEntry(ID, { read: true }), ...filler]);
  await accept(world);
  const reported = await world.rig.report(GROUP_A, "t5", 2, { kind: "decide", question: "New?", options: ["A", "B"], recommendation: "A", reason: "r", replaces: ID });
  expect(reported).toMatchObject({ ok: true });
  await vi.advanceTimersByTimeAsync(10_000);
  expect(world.rig.textsTo("t5").filter((text) => text.includes(TEXT))).toHaveLength(0);
  expect(world.entry("t5#2").unsent).toMatchObject({ text: TEXT, reason: "question_changed" });
});

it("收下时写进去了、返回却出错，也没再点：到点照送，不会一直停在等着送", async () => {
  const world = await startWorld();
  let isReplyLost = true;
  world.rig.beforeWrite = () => {
    if (!isReplyLost) return;
    isReplyLost = false;
    world.rig.putInbox(GROUP_A, [askEntry(ID, { pending: { ...PENDING, acceptedAt: "2026-12-20T08:00:00.000Z", sendAt: "2026-12-20T08:00:10.000Z" } })]);
    throw new Error("reply lost");
  };
  expect(await accept(world)).toMatchObject({ ok: false });
  await vi.advanceTimersByTimeAsync(70_000);
  expect(world.rig.textsTo("t5")).toHaveLength(1);
  expect(world.entry().pending).toBeUndefined();
});

it.each(["撤回", "别人马上答"])("送到了、还没记成时%s：回已回答过，对方只收到一遍", async (action) => {
  const world = await startWorld();
  await accept(world);
  world.rig.beforeWrite = () => { throw new Error("disk"); };
  await vi.advanceTimersByTimeAsync(10_000);
  expect(world.rig.textsTo("t5")).toHaveLength(1);
  world.rig.beforeWrite = () => undefined;
  const result = action === "撤回"
    ? await world.service.undoAnswer(OWNER, TARGET)
    : await world.service.answer(LEAD.identity, { entryId: ID, text: "负责人答" }, LEAD.boundAgentId);
  expect(result).toMatchObject({ ok: true, output: { status: "already_answered", entry: { answer: { text: TEXT } } } });
  await vi.advanceTimersByTimeAsync(70_000);
  expect(world.rig.textsTo("t5")).toHaveLength(1);
  expect(world.entry()).toMatchObject({ answer: { text: TEXT, via: "sent" } });
});

it("撤回期里调度把同一件又报一遍：返回里看不到还没送的那句", async () => {
  const world = await startWorld();
  const report = ReportPayloadSchema.parse({ kind: "decide", question: "Go?", options: ["A", "B"], recommendation: "A", reason: "r" });
  const caller = standalone().identity;
  const again = () => world.rig.workGroups().reportDispatch(caller, { from: "m1:t9", seq: 1, report });
  const first = await again();
  if (!first.ok) throw new Error(first.code);
  const { id: entryId } = first.output.entry;
  expect(await world.service.answer(OWNER, { entryId, groupId: "dispatch", text: TEXT, undoable: true })).toMatchObject({ ok: true, output: { status: "pending" } });
  const second = await again();
  expect(second).toMatchObject({ ok: true, output: { duplicate: true, entry: { id: entryId } } });
  expect(JSON.stringify(second)).not.toContain(TEXT);
});

it("撤回写到一半就改口重答、旧的又到点：新的那句照样等满，等着时还能撤回", async () => {
  const world = await startWorld();
  await accept(world);
  await vi.advanceTimersByTimeAsync(9_990);
  let release = (): void => undefined;
  world.rig.beforeWrite = () => new Promise<void>((resolve) => { release = resolve; });
  const undoing = world.service.undoAnswer(OWNER, TARGET);
  await vi.advanceTimersByTimeAsync(5);
  const again = accept(world, { text: "改选 B" });
  await vi.advanceTimersByTimeAsync(100);
  world.rig.beforeWrite = () => undefined;
  release();
  expect(await undoing).toMatchObject({ ok: true, output: { status: "undone" } });
  expect(await again).toMatchObject({ ok: true, output: { status: "pending", entry: { pending: { text: "改选 B" } } } });
  await vi.advanceTimersByTimeAsync(9_000);
  expect(world.rig.core.sends).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(world.rig.textsTo("t5")).toEqual([expect.stringContaining("改选 B")]);
});

it("送到了、一直记不进去时撤回：报错，不说撤掉了；记得进去以后写成已回答，对方只收到一遍", async () => {
  const world = await startWorld();
  await accept(world);
  world.rig.beforeWrite = () => { throw new Error("disk"); };
  await vi.advanceTimersByTimeAsync(10_000);
  expect(await world.service.undoAnswer(OWNER, TARGET)).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
  world.rig.beforeWrite = () => undefined;
  await vi.advanceTimersByTimeAsync(70_000);
  expect(world.entry()).toMatchObject({ answer: { text: TEXT, via: "sent" } });
  expect(world.rig.textsTo("t5")).toHaveLength(1);
});

it("计时是照旧的那份排的、文档里已经换成晚些才送的：到新的时间才送，不提前也不漏", async () => {
  const world = await startWorld([askEntry(ID, { pending: { ...PENDING, sendAt: "2026-12-20T08:00:02.000Z" } })]);
  await world.service.start();
  world.rig.putInbox(GROUP_A, [askEntry(ID, { pending: { ...PENDING, sendAt: "2026-12-20T08:00:10.000Z" } })]);
  await vi.advanceTimersByTimeAsync(9_000);
  expect(world.rig.core.sends).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(world.rig.textsTo("t5")).toHaveLength(1);
});
