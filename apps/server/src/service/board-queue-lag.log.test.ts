// #1356 看板自己晚了要记日志：一件事在队里等过 3 秒就记一条警告；一直堵着不刷屏；没堵时一条都没有。
//
// 给写实现的人：logger.warn("board_queue_lag", { waitedMs, blockedBy })
// - waitedMs：数字，排得最久的那件事到这一刻等了多少毫秒。要在还堵着的时候就记，不能等轮到它才记（一直不通就永远不记了）。
// - blockedBy：字符串，前面正在办的是哪一类事。这里用到两类：终端事件 "event"、整份快照 "snapshot"；别的类自己起名。
// - 同一次堵，两条之间至少隔 10 秒，每分钟至少还有一条。
// 让队堵住的办法：把「认项目」（真实情形是跑 git）卡住。
import { afterEach, beforeEach, expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { MIN } from "./board-activity-1124-test-fixture.ts";
import {
  BOX, DONE, LagCore, createLagScene, cwdOf, lagUntil, listed, runFor, startScene, stopScenes, twoMachines,
  useFakeClock, worker, type LagScene,
} from "./board-queue-lag-test-fixture.ts";

const LAG_EVENT = "board_queue_lag";
const STUCK = "t800";

interface LagWarning {
  readonly atMs: number;
  readonly waitedMs: unknown;
  readonly blockedBy: unknown;
}

beforeEach(useFakeClock);
afterEach(stopScenes);

async function loggedScene(perMachine: number): Promise<{ readonly scene: LagScene; readonly warnings: LagWarning[] }> {
  const warnings: LagWarning[] = [];
  const { terminals, files } = twoMachines(perMachine);
  const core = new LagCore([BOX], terminals);
  core.readDelayMs.set(BOX.name, 100);
  const logger = {
    ...createNoopLogger(),
    warn: (event: string, fields?: Readonly<Record<string, unknown>>) => {
      if (event === LAG_EVENT) warnings.push({ atMs: Date.now(), waitedMs: fields?.["waitedMs"], blockedBy: fields?.["blockedBy"] });
    },
  };
  const scene = createLagScene({ core, files, logger });
  startScene(scene);
  await runFor(scene, 10_000);
  return { scene, warnings };
}

/** 新开一个认不出项目的终端，把队堵住；后面跟着 t1 的一条状态变化。 */
function jam(scene: LagScene): void {
  scene.projectGate.shut(cwdOf(STUCK));
  scene.core.open(worker(STUCK));
  scene.core.setStatus("t1", DONE);
}

it("前面一件终端事件一直没办完，后面的等过 3 秒就记一条，写明等了多久、堵在哪一类", async () => {
  const { scene, warnings } = await loggedScene(2);
  jam(scene);
  const jammedAt = Date.now();
  await runFor(scene, 4_500);
  expect(warnings.map((w) => w.blockedBy)).toEqual(["event"]);
  expect(Number(warnings[0]?.waitedMs)).toBeGreaterThanOrEqual(3_000);
  expect(Number(warnings[0]?.waitedMs)).toBeLessThanOrEqual(4_500);
  expect((warnings[0]?.atMs ?? 0) - jammedAt).toBeGreaterThanOrEqual(3_000);
});

it("前面在办的是整份快照，记的是快照这一类", async () => {
  const { scene, warnings } = await loggedScene(2);
  scene.projectGate.shut(cwdOf("box/t2"));
  scene.core.resync();
  scene.core.setStatus("t1", DONE);
  await runFor(scene, 4_500);
  expect(warnings.map((w) => w.blockedBy)).toEqual(["snapshot"]);
});

it("只堵了 2 秒，不记", async () => {
  const { scene, warnings } = await loggedScene(2);
  jam(scene);
  await runFor(scene, 2_000);
  scene.projectGate.openAll();
  const lagMs = await lagUntil(scene, () => listed(scene, "m1:t1")?.status === "new_reply");
  await runFor(scene, 10_000);
  expect([lagMs <= 100, warnings]).toEqual([true, []]);
});

it("一直堵着、后面排了几十件，两条日志至少隔 10 秒，每分钟至少还有一条，等的时间越记越长", async () => {
  const { scene, warnings } = await loggedScene(2);
  jam(scene);
  for (let i = 0; i < 40; i += 1) {
    scene.core.setStatus(i % 2 === 0 ? "t2" : "box/t1", { state: "working", app: "claude-code", msg: `step ${String(i)}` });
    await runFor(scene, 3_000);
  }
  const gaps = warnings.slice(1).map((w, i) => w.atMs - (warnings[i]?.atMs ?? 0));
  expect(warnings.length, "堵了 2 分钟记了几条").toBeGreaterThanOrEqual(2);
  expect(Math.min(...gaps), "两条日志最短隔多久").toBeGreaterThanOrEqual(10_000);
  expect(Math.max(...gaps), "两条日志最长隔多久").toBeLessThanOrEqual(MIN);
  const waited = warnings.map((w) => Number(w.waitedMs));
  expect(waited).toEqual([...new Set(waited)].sort((a, b) => a - b));
});

it("通了以后又堵一次，新的这次照样记", async () => {
  const { scene, warnings } = await loggedScene(2);
  jam(scene);
  await runFor(scene, 4_500);
  scene.projectGate.openAll();
  await runFor(scene, 20_000);
  const before = warnings.length;
  scene.projectGate.shut(cwdOf("t801"));
  scene.core.open(worker("t801"));
  scene.core.setStatus("t2", DONE);
  await runFor(scene, 4_500);
  expect([before, warnings.length]).toEqual([1, 2]);
});

it("120 个 AI、远程读正常，状态一直在变，跑 1 分钟一条都没有", async () => {
  const { scene, warnings } = await loggedScene(60);
  for (let i = 0; i < 12; i += 1) {
    scene.core.setStatus("t2", { state: "working", app: "claude-code", msg: `step ${String(i)}` });
    await runFor(scene, 5_000);
  }
  expect([listed(scene, "m1:t2")?.activity, warnings]).toEqual(["step 11", []]);
});
