// 真的走一遍「报做完」和「加单」，看板要自己跟上，不靠重连或别的终端退出来补刷新。
// 报完最后一张有三种走法：直接报；标签先到、正式那句后补；报到一半失败、由标签接着收尾。
import { setImmediate as nextLoopTurn } from "node:timers/promises";
import {
  WorkGroupDocGroupIdSchema, WorkGroupInboxDocSchema, WorkGroupRosterDocSchema, workGroupInboxDocName,
  type WorkGroupInboxEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import {
  GROUP, MIN, NOW, SceneCore, agentOf, bootSceneServices, iso, leadTerminal, memberTerminal, plantGroup, rosterDoc, stopScenes,
} from "./board-activity-1124-test-fixture.ts";

afterEach(stopScenes);

const SETTLE = { timeout: 2_000, interval: 20 } as const;
const OWNER = { kind: "owner" } as const;
const GROUP_ID = WorkGroupDocGroupIdSchema.parse(GROUP);
const IDLE_SINCE = NOW - 30 * MIN;
const DONE_IDLE = { kind: "done_idle", since: iso(IDLE_SINCE) };
const LAST_DONE_LABELS = { "orca.report": "done", "orca.report.seq": "2" };

const FIRST_DONE: WorkGroupInboxEntry = {
  id: "t1#1", seq: 1, time: iso(IDLE_SINCE), from: "m1:t1", role: "lead", kind: "done", summary: "done #101", links: [], read: false,
};

type QueueFields = Pick<WorkGroupRosterDoc, "issueNumber" | "issueQueue" | "completedIssues">;
const LAST_IN_PROGRESS: QueueFields = { issueNumber: 102, issueQueue: [102], completedIssues: [101] };
const ALL_DONE: QueueFields = { issueNumber: 101, issueQueue: [], completedIssues: [101] };

/** 起看板和工作组服务：负责人 t1 报过 #101，组员 t2 闲了 30 分钟；给负责人发话隔一轮事件循环才回来（真的要一个来回），发话前触发的刷新这时已经读完。 */
async function bootGroup(queue: QueueFields) {
  const core = new SceneCore([
    leadTerminal(),
    { ...memberTerminal("t2", "wk-alpha", { state: "idle", app: "claude-code" }), status_ms: IDLE_SINCE },
  ]);
  const setTerminalLabels: NonNullable<typeof core.client.setTerminalLabels> = (params) =>
    core.setLabels(params.terminal, params.labels);
  Object.assign(core.client, { setTerminalLabels });
  const send = vi.spyOn(core.base.dispatch, "sendToTerminal").mockImplementation(async () => {
    await nextLoopTurn();
    return { turn: 1 };
  });
  const { boardService, workGroupService } = await bootSceneServices(core, {
    reportLabelWakeDelayMs: 0,
    beforeStart: (version) => {
      plantGroup(core, version, ["t2"], []);
      const roster = rosterDoc(version, ["t2"]);
      const lead = { terminalId: "m1:t1", address: "t1", role: "lead", deliveredReportSeq: 1 };
      core.base.writeDocDirect(`owg-${GROUP}`, { ...roster, ...queue, members: [lead, ...roster.members] });
      core.base.writeDocDirect(workGroupInboxDocName(GROUP), { groupId: GROUP, entries: [FIRST_DONE] });
    },
  });
  const readRoster = () => WorkGroupRosterDocSchema.parse(core.base.readDoc(`owg-${GROUP}`).value);
  return {
    core, send, workGroupService, readRoster,
    leadSeq: () => readRoster().members.find((m) => m.address === "t1")?.deliveredReportSeq,
    lastEntry: () => WorkGroupInboxDocSchema.parse(core.base.readDoc(workGroupInboxDocName(GROUP)).value).entries.at(-1),
    memberAnomaly: () => agentOf(boardService, "t2")["anomaly"] ?? null,
    reportLast: () => workGroupService.reportWorkGroup(OWNER, {
      groupId: GROUP_ID, from: "m1:t1", seq: 2,
      report: { kind: "done", summary: "done #102", links: ["https://example.com/pr/2"], evidence: "checks green", issueNumber: 102 },
    }),
  };
}

type Scene = Awaited<ReturnType<typeof bootGroup>>;

/** 最后一张已经正式报完、换单也收了尾：文档没问题，剩下只看看板跟没跟上。 */
async function expectBoardSeesCompleted(scene: Scene): Promise<void> {
  expect(scene.readRoster().issueQueue).toEqual([]);
  expect(scene.readRoster().pendingQueueAdvance).toBeUndefined();
  expect(scene.lastEntry()).toMatchObject({ seq: 2, kind: "done", summary: "done #102" });
  await vi.waitFor(() => { expect(scene.memberAnomaly(), "整组做完了，看板还把组员标成「做完了闲着」").toBeNull(); }, SETTLE);
}

it("看板：负责人直接报完最后一张，换单收尾后组员不再标「做完了闲着」", async () => {
  const scene = await bootGroup(LAST_IN_PROGRESS);
  await vi.waitFor(() => { expect(scene.memberAnomaly()).toEqual(DONE_IDLE); }, SETTLE);

  expect(await scene.reportLast()).toMatchObject({ ok: true });
  await expectBoardSeesCompleted(scene);
});

it("看板：最后一张的标签先到、正式那句后补，换单收尾后组员不再标「做完了闲着」", async () => {
  const scene = await bootGroup(LAST_IN_PROGRESS);
  await scene.core.setLabels("t1", LAST_DONE_LABELS);
  await vi.waitFor(() => { expect(scene.leadSeq()).toBe(2); }, SETTLE);
  expect(scene.lastEntry()).toMatchObject({ seq: 2, recoveredFromLabel: true });
  expect(scene.readRoster().issueQueue).toEqual([102]);
  expect(scene.memberAnomaly()).toEqual(DONE_IDLE);

  expect(await scene.reportLast()).toMatchObject({ ok: true });
  await expectBoardSeesCompleted(scene);
});

it("看板：最后一张报到一半失败、由标签接着收尾，组员不再标「做完了闲着」", async () => {
  const scene = await bootGroup(LAST_IN_PROGRESS);
  scene.send.mockRejectedValueOnce(new Error("send boom"));
  expect(await scene.reportLast()).toMatchObject({ ok: false });
  expect(scene.readRoster().pendingQueueAdvance).toMatchObject({ seq: 2, completedIssue: 102 });
  await vi.waitFor(() => { expect(scene.memberAnomaly()).toEqual(DONE_IDLE); }, SETTLE);

  await scene.core.setLabels("t1", LAST_DONE_LABELS);
  await vi.waitFor(() => { expect(scene.leadSeq()).toBe(2); }, SETTLE);
  await expectBoardSeesCompleted(scene);
});

it("看板：已经算完成的组又加了单，马上变回没完成", async () => {
  const scene = await bootGroup(ALL_DONE);
  await vi.waitFor(() => { expect(scene.memberAnomaly()).toBeNull(); }, SETTLE);

  expect(await scene.workGroupService.setWorkGroupQueue(OWNER, { groupId: GROUP_ID, issues: [103] })).toMatchObject({ ok: true });
  expect(scene.readRoster().issueQueue).toEqual([103]);
  await vi.waitFor(() => { expect(scene.memberAnomaly(), "队列里又有单了，看板还当整组做完了").toEqual(DONE_IDLE); }, SETTLE);
});
