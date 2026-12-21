// 验收测试：#1098（#1012 子单 1）编排队列——一组按顺序做几张单。
// 黑盒：真后台 + 假 herdr-core（#805 夹具外包记录 setTerminalLabels 的端口），只经 HTTP 调用；
// 只看 owg-/oin- 文档、负责人终端标签 orca.ticket / orca.name，以及 terminal.send 发给负责人的话。
// 接口与字段的最小约定写在 work-groups-queue-1098-test-fixture.ts 开头。
import { afterEach, expect, it } from "vitest";
import type { RunningServer } from "../index.ts";
import { roleToken } from "./work-groups-855-test-fixture.ts";
import {
  LEAD, addMember, call, donePayload, entrySeqs, inboxEntries, okJson, report, runCleanups, startGroup,
} from "./work-groups-805-test-fixture.ts";
import {
  bootQueue, createQueueHarness, expectAdvancedTo, expectLeadOn, expectRejected, leadDone, leadLabels, leadTextsSince,
  queueState, setQueue, sideEffects, startQueueGroup, type QueueHarness,
} from "./work-groups-queue-1098-test-fixture.ts";

afterEach(runCleanups);

const MEMBER = "m2:t5";
const STARTED_ISSUE = 123456;
const BOGUS_NEXT = /#(?:null|undefined|NaN|0)(?!\d)/u;

/** 起一个 [101, 102, 103] 的组，负责人报 done #101 推进到 #102，等标签和续做消息落定。 */
async function advancedPast101(qh: QueueHarness): Promise<{ readonly server: RunningServer; readonly groupId: string }> {
  const { server } = await bootQueue(qh);
  const groupId = await startQueueGroup(server, [101, 102, 103]);
  const name = (await leadLabels(qh))["orca.name"];
  const mark = qh.core.sendsTo(LEAD).length;
  okJson(await leadDone(server, groupId, 1, "完成 #101，PR 已合入", 101), "lead done #101");
  await expectAdvancedTo(qh, mark, 102, name);
  return { server, groupId };
}

it("#1098 标准1：三张单队列 [101,102,103] 报 done #101 后当前单换成 102、issueQueue [102,103]、completedIssues 含 101，负责人 orca.ticket=102、orca.name 换成含 #102，并收到接着做 #102 的话", async () => {
  const qh = await createQueueHarness(101);
  const { server } = await bootQueue(qh);
  const groupId = await startQueueGroup(server, [101, 102, 103]);
  expect(queueState(qh, groupId)).toMatchObject({ issueNumber: 101, issueQueue: [101, 102, 103] });
  const nameBefore = (await leadLabels(qh))["orca.name"];
  const mark = qh.core.sendsTo(LEAD).length;

  okJson(await leadDone(server, groupId, 1, "完成 #101，PR 已合入", 101), "lead done #101");

  const state = queueState(qh, groupId);
  expect({ issueNumber: state.issueNumber, issueQueue: state.issueQueue }).toEqual({ issueNumber: 102, issueQueue: [102, 103] });
  expect(state.completedIssues).toContain(101);
  await expectAdvancedTo(qh, mark, 102, nameBefore);
});

const WRONG_REPORTS: readonly { readonly label: string; readonly summary: string; readonly issueNumber?: number }[] = [
  { label: "显式 issueNumber 999", summary: "完成了，检查全绿", issueNumber: 999 },
  { label: "summary 里写 #999", summary: "完成 #999" },
  { label: "显式跳单 issueNumber 103", summary: "完成了，检查全绿", issueNumber: 103 },
  { label: "summary 里跳单写 #103", summary: "完成 #103" },
  { label: "不带任何可识别单号", summary: "做完了，检查全绿" },
];

it("#1098 标准2：队列 [102,103] 时报 done 传错单号（#999、跳单 #103，显式或写在 summary 里）或不带单号一律 400 INVALID_INPUT 并写明当前单号 102；owg/oin、负责人标签与消息都不动", async () => {
  const qh = await createQueueHarness(101);
  const { server, groupId } = await advancedPast101(qh);
  const settled = await sideEffects(qh, groupId);

  for (const bad of WRONG_REPORTS) {
    expectRejected(await leadDone(server, groupId, 2, bad.summary, bad.issueNumber), bad.label, 102);
  }

  expect(await sideEffects(qh, groupId), "拒收后 owg-/oin-、负责人标签、改标签与发话次数都应原样").toEqual(settled);
  expect(queueState(qh, groupId)).toMatchObject({ issueNumber: 102, issueQueue: [102, 103] });
  okJson(await leadDone(server, groupId, 2, "完成 #102", 102), "拒收之后报对 #102（同一 seq）仍能推进");
  expect(queueState(qh, groupId)).toMatchObject({ issueNumber: 103, issueQueue: [103] });
});

it("#1098 标准3：依次报 done #102（单号只写在 summary 里）和最后一张 #103 后 issueQueue 变 []；最后一张照常进收件箱、不发接着做下一张的话，队列空后再报普通 done 不报错、组照常收尾", async () => {
  const qh = await createQueueHarness(101);
  const { server, groupId } = await advancedPast101(qh);
  const nameOn102 = (await leadLabels(qh))["orca.name"];
  let mark = qh.core.sendsTo(LEAD).length;
  okJson(await leadDone(server, groupId, 2, "完成 #102，PR 已合入"), "lead done #102 (summary only)");
  expect(queueState(qh, groupId)).toMatchObject({ issueNumber: 103, issueQueue: [103] });
  await expectAdvancedTo(qh, mark, 103, nameOn102);

  mark = qh.core.sendsTo(LEAD).length;
  okJson(await leadDone(server, groupId, 3, "最后一张也合入了", 103), "lead done #103 (last)");
  const lastTexts = leadTextsSince(qh, mark);
  expect(queueState(qh, groupId).issueQueue).toEqual([]);
  expect(entrySeqs(inboxEntries(qh, groupId)), "最后一张照常写进 oin-").toContain(3);

  mark = qh.core.sendsTo(LEAD).length;
  okJson(await leadDone(server, groupId, 4, "收尾：全部做完"), "队列空后的普通 done");
  const plainTexts = leadTextsSince(qh, mark);
  expect(entrySeqs(inboxEntries(qh, groupId)), "普通 done 照常写进 oin-").toContain(4);
  expect(queueState(qh, groupId).issueQueue).toEqual([]);

  expect(lastTexts.length, `最后一张只照常叫醒、不多发接着做下一张的话（普通 done 发了 ${JSON.stringify(plainTexts)}，最后一张发了 ${JSON.stringify(lastTexts)}）`)
    .toBe(plainTexts.length);
  expect(lastTexts.filter((text) => BOGUS_NEXT.test(text))).toEqual([]);
  okJson(await call(server, "POST", `/work-groups/${groupId}/disband`, {}), "队列做完后照常解散");
});

it("#1098 标准3：相同 seq 重放 done 幂等——重放 seq 1（原样带 #101，或带上已换成的当前单 #102）都不会把 #102 误出队，owg/oin、负责人标签与消息都不动", async () => {
  const qh = await createQueueHarness(101);
  const { server, groupId } = await advancedPast101(qh);
  const settled = await sideEffects(qh, groupId);

  for (const [label, summary, issueNumber] of [["原样重放 #101", "完成 #101，PR 已合入", 101], ["重放时带上当前单 #102", "完成 #102", 102]] as const) {
    const res = await leadDone(server, groupId, 1, summary, issueNumber);
    expect([200, 400], `${label}: 重放应去重或拒收，不能出错：HTTP ${String(res.status)} ${res.text.slice(0, 400)}`).toContain(res.status);
  }

  expect(await sideEffects(qh, groupId), "重放后 owg-/oin-、负责人标签、改标签与发话次数都应原样").toEqual(settled);
  expect(queueState(qh, groupId)).toMatchObject({ issueNumber: 102, issueQueue: [102, 103] });
});

it("#1098 标准4：POST /work-groups/{groupId}/queue 由交办人或本组负责人改队列，owg 当前单 = 队头，负责人 orca.ticket / orca.name 同步换成队头", async () => {
  const qh = await createQueueHarness(STARTED_ISSUE);
  const { server } = await bootQueue(qh);
  const { groupId } = await startGroup(server);
  const original = (await leadLabels(qh))["orca.name"];

  okJson(await setQueue(server, groupId, [201, 202, 203]), "owner workGroups.setQueue");
  expect(queueState(qh, groupId)).toMatchObject({ issueNumber: 201, issueQueue: [201, 202, 203] });
  await expectLeadOn(qh, 201, original);

  const renamed = (await leadLabels(qh))["orca.name"];
  okJson(await setQueue(server, groupId, [202, 203], roleToken(server, "lead", groupId)), "lead role workGroups.setQueue");
  expect(queueState(qh, groupId)).toMatchObject({ issueNumber: 202, issueQueue: [202, 203] });
  await expectLeadOn(qh, 202, renamed);
});

it("#1098 标准4：改队列遇重复单号或空队列 400、本组 worker 角色 403，owg 与负责人标签都不动", async () => {
  const qh = await createQueueHarness(STARTED_ISSUE);
  const { server } = await bootQueue(qh);
  const { groupId } = await startGroup(server);
  okJson(await setQueue(server, groupId, [301, 302]), "owner workGroups.setQueue");
  await expectLeadOn(qh, 301, `lead-1098 #${String(STARTED_ISSUE)}`);
  const settled = await sideEffects(qh, groupId);

  const outcomes = [
    { label: "重复单号", status: (await setQueue(server, groupId, [301, 302, 301])).status },
    { label: "空队列", status: (await setQueue(server, groupId, [])).status },
    { label: "本组 worker", status: (await setQueue(server, groupId, [303], roleToken(server, "worker", groupId))).status },
  ];

  expect(outcomes).toEqual([{ label: "重复单号", status: 400 }, { label: "空队列", status: 400 }, { label: "本组 worker", status: 403 }]);
  expect(await sideEffects(qh, groupId), "被拒后 owg-、负责人标签都应原样").toEqual(settled);
});

it("#1098 标准5：未设队列的工作组 report done 照旧——成员 done 进收件箱、叫醒负责人一次，当前单不变、不改负责人标签", async () => {
  const qh = await createQueueHarness(STARTED_ISSUE);
  const { server } = await bootQueue(qh);
  const { groupId } = await startGroup(server);
  await addMember(qh, MEMBER, groupId);
  const labels = await leadLabels(qh);

  const res = okJson(await report(server, groupId, MEMBER, 1, donePayload("1098")), "member report done");

  expect(JSON.stringify(res)).toContain('"deduplicated":false');
  expect(entrySeqs(inboxEntries(qh, groupId))).toEqual([1]);
  expect(qh.core.sendsTo(LEAD)).toHaveLength(1);
  const state = queueState(qh, groupId);
  expect(state.issueNumber).toBe(STARTED_ISSUE);
  expect([null, []]).toContainEqual(state.issueQueue);
  expect(qh.labelCalls).toEqual([]);
  expect(await leadLabels(qh)).toEqual(labels);
});

it("#1098 标准5：老版本写下、不带 issueQueue / completedIssues 的 owg- 文档照常能读，成员 report done 照旧进收件箱并叫醒负责人", async () => {
  const qh = await createQueueHarness(STARTED_ISSUE);
  const { server } = await bootQueue(qh);
  const { groupId } = await startGroup(server);
  const current = qh.core.readDoc(`owg-${groupId}`).value;
  const legacy = Object.fromEntries(Object.entries(typeof current === "object" && current !== null ? current : {})
    .filter(([key]) => key !== "issueQueue" && key !== "completedIssues"));
  qh.core.writeDocDirect(`owg-${groupId}`, legacy);
  await addMember(qh, MEMBER, groupId);

  okJson(await call(server, "GET", `/work-groups/${groupId}`), "workGroups.get on legacy owg-");
  okJson(await report(server, groupId, MEMBER, 1, donePayload("1098")), "member report done on legacy owg-");

  expect(entrySeqs(inboxEntries(qh, groupId))).toEqual([1]);
  expect(qh.core.sendsTo(LEAD)).toHaveLength(1);
  expect(queueState(qh, groupId).issueNumber).toBe(STARTED_ISSUE);
});
