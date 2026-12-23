// #1196：watchdog.status 的数据来源——没起定时器报没在跑，没扫过是 null，覆盖数是最近一轮真正看过的终端数，扫描失败不算扫过。
import { ProjectIdSchema, workGroupRosterDocName } from "@orca-board/contract";
import { expect, it } from "vitest";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { WorkGroupSupervisor } from "./work-group-supervisor.ts";

const GROUP = "wg-1196-groupa";
const FIRST = Date.UTC(2026, 11, 22, 8, 0, 0);
const noop = (): undefined => undefined;

function createSupervisor(core: FakeWorkGroupCore, clock: { nowMs: number }, enablePeriodicPatrol: boolean): WorkGroupSupervisor {
  return new WorkGroupSupervisor({
    herdrClient: core.client, herdrDispatch: core.dispatch,
    boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m2" },
    roles: [], aiPrograms: [], accountBindings: [], enablePeriodicPatrol, getLocalCoreId: () => null,
    logger: { debug: noop, info: noop, warn: noop, error: noop, operation: noop, usage: noop, registerRemoteMachines: noop, getDroppedCount: () => 0 },
    now: () => new Date(clock.nowMs),
  });
}

it("覆盖数只数看过的负责人终端，不拿整机终端数充数；扫描失败时最近扫描时间不变", async () => {
  const core = new FakeWorkGroupCore("/tmp/fake-supervisor-status");
  await core.addTerminal("t1", { "orca.role": "lead" });
  await core.addTerminal("t2", {});
  await core.addTerminal("t3", {});
  core.writeDocDirect("owg-index", { groups: [GROUP] });
  core.writeDocDirect(workGroupRosterDocName(GROUP), {
    groupId: GROUP, projectId: ProjectIdSchema.parse("repo:0123456789abcdef"), issueNumber: 1196, issueQueue: [1196], completedIssues: [],
    leadTerminalId: "t1", configVersion: "a".repeat(64), createdAt: "2026-12-22T07:00:00.000Z",
    members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
  });
  const clock = { nowMs: FIRST };
  const supervisor = createSupervisor(core, clock, false);
  try {
    expect(supervisor.readStatus()).toEqual({ running: false, lastScanAt: null, monitoredTerminalCount: 0, stallMinutes: 20 });
    await supervisor.patrol({ includeMainAhead: false });
    const scanned = { running: false, lastScanAt: new Date(FIRST).toISOString(), monitoredTerminalCount: 1, stallMinutes: 20 };
    expect(supervisor.readStatus()).toEqual(scanned);

    clock.nowMs = FIRST + 60_000;
    core.client.listTerminals = () => Promise.reject(new Error("core offline"));
    await supervisor.patrol({ includeMainAhead: false });
    expect(supervisor.readStatus()).toEqual(scanned);
  } finally {
    supervisor.close();
  }
});

it("定时器起着就报在跑，关掉就报没在跑", () => {
  const supervisor = createSupervisor(new FakeWorkGroupCore("/tmp/fake-supervisor-status"), { nowMs: FIRST }, true);
  expect(supervisor.readStatus().running).toBe(true);
  supervisor.close();
  expect(supervisor.readStatus().running).toBe(false);
});
