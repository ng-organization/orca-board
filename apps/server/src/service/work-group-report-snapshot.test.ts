// 重连快照里有好几个终端都贴着上报标签：占位一次写齐，叫醒各自在后台等，后台关了就停掉。
import { ProjectIdSchema, WorkGroupDocGroupIdSchema, WorkGroupInboxDocSchema, workGroupInboxDocName, workGroupRosterDocName } from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createBoardService } from "./board-service.ts";
import { createBoardEventBus } from "./event-bus.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import { reconcileWorkGroupSnapshot } from "./work-group-reconcile.ts";

const GROUP_ID = WorkGroupDocGroupIdSchema.parse("wg-101-snapsh");
const LEAD = "m1:t1";
const NOW = "2026-12-22T00:00:00.000Z";
const WAKE_DELAY_MS = 60_000;
const tearDowns: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  while (tearDowns.length > 0) await tearDowns.pop()?.();
  vi.useRealTimers();
});

/** 两个组员都贴着「卡住」的标签，后台刚连上、拿到第一份快照。 */
async function snapshotWithTwoLabels(closeSignal: AbortSignal) {
  vi.useFakeTimers();
  const core = new FakeWorkGroupCore("/tmp/work-label-snapshot");
  await core.addTerminal(LEAD);
  for (const id of ["m1:t5", "m1:t6"]) {
    await core.addTerminal(id, { group: GROUP_ID, "orca.role": "worker", "orca.report": "stuck", "orca.report.seq": "1" });
  }
  core.writeDocDirect(workGroupRosterDocName(GROUP_ID), {
    groupId: GROUP_ID, projectId: ProjectIdSchema.parse("repo:abcdef0123456789"), issueNumber: 101, leadTerminalId: LEAD,
    configVersion: "a".repeat(64), createdAt: NOW, members: [], worktrees: [],
  });
  core.writeDocDirect(workGroupInboxDocName(GROUP_ID), { groupId: GROUP_ID, entries: [] });
  const logger = createNoopLogger();
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const boardService = createBoardService({
    herdrClient: core.client,
    projectResolver: {
      resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }),
      lookupRemoteRepo: () => Promise.resolve(null),
      clearCache: () => undefined,
    },
    store, eventBus: createBoardEventBus({ store, retentionMaxEvents: 100, retentionMaxHours: 1 }), logger,
    activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  tearDowns.push(() => { store.close(); }, () => boardService.stop());
  const { terminals } = await core.client.listTerminals(true);
  await reconcileWorkGroupSnapshot({
    herdrClient: core.client, herdrDispatch: core.dispatch, boardService, store, logger,
    cleanupTracker: new WorkGroupCleanupTracker({ herdrClient: core.client, herdrDispatch: core.dispatch, logger }),
    activePendingSlotHolders: new Set(), activeSpawningAgentIds: new Set(), now: () => new Date(NOW), onReportAdvanced: () => undefined,
    reportLabelWakeDelayMs: WAKE_DELAY_MS, closeSignal,
  }, { source: "reconnect", seq: 2, terminals, machines: [] });
  return core;
}

function placeholders(core: FakeWorkGroupCore): string[] {
  const inbox = WorkGroupInboxDocSchema.parse(core.readDoc(workGroupInboxDocName(GROUP_ID)).value);
  return inbox.entries.filter((entry) => entry.recoveredFromLabel === true).map((entry) => entry.from);
}

it("第二个终端的占位不等第一个叫醒就写进去；到点各叫一次", async () => {
  const core = await snapshotWithTwoLabels(new AbortController().signal);
  expect(placeholders(core)).toEqual(["m1:t5", "m1:t6"]);
  expect(core.sendsTo(LEAD)).toEqual([]);

  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS);
  expect(core.sendsTo(LEAD)).toHaveLength(2);
});

it("等的时候后台关了：到点也不叫醒", async () => {
  const closing = new AbortController();
  const core = await snapshotWithTwoLabels(closing.signal);
  closing.abort();
  await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS * 2);
  expect(core.sendsTo(LEAD)).toEqual([]);
});
