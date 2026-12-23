// #1356 状态先写出去、动静时间读到了再补：没读完之前不许误报「停住」，晚到的结果不许弄乱新数据，
// 一台机器慢不许拖住另一台。这里的对话文件都在本机，用 locateGate 卡住「找对话文件」，等于这个 AI 的对话还没读完。
// 另一台机器上的真文件、远程命令次数在 board-queue-lag.integration.test.ts。
import { afterEach, beforeEach, expect, it } from "vitest";
import { MIN, NOW, iso } from "./board-activity-1124-test-fixture.ts";
import { ORCA_NAME_LABEL } from "./board-helpers.ts";
import {
  BOX, DONE, LagCore, NEVER, POLL_MS, PROMPT_MS, createLagScene, cwdOf, lagUntil, listed, makeTempDir, runFor, settle,
  startScene, stopScenes, useFakeClock, worker, writeRecord, type LagScene,
} from "./board-queue-lag-test-fixture.ts";

/** 晚到不超过一轮：一轮的间隔，加 1 秒写出去。 */
const ONE_ROUND_MS = POLL_MS + PROMPT_MS;

beforeEach(useFakeClock);
afterEach(stopScenes);

/** 本机几个一直在干活（3 小时没换过状态）的 AI；`lastRecords` 是各自对话最后一条的时刻。 */
function localScene(lastRecords: Readonly<Record<string, number>>, machines = [BOX]) {
  const root = makeTempDir();
  const fileOf = (address: string): string => `${root}/${address}.jsonl`;
  for (const [address, atMs] of Object.entries(lastRecords)) writeRecord(fileOf(address), atMs);
  const addresses = Object.keys(lastRecords);
  const core = new LagCore(machines, addresses.map((a) => worker(a)));
  const scene = createLagScene({ core, files: new Map(addresses.map((a) => [cwdOf(a), fileOf(a)])) });
  return { scene, fileOf };
}

function eventsAbout(scene: LagScene, id: string): number {
  return scene.events.filter((e) =>
    (e.kind === "agent_upserted" && e.agent.id === id) ||
    ((e.kind === "agent_activity" || e.kind === "agent_removed") && e.agentId === id)).length;
}

function everStalled(scene: LagScene, id: string): boolean {
  return scene.events.some((e) =>
    (e.kind === "agent_upserted" && e.agent.id === id && e.agent.anomaly?.kind === "stalled") ||
    (e.kind === "agent_activity" && e.agentId === id && e.anomaly?.kind === "stalled"));
}

it("重启时一直在干活的 AI：对话没读完之前先列出来、不标停住，读完补上动静时间，从头到尾没闪过停住", async () => {
  const { scene } = localScene({ t1: NOW - MIN });
  scene.locateGate.shut(cwdOf("t1"));
  startScene(scene);
  const lagMs = await lagUntil(scene, () => listed(scene, "m1:t1") !== undefined);
  expect(lagMs, "列出来晚了多少毫秒").toBeLessThanOrEqual(PROMPT_MS);
  for (let i = 0; i < 8; i += 1) {
    await runFor(scene, 1_000);
    expect(listed(scene, "m1:t1")?.anomaly ?? null, "对话还没读完，不许标停住").toBeNull();
  }
  scene.locateGate.openAll();
  await runFor(scene, ONE_ROUND_MS);
  expect(listed(scene, "m1:t1")).toMatchObject({ status: "working", lastActivityAt: iso(NOW - MIN), anomaly: null });
  expect(everStalled(scene, "m1:t1")).toBe(false);
});

it("没读完之前不标停住；读完发现真的很久没动，一轮之内照旧标上", async () => {
  const { scene } = localScene({ t1: NOW - 40 * MIN });
  scene.locateGate.shut(cwdOf("t1"));
  startScene(scene);
  await runFor(scene, 2_000);
  const beforeRead = listed(scene, "m1:t1");
  expect([beforeRead?.status, beforeRead?.anomaly ?? null]).toEqual(["working", null]);
  scene.locateGate.openAll();
  await runFor(scene, ONE_ROUND_MS);
  expect(listed(scene, "m1:t1")?.anomaly).toEqual({ kind: "stalled", since: iso(NOW - 40 * MIN) });
});

it("明确读不到的（找不到对话文件、那台机器连不上），一轮之内照原来的规矩标停住", async () => {
  const core = new LagCore([{ ...BOX, state: "unreachable" }], [worker("t1"), worker("box/t1")]);
  const scene = createLagScene({ core });
  startScene(scene);
  await runFor(scene, ONE_ROUND_MS);
  const stalledSinceStatus = { kind: "stalled", since: iso(NOW - 180 * MIN) };
  expect([listed(scene, "m1:t1")?.anomaly, listed(scene, "m2:t1")?.anomaly]).toEqual([stalledSinceStatus, stalledSinceStatus]);
});

it("读到一半 AI 关了：1 秒内拿掉，读完的结果回来也不再冒出来", async () => {
  const { scene, fileOf } = localScene({ t1: NOW - MIN, t2: NOW - MIN });
  startScene(scene);
  await runFor(scene, POLL_MS);
  writeRecord(fileOf("t1"), Date.now());
  scene.locateGate.shut(cwdOf("t1"));
  await runFor(scene, ONE_ROUND_MS);
  scene.core.shut("t1");
  expect(await lagUntil(scene, () => listed(scene, "m1:t1") === undefined), "拿掉晚了多少毫秒").toBeLessThanOrEqual(PROMPT_MS);
  const eventsBefore = eventsAbout(scene, "m1:t1");
  scene.locateGate.openAll();
  await runFor(scene, 3 * POLL_MS);
  expect([listed(scene, "m1:t1"), eventsAbout(scene, "m1:t1") - eventsBefore]).toEqual([undefined, 0]);
});

it("读到一半换了状态、改了名字：新的 1 秒内写出，晚到的结果不把状态、名字、时间改回旧的", async () => {
  const { scene, fileOf } = localScene({ t1: NOW - MIN });
  startScene(scene);
  await runFor(scene, POLL_MS);
  writeRecord(fileOf("t1"), Date.now());
  scene.locateGate.shut(cwdOf("t1"));
  await runFor(scene, ONE_ROUND_MS);
  const changedAt = Date.now();
  scene.core.setStatus("t1", DONE);
  scene.core.setLabels("t1", { [ORCA_NAME_LABEL]: "登录页" });
  const current = () => listed(scene, "m1:t1");
  expect(await lagUntil(scene, () => current()?.status === "new_reply" && current()?.name === "登录页"), "晚了多少毫秒")
    .toBeLessThanOrEqual(PROMPT_MS);
  const eventsBefore = scene.events.length;
  scene.locateGate.openAll();
  await runFor(scene, 3 * POLL_MS);
  expect(current()).toMatchObject({ status: "new_reply", name: "登录页", statusSince: iso(changedAt) });
  expect(Date.parse(current()?.lastActivityAt ?? ""), "动静时间不许往回退").toBeGreaterThanOrEqual(changedAt);
  const reverted = scene.events.slice(eventsBefore).filter((e) =>
    (e.kind === "agent_upserted" && (e.agent.status !== "new_reply" || e.agent.name !== "登录页")) ||
    (e.kind === "agent_activity" && Date.parse(e.lastActivityAt ?? iso(changedAt)) < changedAt));
  expect(reverted).toEqual([]);
});

it("看板停了以后，晚到的结果不再写：没有新事件，动静时间也不动", async () => {
  const { scene, fileOf } = localScene({ t1: NOW - MIN });
  startScene(scene);
  await runFor(scene, POLL_MS);
  writeRecord(fileOf("t1"), Date.now());
  scene.locateGate.shut(cwdOf("t1"));
  await runFor(scene, ONE_ROUND_MS);
  const stopping = scene.board.stop();
  await settle();
  const before = { events: scene.events.length, lastActivityAt: listed(scene, "m1:t1")?.lastActivityAt };
  scene.locateGate.openAll();
  await runFor(scene, 3 * POLL_MS);
  await stopping;
  expect({ events: scene.events.length, lastActivityAt: listed(scene, "m1:t1")?.lastActivityAt }).toEqual(before);
});

it("另一台机器的远程命令一直不回，本机的动静照样一轮之内更新，也推给页面", async () => {
  const { scene, fileOf } = localScene({ t1: NOW - MIN, "box/t1": NOW - MIN });
  startScene(scene);
  await runFor(scene, 2 * POLL_MS);
  scene.core.readDelayMs.set(BOX.name, NEVER);
  await runFor(scene, 2 * POLL_MS);
  const movedAt = Date.now();
  writeRecord(fileOf("t1"), movedAt);
  const lagMs = await lagUntil(scene, () => listed(scene, "m1:t1")?.lastActivityAt === iso(movedAt));
  expect(lagMs, "本机的动静晚了多少毫秒").toBeLessThanOrEqual(ONE_ROUND_MS);
  expect(scene.events.some((e) => e.kind === "agent_activity" && e.agentId === "m1:t1" && e.lastActivityAt === iso(movedAt))).toBe(true);
});
