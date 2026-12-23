// #1356 晚了多少从事件到后台那一刻算起：真的 HerdrEventDispatcher 接真看板。派发那头一条办完才交下一条，
// 积压都堆在它那里；看板自己的队里最多一条，只量看板的队就永远不会记。
import { afterEach, beforeEach, expect, it } from "vitest";
import { HerdrEventDispatcher } from "../adapters/herdr-notifications.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import {
  LagCore, createLagScene, cwdOf, listed, runFor, startScene, stopScenes, useFakeClock, worker, type LagScene,
} from "./board-queue-lag-test-fixture.ts";

interface Warning { readonly atMs: number; readonly waitedMs: number; readonly blockedBy: unknown }

beforeEach(useFakeClock);
afterEach(stopScenes);

async function dispatchedScene() {
  const warnings: Warning[] = [];
  const logger = {
    ...createNoopLogger(),
    warn: (event: string, fields?: Readonly<Record<string, unknown>>) => {
      if (event === "board_queue_lag") warnings.push({ atMs: Date.now(), waitedMs: Number(fields?.["waitedMs"]), blockedBy: fields?.["blockedBy"] });
    },
  };
  const core = new LagCore([], [worker("t1")]);
  const scene = createLagScene({ core, logger });
  startScene(scene);
  await runFor(scene, 1_000);
  const dispatcher = new HerdrEventDispatcher({
    logger, isStale: () => false, getHandlers: () => core.handlers, listMachines: () => Promise.resolve([]), onActivity: () => undefined,
  });
  let seq = 100;
  const open = (address: string): void => {
    seq += 1;
    const record = worker(address);
    core.terminals.push(record);
    dispatcher.handleNotification({ method: "event", params: { seq, type: "created", terminal: address, data: record } }, 1);
  };
  return { scene, warnings, open };
}

const numbered = (count: number): string[] => [...Array(count).keys()].map((i) => `t${String(100 + i)}`);

/** 一次来 20 条新开终端，每条认项目 `eachMs`。 */
async function openTwenty(scene: LagScene, open: (address: string) => void, eachMs: number): Promise<void> {
  const addresses = numbered(20);
  for (const address of addresses) scene.projectGate.shut(cwdOf(address));
  for (const address of addresses) open(address);
  for (const address of addresses) {
    await runFor(scene, eachMs);
    scene.projectGate.open(cwdOf(address));
  }
  await runFor(scene, 1_000);
  expect(listed(scene, "m1:t119")?.status).toBe("working");
}

it("一次来 20 条新开终端，每条要 1 秒：记下来，等了多久从事件到的那一刻算", async () => {
  const { scene, warnings, open } = await dispatchedScene();
  const arrivedAt = Date.now();
  await openTwenty(scene, open, 1_000);
  expect(warnings.length).toBeGreaterThanOrEqual(1);
  expect(warnings[0]?.blockedBy).toBe("event");
  for (const w of warnings) expect(Math.abs(w.waitedMs - (w.atMs - arrivedAt))).toBeLessThanOrEqual(100);
});

it("20 条都办得快，一条都不记", async () => {
  const { scene, warnings, open } = await dispatchedScene();
  await openTwenty(scene, open, 100);
  await runFor(scene, 10_000);
  expect(warnings).toEqual([]);
});

it("一条一直办不完，派发那头和看板的队里都有在等的：同一次堵只记一份，至少隔 10 秒", async () => {
  const { scene, warnings, open } = await dispatchedScene();
  scene.projectGate.shut(cwdOf("t200"));
  for (const address of ["t200", "t201", "t202"]) open(address);
  await runFor(scene, 120_000);
  const gaps = warnings.slice(1).map((w, i) => w.atMs - (warnings[i]?.atMs ?? 0));
  expect(warnings.length).toBeGreaterThanOrEqual(2);
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(10_000);
  expect(warnings[0]?.waitedMs).toBeLessThanOrEqual(3_200);
});
