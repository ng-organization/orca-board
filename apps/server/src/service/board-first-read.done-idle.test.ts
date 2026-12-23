// #1388 「已完成待接手」跟「停住」一样拿动静时间算：第一次读完对话之前不许标，读完真的很久没动再标上。
// 造法见 board-queue-lag-test-fixture.ts，用 locateGate 卡住「找对话文件」，等于对话还没读到。
import { afterEach, beforeEach, expect, it } from "vitest";
import type { HerdrStatus } from "../adapters/herdr-types.ts";
import { MIN, NOW, iso, rosterDoc } from "./board-activity-1124-test-fixture.ts";
import {
  LagCore, POLL_MS, createLagScene, cwdOf, listed, makeTempDir, runFor, startScene, stopScenes, useFakeClock, worker,
  writeRecord, type LagScene,
} from "./board-queue-lag-test-fixture.ts";

const IDLE: HerdrStatus = { state: "idle", app: "claude-code" };

beforeEach(useFakeClock);
afterEach(stopScenes);

/** 一个组：负责人 t1、手下 t2，都闲了 3 小时；对话最后一条各在 `lastRecords` 时刻，都卡着没读到。 */
async function idleGroup(lastRecords: { readonly t1: number; readonly t2: number }): Promise<LagScene> {
  const root = makeTempDir();
  const files = new Map(Object.entries(lastRecords).map(([address, atMs]) => {
    const file = `${root}/${address}.jsonl`;
    writeRecord(file, atMs);
    return [cwdOf(address), file];
  }));
  const core = new LagCore([], [worker("t1", { status: IDLE }), worker("t2", { status: IDLE })]);
  const scene = createLagScene({ core, files });
  for (const cwd of files.keys()) scene.locateGate.shut(cwd);
  startScene(scene);
  await runFor(scene, 1_000);
  scene.board.updateWorkGroupContext?.({ rosters: [rosterDoc("v1", ["t2"])], geminiSlotHolders: new Set() });
  await runFor(scene, 2 * POLL_MS);
  return scene;
}

/** 推给页面的事件里，标过「已完成待接手」的有哪些 AI。 */
function everMarked(scene: LagScene): string[] {
  const marked = scene.events.flatMap((event) => {
    if (event.kind === "agent_upserted") return event.agent.anomaly?.kind === "done_idle" ? [event.agent.id] : [];
    return event.kind === "agent_activity" && event.anomaly?.kind === "done_idle" ? [event.agentId] : [];
  });
  return [...new Set(marked)].sort();
}

it("没读到第一次之前不标「已完成待接手」；读完发现刚有动静的，从头到尾没闪过", async () => {
  const scene = await idleGroup({ t1: NOW - MIN, t2: NOW - MIN });
  expect([listed(scene, "m1:t1"), listed(scene, "m1:t2")]).toMatchObject([
    { status: "idle", anomaly: null }, { status: "idle", anomaly: null },
  ]);
  scene.locateGate.openAll();
  await runFor(scene, 2 * POLL_MS);
  expect(listed(scene, "m1:t2")).toMatchObject({ lastActivityAt: iso(NOW - MIN), anomaly: null });
  expect(everMarked(scene)).toEqual([]);
});

it("第一次读完，真的很久没动的照旧标上，也推给页面", async () => {
  const scene = await idleGroup({ t1: NOW - 40 * MIN, t2: NOW - 40 * MIN });
  expect(everMarked(scene), "还没读完").toEqual([]);
  scene.locateGate.openAll();
  await runFor(scene, 2 * POLL_MS);
  const doneIdle = { anomaly: { kind: "done_idle", since: iso(NOW - 40 * MIN) } };
  expect([listed(scene, "m1:t1"), listed(scene, "m1:t2")]).toMatchObject([doneIdle, doneIdle]);
  expect(everMarked(scene)).toEqual(["m1:t1", "m1:t2"]);
});
