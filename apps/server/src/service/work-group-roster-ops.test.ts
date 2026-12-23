// 起组、查组、解散：工作组的状态只在主控机 herdr-core 的文档里，后台换空数据目录重启也能原样读回。
import { afterEach, expect, it } from "vitest";
import {
  ISSUE, OWNER, PROJECT, closeMemoryWorkGroups, doneReport, joinGroup, memoryCore, output, rosterOf, sendReport, startMemoryWorkGroups,
} from "../testing/work-group-memory-service-test-fixture.ts";

afterEach(closeMemoryWorkGroups);

const MEMBER = "m2:t5";
const DOC_NAME = /^[a-z0-9_-]{1,32}$/u;
const CHANGED_ROLES_TOML = '[roles.worker]\nmodel = "gemini-helium-low"\n';

it("起组：组号是 wg-<工单号>-<6 位>、每次不同，锁定当时的配置版本，写入 owg- / oin- 文档，文档名都不超过 32 字符", async () => {
  const core = await memoryCore();
  const wg = await startMemoryWorkGroups(core);
  const input = { projectId: PROJECT, issueNumber: ISSUE, leadTerminalId: "m1:t1" };
  const first = output(await wg.service.startWorkGroup(OWNER, input));
  const second = output(await wg.service.startWorkGroup(OWNER, input));

  expect(first.groupId).toMatch(/^wg-123456-[a-z0-9]{6}$/u);
  expect(second.groupId).toMatch(/^wg-123456-[a-z0-9]{6}$/u);
  expect(second.groupId).not.toBe(first.groupId);
  expect(first.configVersion).toBe(wg.orchestration.version);
  expect(rosterOf(core, first.groupId)).toMatchObject({
    groupId: first.groupId, projectId: PROJECT, issueNumber: ISSUE, leadTerminalId: "m1:t1", configVersion: wg.orchestration.version,
  });
  expect(core.readDoc(`oin-${first.groupId}`).value).toEqual({ groupId: first.groupId, entries: [] });
  const written = [...new Set(core.docSets.map((rec) => rec.name))];
  expect(written).toEqual(expect.arrayContaining([`owg-${first.groupId}`, `oin-${first.groupId}`]));
  expect(written.filter((name) => !DOC_NAME.test(name))).toEqual([]);
});

it("换空数据目录重启、又改过角色表：list / get 照样读出这个组、成员和收件箱，配置版本仍是起组那一刻的", async () => {
  const core = await memoryCore();
  const before = await startMemoryWorkGroups(core);
  const { groupId } = output(await before.service.startWorkGroup(OWNER, { projectId: PROJECT, issueNumber: ISSUE, leadTerminalId: "m1:t1" }));
  await joinGroup(core, MEMBER, groupId);
  output(await sendReport(before, groupId, MEMBER, 1, doneReport("5")));
  await before.close();

  const after = await startMemoryWorkGroups(core, { toml: CHANGED_ROLES_TOML });
  expect(after.orchestration.version, "改过角色表后当前配置版本应变化").not.toBe(before.orchestration.version);
  const listed = output(await after.service.listWorkGroups(OWNER)).workGroups;
  expect(listed.map((g) => g.groupId)).toEqual([groupId]);
  const got = output(await after.service.getWorkGroup(OWNER, { groupId }));
  expect(JSON.stringify(got), "返回里不该混进现在的配置版本").not.toContain(after.orchestration.version);
  expect(got.workGroup).toMatchObject({ groupId, projectId: PROJECT, configVersion: before.orchestration.version });
  expect(got.workGroup.members.map((m) => ({ address: m.address, delivered: m.deliveredReportSeq }))).toEqual([{ address: "box2/t5", delivered: 1 }]);
  expect(got.inbox.map((entry) => entry.seq)).toEqual([1]);
});

it("解散：收掉成员终端，只释放本组成员的名额，owg- / oin- 以 null 写掉，列表里不再有这个组", async () => {
  const core = await memoryCore("m1:t9");
  const wg = await startMemoryWorkGroups(core);
  const { groupId } = output(await wg.service.startWorkGroup(OWNER, { projectId: PROJECT, issueNumber: ISSUE, leadTerminalId: "m1:t1" }));
  await joinGroup(core, MEMBER, groupId);
  await joinGroup(core, "m1:t6", groupId, "reviewer");
  output(await sendReport(wg, groupId, MEMBER, 1, doneReport("8")));
  output(await sendReport(wg, groupId, "m1:t6", 1, doneReport("9")));
  const scope = `project:${PROJECT}`;
  for (const holder of [MEMBER, "m1:t6", "m1:t9"]) output(await wg.service.acquireSlot(OWNER, { scope, holder, limit: 3 }));

  output(await wg.service.disbandWorkGroup(OWNER, { groupId, force: false }));

  expect([...core.kills, ...core.removes]).toEqual(expect.arrayContaining(["box2/t5", "t6"]));
  for (const name of [`owg-${groupId}`, `oin-${groupId}`]) {
    expect(core.docSets.some((rec) => rec.name === name && rec.outcome === "ok" && rec.value === null), `${name} 以 null 写入`).toBe(true);
    expect(core.readDoc(name).value).toBeNull();
  }
  const slots = output(await wg.service.listSlots(OWNER)).slots;
  expect(slots.map((s) => ({ scope: s.scope, holders: s.holders.map((h) => h.holder) }))).toEqual([{ scope, holders: ["m1:t9"] }]);
  expect(output(await wg.service.listWorkGroups(OWNER)).workGroups).toEqual([]);
});
