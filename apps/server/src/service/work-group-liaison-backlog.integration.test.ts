// 对接晚上线时补什么、不补什么、按什么次序补。
import {
  WorkGroupDocGroupIdSchema, workGroupInboxDocName, workGroupRosterDocName, type SupervisorNotice,
} from "@orca-board/contract";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { LEAD, runCleanups } from "../testing/work-groups-805-test-fixture.ts";
import { OTHER, WAKE_DELAY_MS, advance, openScene, useSceneClock } from "../testing/work-groups-inbox-read-test-fixture.ts";
import { SupervisorCore, createFakeClock } from "../testing/work-groups-supervisor-core-test-fixture.ts";
import { WorkGroupSupervisor } from "./work-group-supervisor.ts";

const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-101-abc001");
const NOW = "2026-12-23T00:00:00.000Z";

async function scene(entries: readonly object[]) {
  const base = new FakeWorkGroupCore("/tmp/fake-liaison-backlog");
  const clock = createFakeClock();
  const core = new SupervisorCore(base, clock);
  await base.addTerminal("t1", { "orca.role": "lead" });
  base.writeDocDirect("owg-index", { groups: [GROUP_ID] });
  base.writeDocDirect(workGroupRosterDocName(GROUP_ID), {
    groupId: GROUP_ID, projectId: "repo:0123456789abcdef", issueNumber: 101, leadTerminalId: "t1", configVersion: "0".repeat(64), createdAt: NOW, members: [], worktrees: [],
  });
  base.writeDocDirect(workGroupInboxDocName(GROUP_ID), { groupId: GROUP_ID, entries });
  const supervisor = new WorkGroupSupervisor({
    herdrClient: core.client, herdrDispatch: core.dispatch, boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m2" },
    roles: [], aiPrograms: [], accountBindings: [], enablePeriodicPatrol: false, getLocalCoreId: () => null, logger: createNoopLogger(), now: clock.now,
  });
  onTestFinished(() => { supervisor.close(); });
  const waitAll = async (): Promise<readonly SupervisorNotice["kind"][]> => {
    const out = await supervisor.waitAll({ timeoutSeconds: 0.05, includeMainAhead: false, requestedGroupIds: undefined, resolvePermittedGroupIds: () => null });
    return out.notices.map((notice) => notice.kind);
  };
  const liaisonComesOnline = async (): Promise<readonly string[]> => {
    await base.addTerminal("t9", { "orca.role": "liaison" });
    await supervisor.patrol({ includeMainAhead: false });
    return base.sendsTo("t9").map((send) => send.text);
  };
  return { core, clock, supervisor, waitAll, liaisonComesOnline };
}

it("#1480 不是上报的提醒，当时没推成就算了", async () => {
  const { core, clock, supervisor, waitAll, liaisonComesOnline } = await scene([]);
  await core.setStatus("t1", "done");
  clock.advanceMinutes(30);
  await supervisor.patrol({ includeMainAhead: false });
  expect(await liaisonComesOnline()).toEqual([]);
  expect(await waitAll(), "前提：那条提醒确实产生过").toContain("lead_stalled");
});

it("#1480 wait-all 拿走过的占位（它一直算未读），对接上线后不补推", async () => {
  const placeholder = { id: "t5#1", seq: 1, time: NOW, from: "t5", role: "worker", kind: "done", summary: "late report", links: [], read: false, recoveredFromLabel: true };
  const { waitAll, liaisonComesOnline } = await scene([placeholder]);
  expect(await waitAll(), "前提：对接不在时 wait-all 拿到了").toContain("report");
  expect((await liaisonComesOnline()).filter((text) => text.includes("late report"))).toEqual([]);
});

afterEach(async () => { await runCleanups(); vi.useRealTimers(); });

it("#1480 占位叫负责人失败后又看到一次标签、重新在等正式那句：欠着的不丢，对接上线后补 1 次", async () => {
  useSceneClock();
  const late = await openScene(false);
  late.sends.refuse(LEAD, "report");
  late.sends.refuse(LEAD, "Recovered");
  await late.labelArrives(OTHER, 1);
  await advance(WAKE_DELAY_MS);
  await late.patrol(3);
  await late.labelArrives(OTHER, 1);
  await late.patrol(3);
  await late.liaisonComesOnline();
  await late.patrol(1);
  expect(late.heardByLiaison(), "还在等正式那句，这一轮不推").toEqual([]);
  await advance(WAKE_DELAY_MS);
  await late.patrol(4);
  expect(late.heardByLiaison()).toHaveLength(1);
});

it("#1480 对接不在时占位换成了正式那句：上线后只收到正式那 1 句", async () => {
  useSceneClock();
  const late = await openScene(false);
  await late.labelArrives(OTHER, 1);
  await advance(WAKE_DELAY_MS);
  await late.patrol(3);
  await late.report(OTHER, 1, "work-formal");
  await late.patrol(3);
  await late.liaisonComesOnline();
  await late.patrol(3);
  expect(late.heardByLiaison()).toEqual([expect.stringContaining("work-formal")]);
});

it("#1480 两个组各积了一条，上线后按上报的先后推，不按组的次序", async () => {
  const report = (summary: string, time: string) => ({ id: "t5#1", seq: 1, time, from: "t5", role: "worker", kind: "done", summary, links: [], read: false });
  const { core, liaisonComesOnline } = await scene([report("second report", "2026-12-23T00:00:02.000Z")]);
  const other = WorkGroupDocGroupIdSchema.parse("wg-102-abc002");
  core.base.writeDocDirect("owg-index", { groups: [GROUP_ID, other] });
  core.base.writeDocDirect(workGroupRosterDocName(other), {
    groupId: other, projectId: "repo:0123456789abcdef", issueNumber: 102, leadTerminalId: "t1", configVersion: "0".repeat(64), createdAt: NOW, members: [], worktrees: [],
  });
  core.base.writeDocDirect(workGroupInboxDocName(other), { groupId: other, entries: [report("first report", "2026-12-23T00:00:01.000Z")] });
  const heard = (await liaisonComesOnline()).filter((text) => text.includes("] report ["));
  expect(heard).toEqual([expect.stringContaining("first report"), expect.stringContaining("second report")]);
});
