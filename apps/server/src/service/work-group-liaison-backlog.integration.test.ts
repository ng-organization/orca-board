// 对接晚上线时哪些不补推：只有上报会补；wait-all 拿走过的不再补。
import {
  WorkGroupDocGroupIdSchema, workGroupInboxDocName, workGroupRosterDocName, type SupervisorNotice,
} from "@orca-board/contract";
import { expect, it, onTestFinished } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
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
