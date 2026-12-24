// 收件箱：汇报怎么写进 oin-、怎么裁剪、同一序号怎么去重，写文档撞上并发时怎么重试。
import type { ReportPayload, WorkGroupDocGroupId } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import type { FakeWorkGroupCore } from "../testing/work-group-core-test-fixture.ts";
import {
  ISSUE, LEAD, PROJECT, closeMemoryWorkGroups, deliveredSeq, doneReport, inboxOf, inboxSeqs, joinGroup, memoryCore, output, sendReport, startGroup,
  startMemoryWorkGroups, type MemoryWorkGroups,
} from "../testing/work-group-memory-service-test-fixture.ts";

afterEach(closeMemoryWorkGroups);

const MEMBER = "m2:t5";
const OTHER = "m1:t6";
const DECIDE: ReportPayload = { kind: "decide", question: "Which cache?", options: ["redis", "memory"], recommendation: "memory", reason: "simpler" };
const STUCK: ReportPayload = { kind: "stuck", where: "build", tried: "rerun", needs: "token" };

interface Rig {
  readonly core: FakeWorkGroupCore;
  readonly wg: MemoryWorkGroups;
  readonly groupId: WorkGroupDocGroupId;
}

/** 一个组，成员 m2:t5（worker）和 m1:t6（reviewer）都还没汇报过。 */
async function groupWithMembers(): Promise<Rig> {
  const core = await memoryCore();
  const wg = await startMemoryWorkGroups(core);
  const groupId = await startGroup(wg);
  await joinGroup(core, MEMBER, groupId);
  await joinGroup(core, OTHER, groupId, "reviewer");
  return { core, wg, groupId };
}

function range(from: number, to: number): number[] {
  return [...Array(to - from + 1).keys()].map((i) => from + i);
}

async function reportMany({ wg, groupId }: Rig, seqs: readonly number[]): Promise<void> {
  for (const seq of seqs) output(await sendReport(wg, groupId, MEMBER, seq, doneReport(String(seq))));
}

/** 像负责人读过那样，把满足条件的条目改成已读。 */
function markRead({ core, groupId }: Rig, shouldRead: (seq: number) => boolean): void {
  const entries = inboxOf(core, groupId).map((entry) => (shouldRead(entry.seq) ? { ...entry, read: true } : entry));
  core.writeDocDirect(`oin-${groupId}`, { groupId, entries });
}

/** 用标签补账那条路送一次上报：终端 m2:t5 贴着 `seq` 号的上报标签，等后台对完账。 */
function reconcileLabel({ wg, groupId }: Rig, seq: number): Promise<void> {
  const labels = { group: groupId, "orca.role": "worker", "orca.report": "done", "orca.report.seq": String(seq), "orca.report.ref": "pr#label" };
  return wg.service.handleHerdrFactEvent({ seq: 1_000, type: "labels", terminal: "box2/t5", machine: "box2", data: { labels } });
}

it("done / decide / stuck 以紧凑摘要和外部链接写进 oin-，不存证据正文；推进已送达序号，每条叫醒负责人一次", async () => {
  const { core, wg, groupId } = await groupWithMembers();
  output(await sendReport(wg, groupId, MEMBER, 1, doneReport("7")));
  output(await sendReport(wg, groupId, MEMBER, 2, DECIDE));
  output(await sendReport(wg, groupId, MEMBER, 3, STUCK));

  const common = { from: MEMBER, role: "worker", read: false, time: "string" };
  const entries = inboxOf(core, groupId);
  expect(entries.map((entry) => ({ ...entry, time: typeof entry.time }))).toEqual([
    { ...common, id: "box2/t5#1", seq: 1, kind: "done", summary: "done 7", links: ["https://example.com/org/repo/pull/7"] },
    { ...common, id: "box2/t5#2", seq: 2, kind: "decide", summary: "Which cache? -> memory (simpler)", links: [], ask: {
      question: "Which cache?", options: ["redis", "memory"], recommendation: "memory", reason: "simpler", optionEffects: [null, null],
      version: 1, since: entries[1]?.time, fromLead: false, issueNumber: ISSUE, projectId: PROJECT,
    } },
    { ...common, id: "box2/t5#3", seq: 3, kind: "stuck", summary: "build: token (rerun)", links: [] },
  ]);
  expect(JSON.stringify(core.readDoc(`oin-${groupId}`).value)).not.toContain("EVIDENCE-7");
  expect(deliveredSeq(core, groupId, MEMBER)).toBe(3);
  expect(core.sendsTo(LEAD)).toHaveLength(3);
});

it("写入新汇报时留下全部未读和最近 50 条已读，丢掉更早的已读", async () => {
  const rig = await groupWithMembers();
  await reportMany(rig, range(1, 60));
  expect(inboxSeqs(rig.core, rig.groupId), "全部未读时一条不丢").toEqual(range(1, 60));

  markRead(rig, (seq) => seq <= 58);
  await reportMany(rig, range(61, 63));
  expect(inboxSeqs(rig.core, rig.groupId), "已读 1–58 只留最近 50 条，未读 59–63 全留").toEqual(range(9, 63));
  expect(deliveredSeq(rig.core, rig.groupId, MEMBER)).toBe(63);
});

it("未读夹在更早的已读前面时，裁剪只丢已读，不丢这条未读", async () => {
  const rig = await groupWithMembers();
  await reportMany(rig, range(1, 53));
  markRead(rig, (seq) => seq !== 1 && seq !== 3);

  await reportMany(rig, [54]);

  expect(inboxSeqs(rig.core, rig.groupId), "已读有 51 条，只丢最早的那条 2").toEqual([1, ...range(3, 54)]);
  expect(inboxOf(rig.core, rig.groupId).filter((entry) => !entry.read).map((entry) => entry.seq)).toEqual([1, 3, 54]);
});

it.each([
  { path: "汇报接口", redeliver: async (rig: Rig) => { output(await sendReport(rig.wg, rig.groupId, MEMBER, 1, doneReport("late"))); } },
  { path: "标签补账", redeliver: (rig: Rig) => reconcileLabel(rig, 1) },
])("序号比已送达的旧、原条目又已裁掉时再来一次（$path）：不重新入箱、不叫醒负责人", async ({ redeliver }) => {
  const rig = await groupWithMembers();
  await reportMany(rig, range(1, 51));
  markRead(rig, () => true);
  await reportMany(rig, [52]);
  expect(inboxSeqs(rig.core, rig.groupId), "1 号已裁掉").toEqual(range(2, 52));
  const wakeups = rig.core.sendsTo(LEAD).length;

  await redeliver(rig);

  expect(inboxSeqs(rig.core, rig.groupId)).toEqual(range(2, 52));
  expect(deliveredSeq(rig.core, rig.groupId, MEMBER)).toBe(52);
  expect(rig.core.sendsTo(LEAD)).toHaveLength(wakeups);
  expect(rig.wg.warnings).toEqual([]);
});

it("标签先补了占位条目：同一序号的正式汇报到了就换掉它并再叫醒一次，之后重复的不再处理", async () => {
  const rig = await groupWithMembers();
  const { core, wg, groupId } = rig;
  await reconcileLabel(rig, 2);
  expect(inboxOf(core, groupId)).toMatchObject([{ seq: 2, recoveredFromLabel: true, links: ["pr#label"] }]);
  expect(core.sendsTo(LEAD)).toHaveLength(1);

  expect(await sendReport(wg, groupId, MEMBER, 2, DECIDE)).toMatchObject({ ok: true, output: { deduplicated: false, deliveredReportSeq: 2 } });
  const upgraded = inboxOf(core, groupId);
  expect(upgraded).toMatchObject([{ seq: 2, kind: "decide", summary: "Which cache? -> memory (simpler)", recoveredFromLabel: false }]);
  expect(core.sendsTo(LEAD)).toHaveLength(2);

  expect(await sendReport(wg, groupId, MEMBER, 2, STUCK)).toMatchObject({ ok: true, output: { deduplicated: true, deliveredReportSeq: 2 } });
  expect(inboxOf(core, groupId)).toEqual(upgraded);
  expect(core.sendsTo(LEAD)).toHaveLength(2);
});

it("上报写进收件箱时：文档里别的字段原样留着，现任负责人最近的那条「做完」不被清", async () => {
  const rig = await groupWithMembers();
  const { core, wg, groupId } = rig;
  await reportMany(rig, range(1, 52));
  const lead = { id: "t1#1", seq: 1, time: "2026-12-20T00:00:00.000Z", from: LEAD, role: "lead_small", kind: "done", summary: "all done", links: [], read: true };
  const entries = inboxOf(core, groupId).map((item) => ({ ...item, read: true }));
  core.writeDocDirect(`oin-${groupId}`, { groupId, entries: [lead, ...entries], clearedSeqs: { "box2/t9": 7 } });

  output(await sendReport(wg, groupId, MEMBER, 53, doneReport("53")));

  expect(core.readDoc(`oin-${groupId}`).value).toMatchObject({ clearedSeqs: { "box2/t9": 7, "box2/t5": 3 } });
  expect(inboxOf(core, groupId).map((item) => item.id)).toContain("t1#1");
  expect(inboxOf(core, groupId).filter((item) => item.read)).toHaveLength(50);
});

it("oin- 写入撞上冲突时重读再写，保住别人刚写进去的汇报", async () => {
  const { core, wg, groupId } = await groupWithMembers();
  const inbox = `oin-${groupId}`;
  output(await sendReport(wg, groupId, MEMBER, 1, doneReport("a1")));
  const onlyFirst = core.readDoc(inbox).value;
  output(await sendReport(wg, groupId, OTHER, 1, doneReport("b1")));
  const withOther = core.readDoc(inbox).value;

  // 收件箱回到只有第一条；后台下一次写时，另一个写入方抢先把 OTHER 那条写回去。
  core.writeDocDirect(inbox, onlyFirst);
  core.injectConcurrentWrite(inbox, () => withOther);
  const mark = core.docSets.length;
  output(await sendReport(wg, groupId, MEMBER, 2, doneReport("a2")));

  expect(inboxOf(core, groupId).map((entry) => entry.summary)).toEqual(["done a1", "done b1", "done a2"]);
  expect(core.docSets.slice(mark).filter((rec) => rec.name === inbox).map((rec) => rec.outcome)).toEqual(["conflict", "ok"]);
});

it("owg- 写入撞上一次冲突时重试成功；一直冲突时重试几次就报错，不推进序号", async () => {
  const { core, wg, groupId } = await groupWithMembers();
  const roster = `owg-${groupId}`;
  core.injectConcurrentWrite(roster, (current) => current.value);
  output(await sendReport(wg, groupId, MEMBER, 1, doneReport("c1")));
  expect(deliveredSeq(core, groupId, MEMBER)).toBe(1);
  expect(inboxSeqs(core, groupId)).toEqual([1]);
  expect(core.sendsTo(LEAD)).toHaveLength(1);
  expect(core.docSets.some((rec) => rec.name === roster && rec.outcome === "conflict")).toBe(true);

  core.conflictForever(roster);
  const before = core.setDocCount(roster);
  expect(await sendReport(wg, groupId, MEMBER, 2, doneReport("c2"))).toMatchObject({ ok: false, code: "BACKEND_UNAVAILABLE" });
  const attempts = core.setDocCount(roster) - before;
  expect(attempts, "冲突后要重试").toBeGreaterThan(1);
  expect(attempts, "重试有上限").toBeLessThanOrEqual(20);
  expect(deliveredSeq(core, groupId, MEMBER)).toBe(1);
});
