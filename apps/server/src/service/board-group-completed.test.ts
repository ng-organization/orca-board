// 整组算不算做完：队列里还有单、换单没收尾、只有标签补的占位，都不算；队列空了或没排队的组报了做完才算。
// 从外面看两处：看板上组员标不标「做完了闲着」，巡检还盯不盯停住的负责人。
import {
  workGroupInboxDocName,
  type WorkGroupInboxDoc,
  type WorkGroupInboxEntry,
  type WorkGroupPendingQueueAdvance,
  type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { afterEach, expect, it, vi } from "vitest";
import {
  GROUP, MIN, NOW, SceneCore, agentOf, bootScene, iso, leadTerminal, memberTerminal, plantGroup, rosterDoc, stopScenes,
} from "./board-activity-1124-test-fixture.ts";
import { extractCompletedGroupIds } from "./board-activity-tracker.ts";
import { detectStalledLeads } from "./work-group-supervisor-detectors.ts";

afterEach(stopScenes);

const SETTLE = { timeout: 2_000, interval: 20 } as const;
const CONFIG_VERSION = "a".repeat(64);

/** 负责人 t1 报的「做完了」。 */
function leadDone(seq: number, issue: number, patch: Partial<WorkGroupInboxEntry> = {}): WorkGroupInboxEntry {
  return {
    id: `t1#${String(seq)}`, seq, time: iso(NOW - 30 * MIN), from: "m1:t1", role: "lead", kind: "done",
    summary: `done #${String(issue)}`, links: [], read: false, ...patch,
  };
}

/** 合并程序报的「合入了」。 */
function mergeDone(prNumber: number): WorkGroupInboxEntry {
  return {
    id: `merge:${GROUP}#${String(prNumber)}`, seq: 1, time: iso(NOW - 5 * MIN), from: "orca:merge", role: "merge", kind: "done",
    summary: `PR #${String(prNumber)} merged`, links: [], read: false,
  };
}

/** 换单做到一半：单已从队列拿掉，还没收尾。 */
function advancing(seq: number, completedIssue: number, remainingIssues: number[]): WorkGroupPendingQueueAdvance {
  return { from: "m1:t1", seq, completedIssue, nextIssue: remainingIssues[0] ?? null, remainingIssues };
}

interface GroupState {
  readonly queue: number[];
  readonly completedIssues?: number[];
  readonly pending?: WorkGroupPendingQueueAdvance;
  readonly entries: WorkGroupInboxEntry[];
}

interface GroupCase {
  readonly name: string;
  readonly state: GroupState;
}

const FIRST_OF_TWO_DONE: GroupState = { queue: [102], completedIssues: [101], entries: [leadDone(1, 101)] };
const BOTH_DONE: GroupState = { queue: [], completedIssues: [101, 102], entries: [leadDone(1, 101), leadDone(2, 102)] };

function rosterOf(state: GroupState, configVersion = CONFIG_VERSION, members: readonly string[] = []): WorkGroupRosterDoc {
  return {
    ...rosterDoc(configVersion, members),
    issueQueue: state.queue,
    completedIssues: state.completedIssues ?? [],
    ...(state.pending !== undefined ? { pendingQueueAdvance: state.pending } : {}),
  };
}

function inboxOf(state: GroupState): WorkGroupInboxDoc {
  return { groupId: GROUP, entries: state.entries };
}

function completedGroups(state: GroupState): ReadonlySet<string> {
  return extractCompletedGroupIds([rosterOf(state)], new Map([[GROUP, inboxOf(state)]]));
}

const NOT_COMPLETED: readonly GroupCase[] = [
  { name: "排两张，只报完第一张", state: FIRST_OF_TWO_DONE },
  { name: "报完第一张、换单没收尾，队列里还有下一张", state: { ...FIRST_OF_TWO_DONE, pending: advancing(1, 101, [102]) } },
  { name: "报完最后一张、换单没收尾，队列已经空了", state: { ...BOTH_DONE, pending: advancing(2, 102, []) } },
  { name: "排着队的组，合并程序报合入了一张", state: { queue: [102], completedIssues: [101], entries: [mergeDone(42)] } },
  { name: "合并程序报合入了，最后一张的换单还没收尾", state: { queue: [], completedIssues: [101], pending: advancing(1, 101, []), entries: [mergeDone(42)] } },
  { name: "全部报完以后又加了单", state: { ...BOTH_DONE, queue: [103] } },
  { name: "没排队的组报完以后又加了单", state: { queue: [102], entries: [leadDone(1, 101)] } },
  { name: "没排队，只有标签补的占位", state: { queue: [], entries: [leadDone(1, 101, { recoveredFromLabel: true })] } },
  { name: "只有占位，负责人的终端没贴角色", state: { queue: [], entries: [leadDone(1, 101, { recoveredFromLabel: true, role: "worker" })] } },
];

it.each(NOT_COMPLETED)("整组不算完成：$name", ({ state }) => {
  expect([...completedGroups(state)]).toEqual([]);
});

const COMPLETED: readonly GroupCase[] = [
  { name: "排两张，第二张也报完了", state: BOTH_DONE },
  { name: "没排队的组，负责人报完", state: { queue: [], entries: [leadDone(1, 101)] } },
  { name: "没排队的组，合并程序报合入", state: { queue: [], entries: [mergeDone(42)] } },
  { name: "占位后来补成了正式那句", state: { queue: [], entries: [leadDone(1, 101, { recoveredFromLabel: false })] } },
];

it.each(COMPLETED)("整组算完成：$name", ({ state }) => {
  expect([...completedGroups(state)]).toEqual([GROUP]);
});

it("看板：排两张报完第一张，闲着的组员照样标「做完了闲着」；第二张也报完才不标", async () => {
  const idleSince = NOW - 30 * MIN;
  const core = new SceneCore([
    leadTerminal(),
    { ...memberTerminal("t2", "wk-alpha", { state: "idle", app: "claude-code" }), status_ms: idleSince },
  ]);
  let configVersion = "";
  const plant = (state: GroupState): void => {
    core.base.writeDocDirect(`owg-${GROUP}`, rosterOf(state, configVersion, ["t2"]));
    core.base.writeDocDirect(workGroupInboxDocName(GROUP), inboxOf(state));
  };
  const board = await bootScene(core, {
    beforeStart: (version) => {
      configVersion = version;
      plantGroup(core, version, ["t2"], []);
      plant(FIRST_OF_TWO_DONE);
    },
  });
  await vi.waitFor(() => {
    expect(agentOf(board, "t2")["anomaly"]).toEqual({ kind: "done_idle", since: iso(idleSince) });
  }, SETTLE);

  plant(BOTH_DONE);
  await core.reconnect();
  await vi.waitFor(() => {
    expect(agentOf(board, "t2")["anomaly"]).toBeNull();
  }, SETTLE);
});

it("巡检：排两张报完第一张，负责人停住了照样报；第二张也报完就不再盯", () => {
  const stoppedLead = { ...leadTerminal(), status: { state: "done", app: "claude-code" }, status_ms: NOW - 25 * MIN } as const;
  const stalledGroups = (state: GroupState): string[] =>
    detectStalledLeads({
      rosters: [rosterOf(state)], terminals: [stoppedLead], completedGroupIds: completedGroups(state),
      limits: { stallMinutes: 20 }, nowMs: NOW,
    }).map((event) => event.groupId);
  expect(stalledGroups(FIRST_OF_TWO_DONE)).toEqual([GROUP]);
  expect(stalledGroups(BOTH_DONE)).toEqual([]);
});
