// #1356 上一轮没完，不加新一轮：队堵着的时候，每 5 秒一次的查机器也不许往队里攒，不然一通又要挨个补跑。
// 造法见 board-queue-lag-test-fixture.ts。
import { afterEach, beforeEach, expect, it } from "vitest";
import type { HerdrMachineView } from "../adapters/herdr-types.ts";
import { MIN } from "./board-activity-1124-test-fixture.ts";
import {
  LagCore, createLagScene, cwdOf, listed, runFor, startScene, stopScenes, useFakeClock, worker,
} from "./board-queue-lag-test-fixture.ts";

class CountingCore extends LagCore {
  machineChecks = 0;
  override listMachines(): Promise<readonly HerdrMachineView[]> {
    this.machineChecks += 1;
    return super.listMachines();
  }
}

beforeEach(useFakeClock);
afterEach(stopScenes);

it("队堵了 1 分钟再通：攒下的查机器最多补一次，通了以后照常每轮查", async () => {
  const core = new CountingCore([], [worker("t1")]);
  const scene = createLagScene({ core });
  startScene(scene);
  await runFor(scene, 10_000);
  expect(core.machineChecks).toBeGreaterThanOrEqual(1);
  scene.projectGate.shut(cwdOf("t2"));
  core.open(worker("t2"));
  await runFor(scene, MIN);
  const whileJammed = core.machineChecks;
  scene.projectGate.openAll();
  await runFor(scene, 100);
  expect(listed(scene, "m1:t2")?.status).toBe("working");
  expect(core.machineChecks - whileJammed, "一通就补跑了几次").toBeLessThanOrEqual(1);
  const afterCatchUp = core.machineChecks;
  await runFor(scene, 10_000);
  expect(core.machineChecks - afterCatchUp).toBeGreaterThanOrEqual(1);
});
