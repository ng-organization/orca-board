// #1356 第一次读完对话之前，不把「最近一次动静」给页面：列表和事件里都没有 lastActivityAt 这个字段。
// 页面自己也会拿 lastActivityAt 跟现在比、判停住（apps/board 的 resolveEffectiveAnomaly），字段缺着时它一定不判；
// apps 之间不许互相引用，所以这里断言「没有这个字段」。造法见 board-queue-lag-test-fixture.ts。
import { afterEach, beforeEach, expect, it } from "vitest";
import { MIN, NOW, iso, rosterDoc } from "./board-activity-1124-test-fixture.ts";
import {
  LagCore, POLL_MS, createLagScene, cwdOf, listed, makeTempDir, runFor, startScene, stopScenes, useFakeClock, worker,
  writeRecord, type LagScene,
} from "./board-queue-lag-test-fixture.ts";

const ONE_ROUND_MS = POLL_MS + 1_000;

beforeEach(useFakeClock);
afterEach(stopScenes);

/** 一个正在干活的 AI，对话卡着还没读到；`statusMs` 是它进入这个状态的时刻。 */
async function unreadScene(recordMs: number, statusMs: number): Promise<LagScene> {
  const file = `${makeTempDir()}/t1.jsonl`;
  writeRecord(file, recordMs);
  const core = new LagCore([], [worker("t1", { status_ms: statusMs })]);
  const scene = createLagScene({ core, files: new Map([[cwdOf("t1"), file]]) });
  scene.locateGate.shut(cwdOf("t1"));
  startScene(scene);
  await runFor(scene, 2_000);
  return scene;
}

/** 推给页面的、说到 t1 的事件里带过的动静时间；没带的记成 undefined。 */
function sentActivityTimes(scene: LagScene): (string | undefined)[] {
  return scene.events.flatMap((e) => {
    if (e.kind === "agent_upserted" && e.agent.id === "m1:t1") return [e.agent.lastActivityAt];
    return e.kind === "agent_activity" && e.agentId === "m1:t1" ? [e.lastActivityAt] : [];
  });
}

it("没读到第一次之前，列表和事件都不带动静时间；读完真的很久没动，带上时间并标停住", async () => {
  const scene = await unreadScene(NOW - 40 * MIN, NOW - 180 * MIN);
  expect(listed(scene, "m1:t1")).toMatchObject({ status: "working", anomaly: null });
  expect(listed(scene, "m1:t1")).not.toHaveProperty("lastActivityAt");
  expect(sentActivityTimes(scene).filter((at) => at !== undefined)).toEqual([]);
  scene.locateGate.openAll();
  await runFor(scene, ONE_ROUND_MS);
  expect(listed(scene, "m1:t1")).toMatchObject({
    lastActivityAt: iso(NOW - 40 * MIN), anomaly: { kind: "stalled", since: iso(NOW - 40 * MIN) },
  });
  expect(sentActivityTimes(scene).at(-1)).toBe(iso(NOW - 40 * MIN));
});

it("没读到第一次之前，「在等什么」变了照样推，但不带动静时间", async () => {
  const scene = await unreadScene(NOW - MIN, NOW - 180 * MIN);
  scene.core.open(worker("t2", { status_ms: NOW }));
  await runFor(scene, 500);
  scene.board.updateWorkGroupContext?.({ rosters: [rosterDoc("v1", ["t2"])], geminiSlotHolders: new Set() });
  await runFor(scene, 500);
  expect(listed(scene, "m1:t1")?.waitingOn).toMatchObject({ kind: "children" });
  const told = scene.events.filter((e) => e.kind === "agent_activity" && e.agentId === "m1:t1" && e.waitingOn?.kind === "children");
  expect(told.length).toBeGreaterThanOrEqual(1);
  expect(sentActivityTimes(scene).filter((at) => at !== undefined)).toEqual([]);
});

it("读完发现动静时间正好就是状态时间，也要推给页面，不然页面一直缺这个时间", async () => {
  const statusMs = NOW - 5 * MIN;
  const scene = await unreadScene(NOW - 60 * MIN, statusMs);
  scene.locateGate.openAll();
  await runFor(scene, ONE_ROUND_MS);
  expect(listed(scene, "m1:t1")).toMatchObject({ lastActivityAt: iso(statusMs), anomaly: null });
  expect(sentActivityTimes(scene).at(-1)).toBe(iso(statusMs));
});

it("没读完之前，同一个终端换成不支持的程序：放行，不会一直等下去", async () => {
  const scene = await unreadScene(NOW - 40 * MIN, NOW - 180 * MIN);
  scene.core.setStatus("t1", { state: "working", app: "codex" });
  await runFor(scene, 500);
  expect(listed(scene, "m1:t1")).toMatchObject({ provider: "codex", anomaly: null });
  expect(listed(scene, "m1:t1")).toHaveProperty("lastActivityAt");
  await runFor(scene, 21 * MIN);
  expect(listed(scene, "m1:t1")?.anomaly).toMatchObject({ kind: "stalled" });
});
