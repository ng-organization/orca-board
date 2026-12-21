// #1124 验收测试（负责人等手下 / 巡检排除等合并）：AC-3 等手下，AC-4 detectStalledLeads 不对等合并的组报卡住。
// 等合并队列那条要起假 gh 子进程，放在 board-merge-queue-1124.integration.test.ts。
// 负责人 3 小时没动静，若不排除「等手下」就会被判 stalled。
//
// detectStalledLeads 新增的入参（本单约定）：
//   activeMergeGroupIds?: 当前在 orca-merges 里有等待中合并任务的组号集合，传法同 completedGroupIds
//   （这里传「带 has() 的数组」：当 Set 用或当数组用都行）；集合里的组不报 lead_stalled。
import { afterEach, expect, it, vi } from "vitest";
import {
  GROUP, MIN, NOW, SceneCore, agentOf, bootScene, field, leadTerminal, memberTerminal, plantGroup, rosterDoc,
  stopScenes, terminal, waitingKindOf,
} from "./board-activity-1124-test-fixture.ts";
import * as detectors from "./work-group-supervisor-detectors.ts";

afterEach(stopScenes);

const SETTLE = { timeout: 2_000, interval: 20 } as const;

it("#1124 AC-3 负责人没有合并任务、有 2 个运行中的手下时，waitingOn 为 children（count 2、带两人短名）且 anomaly 为空", async () => {
  const core = new SceneCore([
    leadTerminal(),
    memberTerminal("t2", "wk-alpha", { state: "working", app: "claude-code", msg: "Editing files" }),
    memberTerminal("t3", "wk-bravo", { state: "working", app: "claude-code", msg: "Running tests" }),
    memberTerminal("t4", "wk-charlie", { state: "idle", app: "claude-code" }),
  ]);
  const board = await bootScene(core, { beforeStart: (version) => { plantGroup(core, version, ["t2", "t3", "t4"], []); } });
  await vi.waitFor(() => { expect(waitingKindOf(agentOf(board, "t1"))).toBe("children"); }, SETTLE);
  const waitingLead = agentOf(board, "t1");
  const waitingOn = waitingLead["waitingOn"];
  const names = field(waitingOn, "names");
  const joined = Array.isArray(names) ? names.join(" ") : "";
  expect({
    count: field(waitingOn, "count"),
    nameCount: Array.isArray(names) ? names.length : -1,
    since: typeof field(waitingOn, "since"),
    hasAlpha: joined.includes("alpha"), hasBravo: joined.includes("bravo"), hasCharlie: joined.includes("charlie"),
  }).toEqual({ count: 2, nameCount: 2, since: "string", hasAlpha: true, hasBravo: true, hasCharlie: false });
  expect(waitingLead.status).toBe("working");
  expect(waitingLead["anomaly"] ?? null).toBeNull();
});

function idCollection(ids: readonly string[]): string[] & { has: (id: string) => boolean } {
  return Object.assign([...ids], { has: (id: string) => ids.includes(id) });
}

async function stalledEvents(activeMergeGroupIds?: readonly string[]): Promise<unknown> {
  const detect: unknown = Reflect.get(detectors, "detectStalledLeads");
  if (typeof detect !== "function") throw new Error("detectStalledLeads is not exported");
  const doneLead = terminal("t1", { labels: { group: GROUP, "orca.role": "lead" }, status: { state: "done", app: "claude-code" }, status_ms: NOW - 25 * MIN });
  const idleChild = memberTerminal("t2", "wk-alpha", { state: "idle", app: "claude-code" });
  const input = {
    rosters: [rosterDoc("a".repeat(64), ["t2"])], terminals: [doneLead, idleChild], slots: [],
    completedGroupIds: idCollection([]), limits: { stallMinutes: 20 }, nowMs: NOW,
    ...(activeMergeGroupIds !== undefined ? { activeMergeGroupIds: idCollection(activeMergeGroupIds) } : {}),
  };
  return Promise.resolve<unknown>(Reflect.apply(detect, undefined, [input]));
}

it("#1124 AC-4 detectStalledLeads 传入活跃合并队列中的 groupId 时不报 lead_stalled；别的组在等合并不影响本组", async () => {
  expect(await stalledEvents()).toEqual([expect.objectContaining({ kind: "lead_stalled", groupId: GROUP })]);
  expect(await stalledEvents(["wg-1124-other1"])).toEqual([expect.objectContaining({ kind: "lead_stalled", groupId: GROUP })]);
  expect(await stalledEvents([GROUP])).toEqual([]);
});
