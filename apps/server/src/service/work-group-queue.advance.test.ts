// 编排队列怎么往前走：负责人报完队头那张单，当前单、负责人终端标签和发给负责人的话一起换到下一张。
import type { ReportPayload, ReportWorkGroupOutput, WorkGroupDocGroupId } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import {
  LEAD, OWNER, PROJECT, closeMemoryWorkGroups, doneReport, inboxSeqs, joinGroup, output, sendReport, startGroup, startMemoryWorkGroups,
  type MemoryWorkGroups,
} from "../testing/work-group-memory-service-test-fixture.ts";
import {
  createQueueHarness, expectLeadOn, issueTag, leadLabels, queueState, sideEffects, type QueueHarness,
} from "../testing/work-group-queue-test-fixture.ts";
import { runCleanups } from "../testing/work-group-server-test-fixture.ts";
import type { WorkGroupResult } from "./work-group-service.ts";

afterEach(async () => {
  await closeMemoryWorkGroups();
  await runCleanups();
});

const MEMBER = "m2:t5";
const STARTED_ISSUE = 123456;
const BOGUS_NEXT = /#(?:null|undefined|NaN|0)(?!\d)/u;

interface QueueRig {
  readonly qh: QueueHarness;
  readonly wg: MemoryWorkGroups;
  readonly groupId: WorkGroupDocGroupId;
}

/** 负责人自己报 done；`issueNumber` 给了才放进载荷，否则只靠 summary。 */
function leadDone({ wg, groupId }: QueueRig, seq: number, summary: string, issueNumber?: number): Promise<WorkGroupResult<ReportWorkGroupOutput>> {
  const report: ReportPayload = {
    kind: "done", summary, links: [`https://example.com/org/repo/pull/${String(seq)}`], evidence: `checks green for seq ${String(seq)}`,
    ...(issueNumber !== undefined ? { issueNumber } : {}),
  };
  return sendReport(wg, groupId, LEAD, seq, report);
}

/** 发给负责人终端、从第 `mark` 条起的话。 */
function leadTextsSince({ qh }: QueueRig, mark: number): readonly string[] {
  return qh.core.sendsTo(LEAD).slice(mark).map((send) => send.text);
}

/** 队列 [101, 102, 103]，负责人已报完 #101、换到 #102；换单时该变的都在这里核过。 */
async function advancedPast101(): Promise<QueueRig> {
  const qh = await createQueueHarness(101);
  const wg = await startMemoryWorkGroups(qh.core, { ports: qh.ports });
  const { groupId } = output(await wg.service.startWorkGroup(OWNER, { projectId: PROJECT, issueNumber: 101, leadTerminalId: LEAD, issueQueue: [101, 102, 103] }));
  const rig = { qh, wg, groupId };
  expect(queueState(qh, groupId)).toEqual({ issueNumber: 101, issueQueue: [101, 102, 103], completedIssues: [] });
  const nameBefore = (await leadLabels(qh))["orca.name"];
  output(await leadDone(rig, 1, "完成 #101，PR 已合入", 101));
  expect(queueState(qh, groupId)).toEqual({ issueNumber: 102, issueQueue: [102, 103], completedIssues: [101] });
  await expectLeadOn(qh, 102, nameBefore);
  expect(leadTextsSince(rig, 0)).toEqual([expect.stringMatching(issueTag(102))]);
  return rig;
}

/** 起组时没设队列的组，成员 m2:t5。 */
async function groupWithoutQueue(): Promise<QueueRig> {
  const qh = await createQueueHarness(STARTED_ISSUE);
  const wg = await startMemoryWorkGroups(qh.core, { ports: qh.ports });
  const groupId = await startGroup(wg);
  await joinGroup(qh.core, MEMBER, groupId);
  return { qh, wg, groupId };
}

it("依次报完整条队列：单号只写在 summary 里也认；最后一张照常进收件箱，不再叫接着做；队列空后普通 done 和解散照旧", async () => {
  const rig = await advancedPast101();
  const { qh, wg, groupId } = rig;
  const nameOn102 = (await leadLabels(qh))["orca.name"];
  output(await leadDone(rig, 2, "完成 #102，PR 已合入"));
  expect(queueState(qh, groupId)).toEqual({ issueNumber: 103, issueQueue: [103], completedIssues: [101, 102] });
  await expectLeadOn(qh, 103, nameOn102);
  expect(leadTextsSince(rig, 1)).toEqual([expect.stringMatching(issueTag(103))]);

  output(await leadDone(rig, 3, "最后一张也合入了", 103));
  expect(queueState(qh, groupId).issueQueue).toEqual([]);
  expect(inboxSeqs(qh.core, groupId)).toEqual([1, 2, 3]);
  const lastTexts = leadTextsSince(rig, 2);

  output(await leadDone(rig, 4, "收尾：全部做完"));
  expect(queueState(qh, groupId).issueQueue).toEqual([]);
  expect(inboxSeqs(qh.core, groupId)).toEqual([1, 2, 3, 4]);
  expect(leadTextsSince(rig, 3), "普通 done 叫醒一次").toHaveLength(1);
  expect(lastTexts, "最后一张也只照常叫醒一次").toHaveLength(1);
  expect(lastTexts.filter((text) => BOGUS_NEXT.test(text) || text.includes("Please continue"))).toEqual([]);
  output(await wg.service.disbandWorkGroup(OWNER, { groupId, force: false }));
});

it("报错单号、跳单或不写单号都拒收并写明当前单号，什么都不动；同一序号改报对的仍能往前走", async () => {
  const rig = await advancedPast101();
  const { qh, groupId } = rig;
  const settled = await sideEffects(qh, groupId);
  const wrong: readonly { readonly label: string; readonly summary: string; readonly issueNumber?: number }[] = [
    { label: "显式 issueNumber 999", summary: "完成了，检查全绿", issueNumber: 999 },
    { label: "summary 里写 #999", summary: "完成 #999" },
    { label: "显式跳单 issueNumber 103", summary: "完成了，检查全绿", issueNumber: 103 },
    { label: "summary 里跳单写 #103", summary: "完成 #103" },
    { label: "不带任何可识别单号", summary: "做完了，检查全绿" },
  ];

  for (const bad of wrong) {
    const refused = await leadDone(rig, 2, bad.summary, bad.issueNumber);
    expect.soft(refused, bad.label).toMatchObject({ ok: false, code: "INVALID_INPUT" });
    expect.soft(JSON.stringify(refused), `${bad.label}：写明当前单号`).toMatch(issueTag(102));
  }

  expect(await sideEffects(qh, groupId), "拒收后文档、负责人标签、改标签与发话次数都应原样").toEqual(settled);
  output(await leadDone(rig, 2, "完成 #102", 102));
  expect(queueState(qh, groupId)).toMatchObject({ issueNumber: 103, issueQueue: [103] });
});

it.each([
  { label: "原样重放 #101", summary: "完成 #101，PR 已合入", issueNumber: 101 },
  { label: "重放时带上已换成的当前单 #102", summary: "完成 #102", issueNumber: 102 },
])("同一序号再报一次完成（$label）：按重复处理，不会把 #102 误出队，什么都不动", async ({ summary, issueNumber }) => {
  const rig = await advancedPast101();
  const settled = await sideEffects(rig.qh, rig.groupId);
  expect(await leadDone(rig, 1, summary, issueNumber)).toMatchObject({ ok: true, output: { deduplicated: true, deliveredReportSeq: 1 } });
  expect(await sideEffects(rig.qh, rig.groupId)).toEqual(settled);
});

it("没设队列的组：成员报完成照常进收件箱、叫醒负责人一次，当前单和负责人标签都不变", async () => {
  const { qh, wg, groupId } = await groupWithoutQueue();
  const labels = await leadLabels(qh);
  expect(output(await sendReport(wg, groupId, MEMBER, 1, doneReport("1098")))).toMatchObject({ deduplicated: false });
  expect(inboxSeqs(qh.core, groupId)).toEqual([1]);
  expect(qh.core.sendsTo(LEAD)).toHaveLength(1);
  expect(queueState(qh, groupId)).toEqual({ issueNumber: STARTED_ISSUE, issueQueue: [], completedIssues: [] });
  expect(qh.labelCalls).toEqual([]);
  expect(await leadLabels(qh)).toEqual(labels);
});

it("老版本写下、没有 issueQueue / completedIssues 的 owg- 文档照常能读，成员照常汇报", async () => {
  const { qh, wg, groupId } = await groupWithoutQueue();
  const current = qh.core.readDoc(`owg-${groupId}`).value;
  const legacy = Object.fromEntries(Object.entries(typeof current === "object" && current !== null ? current : {})
    .filter(([key]) => key !== "issueQueue" && key !== "completedIssues"));
  qh.core.writeDocDirect(`owg-${groupId}`, legacy);
  expect(queueState(qh, groupId)).toEqual({ issueNumber: STARTED_ISSUE, issueQueue: null, completedIssues: null });

  expect(output(await wg.service.getWorkGroup(OWNER, { groupId })).workGroup).toMatchObject({ issueQueue: [], completedIssues: [] });
  output(await sendReport(wg, groupId, MEMBER, 1, doneReport("1098")));

  expect(inboxSeqs(qh.core, groupId)).toEqual([1]);
  expect(qh.core.sendsTo(LEAD)).toHaveLength(1);
  expect(queueState(qh, groupId).issueNumber).toBe(STARTED_ISSUE);
});
