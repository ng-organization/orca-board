// 把对方收到的上报标成已读：哪些能标、哪些要等下一轮，标完清掉旧的，一批只写一次，写冲突时重试。
import {
  WORK_GROUP_INBOX_READ_RETENTION as RETENTION, workGroupInboxDocName, workGroupRosterDocName, type WorkGroupInboxEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { markReportsRead, type DeliveredReport } from "./work-group-inbox-read.ts";
import { CTX, GROUP_ID, NOW, inbox, queuedGroup, roster, type Rig } from "./work-group-report-test-fixture.ts";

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
