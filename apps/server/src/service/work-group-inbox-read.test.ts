// 把对方收到的上报标成已读：哪些能标、哪些要等下一轮，标完清掉旧的，一批只写一次，写冲突时重试。
import {
  WORK_GROUP_INBOX_READ_RETENTION as RETENTION, WORK_GROUPS_INDEX_DOC_NAME, WorkGroupInboxDocSchema, workGroupInboxDocName, workGroupRosterDocName,
  type SupervisorNotice, type WorkGroupInboxEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { DeliveredReportMarks, markReportsRead, pruneInboxDoc, type DeliveredReport } from "./work-group-inbox-read.ts";
import { CTX, GROUP_ID, NOW, inbox, queuedGroup, roster, type Rig } from "./work-group-report-test-fixture.ts";
import { WorkGroupSupervisor } from "./work-group-supervisor.ts";

const INBOX = workGroupInboxDocName(GROUP_ID);
const MEMBER = "m1:t5";

afterEach(() => { vi.useRealTimers(); });

function entry(seq: number, over: Partial<WorkGroupInboxEntry> = {}): WorkGroupInboxEntry {
  return { id: `t5#${String(seq)}`, seq, time: NOW, from: MEMBER, role: "worker", kind: "done", summary: `done ${String(seq)}`, links: [], read: false, ...over };
}

function sent(seq: number, over: Partial<DeliveredReport> = {}): DeliveredReport {
  return { id: `t5#${String(seq)}`, summary: `done ${String(seq)}`, placeholder: false, ...over };
}

function range(from: number, to: number): number[] {
  return [...Array(to - from + 1).keys()].map((i) => from + i);
}

/** 收件箱里放着 `entries`，组员的已送达序号到 `told`。 */
async function groupWith(entries: readonly WorkGroupInboxEntry[], told: number, over: Partial<WorkGroupRosterDoc> = {}): Promise<Rig> {
  const rig = await queuedGroup();
  rig.core.writeDocDirect(INBOX, { groupId: GROUP_ID, entries });
  rig.core.writeDocDirect(workGroupRosterDocName(GROUP_ID), {
    ...roster(rig), members: [{ terminalId: MEMBER, address: "t5", role: "worker", deliveredReportSeq: told }], ...over,
  });
  return rig;
}

function mark(rig: Rig, delivered: readonly DeliveredReport[]): Promise<readonly DeliveredReport[]> {
  return markReportsRead({ herdrClient: rig.client, herdrDispatch: rig.dispatch, groupId: GROUP_ID, machineCtx: CTX, delivered });
}

function readSeqs(rig: Rig): number[] {
  return inbox(rig).filter((item) => item.read).map((item) => item.seq);
}

it("送到了又办完的一批标成已读，只写一次；没送的不动，再标一遍不再写", async () => {
  const rig = await groupWith([1, 2, 3, 4].map((seq) => entry(seq)), 4);
  expect(await mark(rig, [sent(1), sent(2), sent(4)])).toEqual([]);
  expect(inbox(rig)).toEqual([entry(1, { read: true }), entry(2, { read: true }), entry(3), entry(4, { read: true })]);
  expect(rig.core.setDocCount(INBOX)).toBe(1);

  expect(await mark(rig, [sent(1), sent(2), sent(4)])).toEqual([]);
  expect(rig.core.setDocCount(INBOX)).toBe(1);
});

it("负责人还没叫到的不标、交回去；叫到以后下一轮标上", async () => {
  const rig = await groupWith([entry(1), entry(2)], 1);
  expect(await mark(rig, [sent(1), sent(2)])).toEqual([sent(2)]);
  expect(readSeqs(rig)).toEqual([1]);

  rig.core.writeDocDirect(workGroupRosterDocName(GROUP_ID), { ...roster(rig), members: [{ terminalId: MEMBER, address: "t5", role: "worker", deliveredReportSeq: 2 }] });
  expect(await mark(rig, [sent(2)])).toEqual([]);
  expect(readSeqs(rig)).toEqual([1, 2]);
});

it("换单还没收尾的那一号不标、交回去；同一个人别的号照标", async () => {
  const pendingQueueAdvance = { from: MEMBER, seq: 2, completedIssue: 101, nextIssue: 102, remainingIssues: [] };
  const rig = await groupWith([entry(1), entry(2)], 2, { pendingQueueAdvance });
  expect(await mark(rig, [sent(1), sent(2)])).toEqual([sent(2)]);
  expect(readSeqs(rig)).toEqual([1]);
});

it("收件箱里还是占位的不标，也不交回去", async () => {
  const rig = await groupWith([entry(1, { recoveredFromLabel: true })], 1);
  expect(await mark(rig, [sent(1, { placeholder: true })])).toEqual([]);
  expect(await mark(rig, [sent(1)])).toEqual([]);
  expect(readSeqs(rig)).toEqual([]);
  expect(rig.core.setDocCount(INBOX)).toBe(0);
});

it.each([
  { what: "占位，总结恰好一样", delivered: sent(1, { placeholder: true }) },
  { what: "另一句", delivered: sent(1, { summary: "Recovered done report #1" }) },
])("送出去的是$what，收件箱里已经换成正式那句：不标，也不交回去", async ({ delivered }) => {
  const rig = await groupWith([entry(1, { recoveredFromLabel: false }), entry(2)], 2);
  expect(await mark(rig, [delivered, sent(2)])).toEqual([]);
  expect(readSeqs(rig)).toEqual([2]);
});

it.each(["done", "stuck"] as const)("合入消息（%s）送到就标，不看已送达序号；没送到的那条不动", async (kind) => {
  const merge = (seq: number): WorkGroupInboxEntry => entry(seq, { id: `merge:pr#${String(seq)}`, from: "orca:merge", role: "merge", kind });
  const rig = await groupWith([merge(1), merge(2), entry(1)], 0);
  expect(await mark(rig, [sent(1, { id: "merge:pr#1" }), sent(1)]), "组员那条没叫到负责人，照旧交回去").toEqual([sent(1)]);
  expect(inbox(rig)).toEqual([{ ...merge(1), read: true }, merge(2), entry(1)]);
});

it("标完按保留条数清最早的已读，没办完的、没送到的再早也不清，文档只写一次", async () => {
  const total = RETENTION + 12;
  const rig = await groupWith([entry(1, { recoveredFromLabel: true }), ...range(2, total).map((seq) => entry(seq))], total);
  expect(await mark(rig, range(3, total).map((seq) => sent(seq)))).toEqual([]);
  expect(inbox(rig).map((item) => item.seq), "1 只有占位，2 没送到").toEqual([1, 2, ...range(total - RETENTION + 1, total)]);
  expect(inbox(rig).filter((item) => !item.read).map((item) => item.seq)).toEqual([1, 2]);
  expect(rig.core.setDocCount(INBOX)).toBe(1);
});

it.each([
  { who: "换过终端的旧负责人", done: { from: "m1:t9", role: "lead" } },
  { who: "角色名不叫 lead 的现任负责人", done: { from: "t1", role: "lead_small" } },
  { who: "合入消息", done: { from: "orca:merge", role: "merge" } },
])("最近一条「整组做完」（$who）再早也不清，占一条的数；更早的那条照清，占位不顶替它", async ({ done }) => {
  const total = RETENTION + 12;
  const older = entry(1, { ...done, id: "older", read: true });
  const latest = entry(2, { ...done, id: "latest", read: true });
  const placeholder = entry(3, { ...done, id: "placeholder", recoveredFromLabel: true });
  const rig = await groupWith([older, latest, placeholder, ...range(4, total).map((seq) => entry(seq))], total, { issueQueue: [] });
  expect(await mark(rig, range(4, total).map((seq) => sent(seq)))).toEqual([]);
  expect(inbox(rig).map((item) => item.id)).toEqual(["latest", "placeholder", ...range(total - RETENTION + 2, total).map((seq) => `t5#${String(seq)}`)]);
  expect(inbox(rig).filter((item) => item.read)).toHaveLength(RETENTION);
});

it.each([
  { when: "还有单排着", over: { issueQueue: [102] } },
  { when: "换单还没收尾", over: { issueQueue: [], pendingQueueAdvance: { from: "t1", seq: 9, completedIssue: 101, nextIssue: null, remainingIssues: [] } } },
])("$when：组没做完，早先那条「做完」不特意留", async ({ over }) => {
  const total = RETENTION + 2;
  const done = entry(1, { id: "done", from: "t1", role: "lead", read: true });
  const rig = await groupWith([done, ...range(2, total).map((seq) => entry(seq))], total, over);
  expect(await mark(rig, range(2, total).map((seq) => sent(seq)))).toEqual([]);
  expect(inbox(rig).map((item) => item.id)).not.toContain("done");
});

it("最后一张单做完、换单收尾以后，那条「做完」清理几轮都还在", async () => {
  const total = RETENTION * 2;
  const done = entry(1, { id: "done", from: "t1", role: "lead", read: true });
  const rig = await groupWith([done, ...range(2, RETENTION).map((seq) => entry(seq))], total, { issueQueue: [] });
  for (const round of [range(2, RETENTION), range(RETENTION + 1, total)]) {
    const fresh = round.filter((seq) => !inbox(rig).some((item) => item.seq === seq)).map((seq) => entry(seq));
    rig.core.writeDocDirect(INBOX, { groupId: GROUP_ID, entries: [...inbox(rig), ...fresh] });
    expect(await mark(rig, round.map((seq) => sent(seq)))).toEqual([]);
    expect(inbox(rig).map((item) => item.id)).toContain("done");
  }
  expect(inbox(rig)).toHaveLength(RETENTION);
});

it("拿不到花名册就保守地留着", () => {
  const done = entry(1, { id: "done", role: "lead", read: true });
  const others = range(2, RETENTION + 2).map((seq) => entry(seq, { read: true }));
  expect(pruneInboxDoc({ groupId: GROUP_ID, entries: [done, ...others] }, null).entries.map((item) => item.id)).toContain("done");
});

it("写的时候别人抢先写了：重读再标，留住新来的那条，刚换上来的正式那句不标", async () => {
  const rig = await groupWith([entry(1), entry(2)], 3);
  rig.core.injectConcurrentWrite(INBOX, () => ({ groupId: GROUP_ID, entries: [entry(1), entry(2, { summary: "formal 2" }), entry(3)] }));
  expect(await mark(rig, [sent(1), sent(2)])).toEqual([]);
  expect(inbox(rig)).toEqual([entry(1, { read: true }), entry(2, { summary: "formal 2" }), entry(3)]);
  expect(rig.core.docSets.filter((rec) => rec.name === INBOX).map((rec) => rec.outcome)).toEqual(["conflict", "ok"]);
});

it("写的时候一直冲突就报错；组已经解散的什么也不写", async () => {
  const rig = await groupWith([entry(1)], 1);
  rig.core.conflictForever(INBOX);
  await expect(mark(rig, [sent(1)])).rejects.toThrow("CAS conflict");

  const gone = await groupWith([entry(1)], 1);
  gone.core.writeDocDirect(workGroupRosterDocName(GROUP_ID), null);
  expect(await mark(gone, [sent(1)])).toEqual([]);
  expect(gone.core.setDocCount(INBOX)).toBe(0);
});

it("没答的「要你定」送到了照标已读，但再早也不清；答过的照旧清", async () => {
  const total = RETENTION + 12;
  const answer = { at: NOW, by: { kind: "owner", terminalId: null }, text: "A", via: "sent", deliveredTo: MEMBER } as const;
  const rig = await groupWith([entry(1, { kind: "decide" }), entry(2, { kind: "decide", answer }), ...range(3, total).map((seq) => entry(seq))], total);
  expect(await mark(rig, range(1, total).map((seq) => sent(seq)))).toEqual([]);
  expect(inbox(rig).map((item) => item.seq)).toEqual([1, ...range(total - RETENTION + 1, total)]);
  expect(inbox(rig)[0]).toMatchObject({ kind: "decide", read: true });
});

function reportNotice(seq: number, suffix = ""): SupervisorNotice {
  return { kind: "report", dedupeKey: `report:${GROUP_ID}:t5#${String(seq)}${suffix}`, time: NOW, summary: `done ${String(seq)}`, groupId: GROUP_ID, links: [], meta: { entryId: `t5#${String(seq)}` } };
}

function marksFor(rig: Rig, warnings: string[] = []): DeliveredReportMarks {
  return new DeliveredReportMarks({
    herdrClient: rig.client, herdrDispatch: rig.dispatch, boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m2" },
    logger: { ...createNoopLogger(), warn: (event) => { warnings.push(event); } }, now: () => new Date(NOW),
  });
}

it("送到的记着：负责人叫到以后下一轮补标，标上就不再写；送的是占位的那条不标", async () => {
  const rig = await groupWith([entry(1), entry(2)], 0);
  const marks = marksFor(rig);
  marks.delivered([reportNotice(1), reportNotice(2, ":placeholder")]);
  await marks.flush();
  expect(readSeqs(rig)).toEqual([]);

  rig.core.writeDocDirect(workGroupRosterDocName(GROUP_ID), { ...roster(rig), members: [{ terminalId: MEMBER, address: "t5", role: "worker", deliveredReportSeq: 2 }] });
  await marks.flush();
  await marks.flush();
  expect(readSeqs(rig)).toEqual([1]);
  expect(rig.core.setDocCount(INBOX)).toBe(1);
});

it("标已读一直写不进去：只记日志不往外抛，还记着，写得进了再标", async () => {
  const rig = await groupWith([entry(1)], 1);
  const warnings: string[] = [];
  const marks = marksFor(rig, warnings);
  const write = rig.dispatch.setDoc?.bind(rig.dispatch);
  if (write === undefined) throw new Error("前提：假核心能写文档");
  const setDoc = vi.fn(write).mockRejectedValueOnce(new Error("disk full"));
  Object.assign(rig.dispatch, { setDoc });
  marks.delivered([reportNotice(1)]);
  await marks.flush();
  expect(warnings).toEqual(["work_group_mark_reports_read_failed"]);
  expect(readSeqs(rig)).toEqual([]);
  await marks.flush();
  expect(readSeqs(rig)).toEqual([1]);
});

/** 一条没答的「要你定」和一个在线的对接。 */
async function patrolled(isPushRefused: boolean): Promise<{ readonly rig: Rig; readonly supervisor: WorkGroupSupervisor; readonly setLiaison: () => Promise<void> }> {
  const rig = await groupWith([entry(1, { kind: "decide" })], 1);
  rig.core.writeDocDirect(WORK_GROUPS_INDEX_DOC_NAME, { groups: [GROUP_ID] });
  const dispatch: HerdrDispatchPort = {
    ...rig.dispatch,
    sendToTerminal: (params) => (isPushRefused && params.terminal === "t8" ? Promise.reject(new Error("pane gone")) : rig.dispatch.sendToTerminal(params)),
  };
  const supervisor = new WorkGroupSupervisor({
    herdrClient: rig.client, herdrDispatch: dispatch, boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m2" },
    roles: [], aiPrograms: [], accountBindings: [], getLocalCoreId: () => null, enablePeriodicPatrol: false, logger: createNoopLogger(), now: () => new Date(NOW),
  });
  return { rig, supervisor, setLiaison: () => rig.core.addTerminal("m1:t8", { "orca.role": "liaison" }) };
}

it.each([
  { how: "推给对接成功", isPushRefused: false, seqs: [1] },
  { how: "推给对接失败", isPushRefused: true, seqs: [] },
])("巡检$how：标没标跟着送没送到走", async ({ isPushRefused, seqs }) => {
  const { rig, supervisor, setLiaison } = await patrolled(isPushRefused);
  await setLiaison();
  await supervisor.patrol({ includeMainAhead: false });
  expect(readSeqs(rig)).toEqual(seqs);
  supervisor.close();
});

it("没人接到不标；等的一方拿到返回以后标上", async () => {
  const { rig, supervisor } = await patrolled(false);
  await supervisor.patrol({ includeMainAhead: false });
  expect(readSeqs(rig)).toEqual([]);
  const result = await supervisor.waitAll({ timeoutSeconds: 1, includeMainAhead: false, requestedGroupIds: undefined, resolvePermittedGroupIds: () => null });
  expect(result.notices.filter((notice) => notice.kind === "report")).toHaveLength(1);
  await vi.waitFor(() => { expect(readSeqs(rig)).toEqual([1]); });
  supervisor.close();
});

it("清掉的按终端记到第几号，只留最大的；后台自己写的不记，原来记的不变小", async () => {
  const total = RETENTION + 3;
  const merge = entry(1, { id: "merge:round#1", from: "orca:merge", role: "merge", kind: "stuck", read: true });
  const rig = await groupWith([merge, ...range(1, total).map((seq) => entry(seq))], total);
  rig.core.writeDocDirect(INBOX, { groupId: GROUP_ID, entries: inbox(rig), clearedSeqs: { "box2/t9": 7 } });
  await mark(rig, range(1, total).map((seq) => sent(seq)));
  expect(rig.core.readDoc(INBOX).value).toMatchObject({ clearedSeqs: { "box2/t9": 7, t5: 3 } });
  expect(Object.keys(WorkGroupInboxDocSchema.parse(rig.core.readDoc(INBOX).value).clearedSeqs ?? {}).sort()).toEqual(["box2/t9", "t5"]);
});
