// 对账：终端上贴的上报标签（orca.report / .seq / .ref）比已送达的新，就补一条进收件箱、推进序号并叫醒负责人。
// 三条来路都要管：后台启动时的初始快照、断线重连的快照、实时的标签事件。
import type { WorkGroupDocGroupId } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import type { FakeWorkGroupCore } from "../testing/work-group-core-test-fixture.ts";
import {
  LEAD, SETTLE, closeMemoryWorkGroups, deliveredSeq, doneReport, inboxOf, joinGroup, memoryCore, output, sendReport, startGroup, startMemoryWorkGroups,
} from "../testing/work-group-memory-service-test-fixture.ts";

afterEach(closeMemoryWorkGroups);

const MEMBER = "m2:t41";
const OTHER = "m1:t42";
const REF = "https://example.com/org/repo/pull/41";
const REF_OTHER = "https://example.com/org/repo/issues/42#issuecomment-1";

function reportLabels(seq: string, kind = "done", ref = REF): Readonly<Record<string, string>> {
  return { "orca.report": kind, "orca.report.seq": seq, "orca.report.ref": ref };
}

/** 等对完账：成员序号、收件箱总条数、补进来的条数和叫醒负责人的次数同时到位。 */
async function expectReconciled(
  core: FakeWorkGroupCore, groupId: WorkGroupDocGroupId, member: string,
  want: { readonly delivered: number; readonly entries: number; readonly recovered: number; readonly wakeups: number },
): Promise<void> {
  await vi.waitFor(() => {
    const entries = inboxOf(core, groupId);
    expect({
      delivered: deliveredSeq(core, groupId, member), entries: entries.length,
      recovered: entries.filter((entry) => entry.recoveredFromLabel === true).length, wakeups: core.sendsTo(LEAD).length,
    }).toEqual(want);
  }, SETTLE);
}

it("断线期间贴的上报标签，重连快照里补一条带 orca.report.ref 链接的条目，推进序号并叫醒负责人", async () => {
  const core = await memoryCore();
  const wg = await startMemoryWorkGroups(core);
  const groupId = await startGroup(wg);
  await joinGroup(core, MEMBER, groupId);
  output(await sendReport(wg, groupId, MEMBER, 1, doneReport("1")));

  await core.setRemoteState("unreachable");
  await core.setLabels(MEMBER, reportLabels("2"));
  await core.setRemoteState("connected");

  await expectReconciled(core, groupId, MEMBER, { delivered: 2, entries: 2, recovered: 1, wakeups: 2 });
  expect(inboxOf(core, groupId)[1]).toMatchObject({ seq: 2, kind: "done", from: MEMBER, links: [REF], recoveredFromLabel: true });
});

it("后台停着时贴的上报标签，换空数据目录重启后从初始快照补回来", async () => {
  const core = await memoryCore();
  const before = await startMemoryWorkGroups(core);
  const groupId = await startGroup(before);
  await joinGroup(core, MEMBER, groupId);
  output(await sendReport(before, groupId, MEMBER, 1, doneReport("1")));
  await before.close();
  await core.setLabels(MEMBER, reportLabels("2"));

  await startMemoryWorkGroups(core);
  await expectReconciled(core, groupId, MEMBER, { delivered: 2, entries: 2, recovered: 1, wakeups: 2 });
  expect(inboxOf(core, groupId)[1]).toMatchObject({ seq: 2, recoveredFromLabel: true });
});

it("实时贴的标签也对账；序号重复或比已送达的旧就跳过，不重复入箱、不重复叫醒", async () => {
  const core = await memoryCore();
  // 本条有三次只靠标签的叫醒，默认每次等 700ms。
  const wg = await startMemoryWorkGroups(core, { reportLabelWakeDelayMs: 10 });
  const groupId = await startGroup(wg);
  await joinGroup(core, MEMBER, groupId);
  await joinGroup(core, OTHER, groupId, "reviewer");
  for (const seq of [1, 2, 3]) output(await sendReport(wg, groupId, MEMBER, seq, doneReport(String(seq))));
  output(await sendReport(wg, groupId, OTHER, 1, doneReport("o1")));

  await core.setLabels(MEMBER, reportLabels("3"));
  await core.setLabels(MEMBER, reportLabels("2"));
  await core.snapshot("reconnect");
  await core.setLabels(OTHER, reportLabels("2", "stuck", REF_OTHER));
  await expectReconciled(core, groupId, OTHER, { delivered: 2, entries: 5, recovered: 1, wakeups: 5 });
  expect(deliveredSeq(core, groupId, MEMBER)).toBe(3);

  await core.setLabels(MEMBER, reportLabels("4", "decide"));
  await expectReconciled(core, groupId, MEMBER, { delivered: 4, entries: 6, recovered: 2, wakeups: 6 });
  await core.snapshot("reconnect");
  await core.setLabels(OTHER, reportLabels("3", "stuck", REF_OTHER));
  await expectReconciled(core, groupId, OTHER, { delivered: 3, entries: 7, recovered: 3, wakeups: 7 });
});

it("group 不是 wg- 组号、序号不是正整数、上报种类不是 done / decide / stuck 的标签一律不补", async () => {
  const core = await memoryCore();
  const wg = await startMemoryWorkGroups(core);
  const groupId = await startGroup(wg);
  await joinGroup(core, MEMBER, groupId);
  output(await sendReport(wg, groupId, MEMBER, 1, doneReport("1")));
  await core.addTerminal("m1:t43", { group: "side", "orca.role": "worker", ...reportLabels("9") });
  await core.addTerminal("m1:t44", { group: "wg-123456-ABCDEF", "orca.role": "worker", ...reportLabels("9") });
  for (const seq of ["0", "-3", "1.5", "abc", ""]) await core.setLabels(MEMBER, reportLabels(seq));
  await core.setLabels(MEMBER, reportLabels("7", "progress"));

  await core.setLabels(MEMBER, reportLabels("2"));
  await expectReconciled(core, groupId, MEMBER, { delivered: 2, entries: 2, recovered: 1, wakeups: 2 });
  expect(core.docSets.filter((rec) => /side|ABCDEF/u.test(rec.name))).toEqual([]);
});

it("一个终端对账出错只记告警，快照里其余终端照样对账；没接凭证服务、标签没带链接也一样入箱", async () => {
  const core = await memoryCore();
  const wg = await startMemoryWorkGroups(core, { withoutAuth: true });
  const groupId = await startGroup(wg);
  const terminal = (address: string, group: string): HerdrTerminal => ({
    address, parent: null, labels: { group, "orca.role": "worker", "orca.report": "done", "orca.report.seq": "1" },
    argv: [], cwd: "/", state: "live", created_ms: 0, title: address, turn: 0, reported: false,
  });
  const getDoc = core.client.getDoc?.bind(core.client);
  vi.spyOn(core.client, "getDoc").mockImplementation((params) => {
    if (params.name === "owg-wg-805-badbad" || getDoc === undefined) return Promise.reject(new Error("single terminal failure"));
    return getDoc(params);
  });

  await wg.service.handleHerdrSnapshot({
    source: "reconnect", seq: 2, terminals: [terminal("bad/t0", "wg-805-badbad"), terminal("t2", groupId)], machines: [],
  });

  expect(wg.warnings).toContain("work_group_snapshot_terminal_reconcile_failed");
  expect(inboxOf(core, groupId).map(({ from, links }) => ({ from, links }))).toEqual([{ from: "m1:t2", links: [] }]);
});
