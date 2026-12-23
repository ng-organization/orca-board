// 看板跟不跟得上「整组做完」的两条偏门路：后台重启后从快照里的标签接着收尾；加单写进了名册、贴标签却失败。
import {
  WorkGroupDocGroupIdSchema, WorkGroupRosterDocSchema, workGroupInboxDocName, type WorkGroupInboxEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import {
  GROUP, MIN, NOW, SceneCore, agentOf, bootSceneServices, iso, leadTerminal, memberTerminal, plantGroup, rosterDoc, stopScenes,
} from "./board-activity-1124-test-fixture.ts";

afterEach(stopScenes);

const SETTLE = { timeout: 2_000, interval: 20 } as const;
const IDLE_SINCE = NOW - 30 * MIN;
const DONE_IDLE = { kind: "done_idle", since: iso(IDLE_SINCE) };
const LAST_DONE: WorkGroupInboxEntry = {
  id: "t1#1", seq: 1, time: iso(IDLE_SINCE), from: "m1:t1", role: "lead", kind: "done", summary: "done #102", links: [], read: false,
};

/** 队列已空、收件箱里有正式那句的组；负责人 t1，组员 t2 闲了 30 分钟。 */
async function bootEmptyQueue(leadLabels: Readonly<Record<string, string>>, patch: Partial<WorkGroupRosterDoc>) {
  const lead = leadTerminal();
  const core = new SceneCore([
    { ...lead, labels: { ...lead.labels, ...leadLabels } },
    { ...memberTerminal("t2", "wk-beta", { state: "idle", app: "claude-code" }), status_ms: IDLE_SINCE },
  ]);
  const setTerminalLabels = vi.fn<NonNullable<typeof core.client.setTerminalLabels>>().mockRejectedValue(new Error("label boom"));
  Object.assign(core.client, { setTerminalLabels });
  vi.spyOn(core.base.dispatch, "sendToTerminal").mockImplementation(async () => {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    return { turn: 1 };
  });
  const services = await bootSceneServices(core, {
    reportLabelWakeDelayMs: 0,
    beforeStart: (version) => {
      plantGroup(core, version, ["t2"], []);
      core.base.writeDocDirect(`owg-${GROUP}`, { ...rosterDoc(version, ["t2"]), issueNumber: 102, completedIssues: [102], ...patch });
      core.base.writeDocDirect(workGroupInboxDocName(GROUP), { groupId: GROUP, entries: [LAST_DONE] });
    },
  });
  return {
    workGroupService: services.workGroupService, setTerminalLabels,
    readRoster: () => WorkGroupRosterDocSchema.parse(core.base.readDoc(`owg-${GROUP}`).value),
    memberAnomaly: () => agentOf(services.boardService, "t2")["anomaly"] ?? null,
  };
}

it("看板：重启前正式那句已收下、换单没收尾，重启后照快照里的标签收尾，组员不再标「做完了闲着」", async () => {
  const scene = await bootEmptyQueue(
    { "orca.report": "done", "orca.report.seq": "1" },
    { pendingQueueAdvance: { from: "m1:t1", seq: 1, completedIssue: 102, nextIssue: null, remainingIssues: [] } },
  );
  await vi.waitFor(() => { expect(scene.readRoster().pendingQueueAdvance).toBeUndefined(); }, SETTLE);
  await vi.waitFor(() => { expect(scene.memberAnomaly()).toBeNull(); }, SETTLE);
});

it("看板：加单写进了名册、给负责人贴标签失败，组照样变回没完成", async () => {
  const scene = await bootEmptyQueue({}, {});
  await vi.waitFor(() => { expect(scene.memberAnomaly()).toBeNull(); }, SETTLE);

  const outcome = await scene.workGroupService.setWorkGroupQueue(
    { kind: "owner" }, { groupId: WorkGroupDocGroupIdSchema.parse(GROUP), issues: [103] },
  );
  expect(outcome).toMatchObject({ ok: false });
  expect(scene.setTerminalLabels).toHaveBeenCalled();
  expect(scene.readRoster().issueQueue).toEqual([103]);
  await vi.waitFor(() => { expect(scene.memberAnomaly()).toEqual(DONE_IDLE); }, SETTLE);
});
