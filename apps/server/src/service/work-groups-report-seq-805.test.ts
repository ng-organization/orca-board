// 验收测试：#805（#746 M1b-2）标准 4——终端上报标签（orca.report / orca.report.seq / orca.report.ref）序号对账：
// 收到初始快照、断线重连快照或实时事件时，seq > deliveredReportSeq 就幂等补写 oin-、推进序号并叫醒负责人；旧序号与重复序号跳过。
import { afterEach, expect, it, vi } from "vitest";
import {
  LEAD, SETTLE, addMember, boot, createHarness, deliveredSeq, donePayload, inboxEntries, okJson, report,
  runCleanups, startGroup, type Harness,
} from "./work-groups-805-test-fixture.ts";

afterEach(runCleanups);

const MEMBER = "m2:t41";
const OTHER = "m1:t42";
const REF = "https://example.com/org/repo/pull/41";
const REF_OTHER = "https://example.com/org/repo/issues/42#issuecomment-1";

function reportLabels(seq: string, kind = "done", ref = REF): Readonly<Record<string, string>> {
  return { "orca.report": kind, "orca.report.seq": seq, "orca.report.ref": ref };
}

function recoveredEntries(h: Harness, groupId: string): ReturnType<typeof inboxEntries> {
  return inboxEntries(h, groupId).filter((entry) => entry["recoveredFromLabel"] === true);
}

/** 等对账结果：成员序号、收件箱总条数、补送条数与叫醒负责人的次数同时到位。 */
async function expectReconciled(
  h: Harness, groupId: string, memberId: string,
  want: { readonly delivered: number; readonly entries: number; readonly recovered: number; readonly wakeups: number },
): Promise<void> {
  await vi.waitFor(() => {
    expect({
      delivered: deliveredSeq(h, groupId, memberId), entries: inboxEntries(h, groupId).length,
      recovered: recoveredEntries(h, groupId).length, wakeups: h.core.sendsTo(LEAD).length,
    }).toEqual(want);
  }, SETTLE);
}

it("#805 标准4：断线期间贴的上报标签在重连快照里被发现，补写一条 recoveredFromLabel 摘要（带 orca.report.ref）、推进序号并叫醒负责人", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  const { groupId } = await startGroup(server);
  await addMember(h, MEMBER, groupId);
  okJson(await report(server, groupId, MEMBER, 1, donePayload("1")), "report seq 1");
  await expectReconciled(h, groupId, MEMBER, { delivered: 1, entries: 1, recovered: 0, wakeups: 1 });

  await h.core.setRemoteState("unreachable");
  await h.core.setLabels(MEMBER, reportLabels("2"));
  await h.core.setRemoteState("connected");
  await expectReconciled(h, groupId, MEMBER, { delivered: 2, entries: 2, recovered: 1, wakeups: 2 });
  const recovered = recoveredEntries(h, groupId)[0];
  expect({ seq: recovered?.["seq"], kind: recovered?.["kind"] }).toEqual({ seq: 2, kind: "done" });
  expect(JSON.stringify(recovered?.["links"]), "补送条目带 orca.report.ref 链接").toContain(REF);
});

it("#805 标准4：重复或旧序号（seq <= deliveredReportSeq）幂等跳过，不重复入箱、不重复叫醒；实时 labels 事件同样对账", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  const { groupId } = await startGroup(server);
  await addMember(h, MEMBER, groupId);
  await addMember(h, OTHER, groupId, "reviewer");
  for (const seq of [1, 2, 3]) okJson(await report(server, groupId, MEMBER, seq, donePayload(String(seq))), `report seq ${String(seq)}`);
  okJson(await report(server, groupId, OTHER, 1, donePayload("o1")), "report other seq 1");

  await h.core.setLabels(MEMBER, reportLabels("3"));
  await h.core.setLabels(MEMBER, reportLabels("2"));
  await h.core.snapshot("reconnect");
  await h.core.setLabels(OTHER, reportLabels("2", "stuck", REF_OTHER));
  await expectReconciled(h, groupId, OTHER, { delivered: 2, entries: 5, recovered: 1, wakeups: 5 });
  expect(deliveredSeq(h, groupId, MEMBER)).toBe(3);

  await h.core.setLabels(MEMBER, reportLabels("4", "decide"));
  await expectReconciled(h, groupId, MEMBER, { delivered: 4, entries: 6, recovered: 2, wakeups: 6 });
  await h.core.snapshot("reconnect");
  await h.core.setLabels(OTHER, reportLabels("3", "stuck", REF_OTHER));
  await expectReconciled(h, groupId, OTHER, { delivered: 3, entries: 7, recovered: 3, wakeups: 7 });
});

it("#805 标准4：后台重启（空数据目录）后的初始快照同样对账，停机期间贴的标签不丢", async () => {
  const h = await createHarness();
  const first = await boot(h);
  const { groupId } = await startGroup(first.server);
  await addMember(h, MEMBER, groupId);
  okJson(await report(first.server, groupId, MEMBER, 1, donePayload("1")), "report seq 1");
  await first.server.stop();
  h.core.detach();
  await h.core.setLabels(MEMBER, reportLabels("2"));

  await boot(h);
  await expectReconciled(h, groupId, MEMBER, { delivered: 2, entries: 2, recovered: 1, wakeups: 2 });
  expect(recoveredEntries(h, groupId)[0]?.["seq"]).toBe(2);
});

it("#805 标准4：group 不是 wg- 组号、seq 不是正整数、orca.report 不是 done|decide|stuck 的标签一律不补送", async () => {
  const h = await createHarness();
  const { server } = await boot(h);
  const { groupId } = await startGroup(server);
  await addMember(h, MEMBER, groupId);
  okJson(await report(server, groupId, MEMBER, 1, donePayload("1")), "report seq 1");
  await h.core.addTerminal("m1:t43", { group: "side", "orca.role": "worker", ...reportLabels("9") });
  await h.core.addTerminal("m1:t44", { group: "wg-123456-ABCDEF", "orca.role": "worker", ...reportLabels("9") });
  for (const seq of ["0", "-3", "1.5", "abc", ""]) await h.core.setLabels(MEMBER, reportLabels(seq));
  await h.core.setLabels(MEMBER, reportLabels("7", "progress"));

  await h.core.setLabels(MEMBER, reportLabels("2"));
  await expectReconciled(h, groupId, MEMBER, { delivered: 2, entries: 2, recovered: 1, wakeups: 2 });
  expect(h.core.docSets.filter((rec) => /side|ABCDEF/u.test(rec.name))).toEqual([]);
});
