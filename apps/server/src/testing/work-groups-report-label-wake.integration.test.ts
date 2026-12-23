// 上报标签先到时占位怎么收场：只有标签就晚一小会儿叫醒一次；正式的来了按正式的叫；正式的被拒就撤掉占位、不叫醒。
// 「没叫醒」不靠干等：每次都让另一个组员后来也只贴标签（等待时长一样），等到它的叫醒出现，再看前面那条叫没叫。
import { afterEach, expect, it, vi } from "vitest";
import { api, type ApiResult } from "../device-pairing-test-fixture.ts";
import { LEAD, SETTLE, addMember, donePayload, okJson, report, runCleanups } from "./work-groups-805-test-fixture.ts";
import { roleToken } from "./work-groups-855-test-fixture.ts";
import { leadDone, leadTextsSince, queueState } from "./work-groups-queue-1098-test-fixture.ts";
import {
  FORMAL_SUMMARY, WAKE_SOON_MS, entriesOf, expectAdvancedOnce, expectNotAdvanced, labelArrives, putsInInbox, reportFirstDone,
  reportLabels, restartBackend, startTwoIssueGroup, type QueuedGroup,
} from "./work-groups-queue-label-order-test-fixture.ts";

afterEach(runCleanups);

const MEMBER = "m1:t5";
const CONTROL = "m1:t9";
const PLACEHOLDER = '"recoveredFromLabel":true';
const NO_LINK_DONE = { kind: "done", summary: "完成 #101", links: ["no-link"], evidence: "checks green" };

async function startGroup(wakeDelayMs?: number): Promise<QueuedGroup> {
  const group = await startTwoIssueGroup(wakeDelayMs);
  await addMember(group.qh, MEMBER, group.groupId);
  await addMember(group.qh, CONTROL, group.groupId);
  return group;
}

/** 叫醒负责人的话里，说的是 `id` 这个终端的那些。 */
function wakesAbout(group: QueuedGroup, id: string): string[] {
  return leadTextsSince(group.qh, 0).filter((text) => new RegExp(`(?<![\\w:])${id}(?!\\w)`, "u").test(text));
}

async function expectWoken(group: QueuedGroup, id: string): Promise<void> {
  await vi.waitFor(() => { expect(wakesAbout(group, id), `负责人应当因为 ${id} 被叫醒`).not.toHaveLength(0); }, SETTLE);
}

/** 对照：后来的一条只有标签的上报。它的叫醒出现时，比它早的都该到点了。 */
async function controlWoken(group: QueuedGroup): Promise<void> {
  await group.qh.core.setLabels(CONTROL, reportLabels("stuck", 7));
  await expectWoken(group, CONTROL);
  await group.ports.settle();
}

async function seeLabelsAgain(group: QueuedGroup): Promise<void> {
  await group.qh.core.snapshot("reconnect");
  await group.ports.settle();
}

function expectRefused(res: ApiResult): void {
  expect(res.status, `这条正式上报应当被拒：${res.text}`).toBe(400);
}

/** 负责人报 #101 却写错单号。 */
function reportWrongIssue(group: QueuedGroup): Promise<ApiResult> {
  return leadDone(group.server, group.groupId, 1, "完成 #999", 999);
}

it("只有标签：等一小会儿后叫醒负责人，只叫一次，重连再看到标签也不再叫", async () => {
  const group = await startGroup(WAKE_SOON_MS);
  await labelArrives(group, MEMBER, "done", 1);
  await expectWoken(group, MEMBER);
  await seeLabelsAgain(group);
  await controlWoken(group);
  expect(wakesAbout(group, MEMBER)).toHaveLength(1);
  expect(entriesOf(group, 1)).toMatchObject([{ recoveredFromLabel: true }]);
});

it("只有标签、还在等的时候后台重启：先没叫醒，重启后看到标签仍会叫醒，只叫一次", async () => {
  const parked = await startGroup();
  await labelArrives(parked, LEAD, "done", 1);
  await labelArrives(parked, MEMBER, "stuck", 2);
  expect(leadTextsSince(parked.qh, 0), "还在等正式的那条，先不叫").toEqual([]);

  const group = await restartBackend(parked, WAKE_SOON_MS);
  await expectWoken(group, LEAD);
  await expectWoken(group, MEMBER);
  await seeLabelsAgain(group);
  await controlWoken(group);
  expect(wakesAbout(group, LEAD)).toHaveLength(1);
  expect(wakesAbout(group, MEMBER)).toHaveLength(1);
  expectNotAdvanced(group);
});

it("等待期间正式的那条到了：占位换成正式那句，只按正式的叫醒一次", async () => {
  const group = await startGroup(WAKE_SOON_MS);
  await labelArrives(group, LEAD, "done", 1);
  okJson(await reportFirstDone(group), "lead done #101");
  await labelArrives(group, MEMBER, "done", 2);
  okJson(await report(group.server, group.groupId, MEMBER, 2, donePayload("正式-组员")), "member done");
  await controlWoken(group);

  expect(wakesAbout(group, LEAD)).toEqual([expect.stringContaining(FORMAL_SUMMARY)]);
  expect(wakesAbout(group, MEMBER)).toEqual([expect.stringContaining("正式-组员")]);
  expect(entriesOf(group, 1)).toMatchObject([{ summary: FORMAL_SUMMARY }]);
  expect(entriesOf(group, 2)).toMatchObject([{ summary: "done 正式-组员" }]);
});

it.each<{ readonly why: string; readonly from: string; readonly kind: "done" | "stuck"; readonly payload: object }>([
  { why: "负责人报的单号不对", from: LEAD, kind: "done", payload: { ...donePayload("1"), issueNumber: 999 } },
  { why: "负责人没写是哪张单", from: LEAD, kind: "done", payload: donePayload("1") },
  { why: "组员带的单号不对", from: MEMBER, kind: "done", payload: { ...donePayload("1"), issueNumber: 999 } },
  { why: "负责人没给证据链接", from: LEAD, kind: "done", payload: NO_LINK_DONE },
  { why: "组员报卡住却没写要什么", from: MEMBER, kind: "stuck", payload: { kind: "stuck", where: "合并", tried: "重跑过" } },
])("标签先到、正式的被拒（$why）：占位撤掉、没叫醒、不换单，重连再看到标签也不补回来", async ({ from, kind, payload }) => {
  const group = await startGroup();
  await labelArrives(group, from, kind, 1);
  expectRefused(await report(group.server, group.groupId, from, 1, payload));
  await group.ports.settle();
  expect(entriesOf(group, 1), "收件箱里不留占位").toEqual([]);
  await seeLabelsAgain(group);
  expect(entriesOf(group, 1), "占位不能又冒出来").toEqual([]);
  expect(leadTextsSince(group.qh, 0)).toEqual([]);
  expectNotAdvanced(group);
});

it("被拒的不叫醒：后台先看到标签或先看到请求都一样，后来的对照叫醒了，它们仍没有", async () => {
  const group = await startGroup(WAKE_SOON_MS);
  await labelArrives(group, LEAD, "done", 1);
  expectRefused(await reportWrongIssue(group));
  // 真命令总是先贴标签再发请求；后台后看到标签，是标签事件在路上晚了。
  const deliverEvents = group.ports.deferEvents();
  await group.qh.core.setLabels(MEMBER, reportLabels("done", 2));
  expectRefused(await report(group.server, group.groupId, MEMBER, 2, { ...donePayload("2"), issueNumber: 999 }));
  await deliverEvents();
  await seeLabelsAgain(group);
  await controlWoken(group);
  expect(wakesAbout(group, LEAD)).toEqual([]);
  expect(wakesAbout(group, MEMBER)).toEqual([]);
  expect([...entriesOf(group, 1), ...entriesOf(group, 2)]).toEqual([]);
});

it("被拒以后后台重启，再看到同一个标签：占位不补回来，也不叫醒", async () => {
  const before = await startGroup();
  await labelArrives(before, LEAD, "done", 1);
  expectRefused(await reportWrongIssue(before));
  const group = await restartBackend(before, WAKE_SOON_MS);
  await controlWoken(group);
  expect(entriesOf(group, 1)).toEqual([]);
  expect(wakesAbout(group, LEAD)).toEqual([]);
});

it("占位正要写进收件箱时正式的被拒：写完也不留占位", async () => {
  const group = await startGroup();
  const hold = group.ports.holdNext(putsInInbox(group.groupId, PLACEHOLDER));
  await group.qh.core.setLabels(LEAD, reportLabels("done", 1));
  await group.ports.settle();
  const response = reportWrongIssue(group);
  await Promise.race([response, group.ports.idleAfterNextCall()]);
  hold.release();
  expectRefused(await response);
  await group.ports.settle();
  expect(entriesOf(group, 1)).toEqual([]);
});

it("已经叫醒过才被拒：占位照样撤掉，重连再看到标签也不补回来", async () => {
  const group = await startGroup(WAKE_SOON_MS);
  await labelArrives(group, LEAD, "done", 1);
  await expectWoken(group, LEAD);
  expectRefused(await reportWrongIssue(group));
  await seeLabelsAgain(group);
  expect(entriesOf(group, 1)).toEqual([]);
});

it("被拒后改对了用同一个序号重报：照常收下，只换一次单", async () => {
  const group = await startGroup();
  await labelArrives(group, LEAD, "done", 1);
  expectRefused(await reportWrongIssue(group));
  await group.qh.core.setLabels(LEAD, reportLabels("done", 1));
  const res = await reportFirstDone(group);
  expect(res.status, res.text).toBe(200);
  await expectAdvancedOnce(group);
});

it("被拒后改对了用下一个序号重报：照常收下，只换一次单，被拒的那次不留痕迹", async () => {
  const group = await startGroup();
  await labelArrives(group, LEAD, "done", 1);
  expectRefused(await reportWrongIssue(group));
  await labelArrives(group, LEAD, "done", 2);
  okJson(await leadDone(group.server, group.groupId, 2, FORMAL_SUMMARY, 101), "改对后的 lead done #101");
  await group.ports.settle();
  expect(queueState(group.qh, group.groupId)).toEqual({ issueNumber: 102, issueQueue: [102], completedIssues: [101] });
  expect(entriesOf(group, 1)).toEqual([]);
  expect(entriesOf(group, 2)).toMatchObject([{ summary: FORMAL_SUMMARY }]);
});

it("组员被拒后改对了用同一个序号重报：正式那句进收件箱，叫醒一次", async () => {
  const group = await startGroup();
  await labelArrives(group, MEMBER, "done", 1);
  expectRefused(await report(group.server, group.groupId, MEMBER, 1, { ...donePayload("1"), issueNumber: 999 }));
  okJson(await report(group.server, group.groupId, MEMBER, 1, donePayload("改对了")), "改对后的 member done");
  await group.ports.settle();
  expect(entriesOf(group, 1)).toMatchObject([{ summary: "done 改对了" }]);
  expect(wakesAbout(group, MEMBER)).toEqual([expect.stringContaining("改对了")]);
});

it("【守住现状】正式的已经收下，同一个序号再发一条不合格的：收下的那句不动", async () => {
  const group = await startGroup();
  await labelArrives(group, MEMBER, "done", 1);
  okJson(await report(group.server, group.groupId, MEMBER, 1, donePayload("收下了")), "member done");
  expectRefused(await report(group.server, group.groupId, MEMBER, 1, NO_LINK_DONE));
  await seeLabelsAgain(group);
  expect(entriesOf(group, 1)).toMatchObject([{ summary: "done 收下了" }]);
});

it("【守住现状】别的组的凭证替负责人发来的上报：没过身份核对，不算被拒，占位留着", async () => {
  const group = await startGroup();
  await labelArrives(group, LEAD, "done", 1);
  const token = roleToken(group.server, "worker", "wg-999-other1");
  for (const payload of [NO_LINK_DONE, { ...donePayload("1"), issueNumber: 999 }]) {
    const res = await api(group.server, "POST", `/work-groups/${group.groupId}/report`, { token, body: { from: LEAD, seq: 1, report: payload } });
    expect(res.status).toBeGreaterThanOrEqual(400);
  }
  await group.ports.settle();
  expect(entriesOf(group, 1)).toMatchObject([{ recoveredFromLabel: true }]);
});
