// 底座 orca-base 的起和收撞在一起时：真后台（进程内）+ 假 herdr-core，把起组或收底座卡在半路上。
import { afterEach, expect, it, vi } from "vitest";
import { SETTLE, call, okJson } from "../testing/work-groups-805-test-fixture.ts";
import {
  baseRuns, bootLaunch, createLaunchHarness, directOk, launchedNamed, runLaunchCleanups, sameTerminal, startDirect, type LaunchHarness,
} from "../testing/work-groups-start-dispatch-1127-test-fixture.ts";
import { closeBaseUnlessLaunching, holdBaseForLaunch } from "./work-group-base-terminal.ts";

afterEach(runLaunchCleanups);

async function liveTerminals(h: LaunchHarness): Promise<readonly string[]> {
  return (await h.launch.client.listTerminals(false)).terminals.filter((t) => t.state === "live").map((t) => t.address).sort();
}

function pause(): { readonly wait: Promise<void>; readonly release: () => void } {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

it("别的组正起到一半（底座已找好、负责人还没起）时解散唯一成形的组：底座不关", async () => {
  const h = await createLaunchHarness();
  const originalRun = h.launch.dispatch.runTerminal.bind(h.launch.dispatch);
  const gate = pause();
  let reached = false;
  h.launch.dispatch.runTerminal = async (params) => {
    if (params.labels?.["orca.name"] === "lead-second") {
      reached = true;
      await gate.wait;
    }
    return originalRun(params);
  };
  const { server } = await bootLaunch(h);
  const first = directOk(await startDirect(server, { name: "lead-first" }), "start first");
  const second = startDirect(server, { name: "lead-second" });
  await vi.waitFor(() => { expect(reached).toBe(true); }, SETTLE);

  okJson(await call(server, "POST", `/work-groups/${first.groupId}/disband`, {}), "disband first");
  const base = baseRuns(h).map((run) => run.address);
  expect(await liveTerminals(h), "起到一半的组要挂在它下面").toEqual(base);

  gate.release();
  directOk(await second, "start second");
  expect(sameTerminal(launchedNamed(h, "lead-second").params.parent, base[0])).toBe(true);
});

it("正在关底座时来了新组：等关完才让它去找底座", async () => {
  const owner = {};
  const gate = pause();
  const closing = closeBaseUnlessLaunching(owner, () => gate.wait);
  let entered = false;
  const launching = holdBaseForLaunch(owner).then((release) => { entered = true; return release; });
  for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
  expect(entered, "底座快没了，这时找到它就挂错了").toBe(false);

  gate.release();
  expect(await closing).toBe(true);
  const release = await launching;
  expect(await closeBaseUnlessLaunching(owner, () => Promise.resolve()), "进门以后轮到关的人让路").toBe(false);
  release();
});
