// gemini_app 起人要先挑设备：认定的是哪台就起在哪台，不能拿设备名再按代号认一遍。经真后台、真 HTTP。
// 场景：box2 启动时已经编成 m2，之后冒出一台设备名叫 m2 的（编成 m3）。
import { afterEach, expect, it } from "vitest";
import { startGroup } from "./work-group-api-test-fixture.ts";
import { FakeDevice } from "./work-group-quote-fleet-test-fixture.ts";
import { AGY_MODELS, runCleanups } from "./work-group-server-test-fixture.ts";
import { bootWiring, createWiringHarness } from "./work-group-wiring-test-fixture.ts";
import { spawn, spawnOk, workerBody } from "./work-group-spawn-test-fixture.ts";

afterEach(runCleanups);

async function spawnWith(order: string, roleLines: readonly string[], machine: string | undefined, box2Ready = true) {
  const h = await createWiringHarness();
  if (box2Ready) h.wiring.prepareMac("box2");
  h.wiring.prepareMac("m2");
  // 原话快照的假设备群默认只有 box2；远端起人要先把快照同步过去。
  h.wiring.quote.devices.set("m2", new FakeDevice("m2", { os: "Darwin" }));
  const toml = [AGY_MODELS, "[roles.worker]", 'invocation = "gemini_app"', 'ai_program = "gemini_app"', ...roleLines].join("\n");
  const server = await bootWiring(h, { toml });
  const { groupId } = await startGroup(server);
  const [box2] = await h.core.client.listMachines();
  if (box2 === undefined) throw new Error("假 herdr-core 没有远端设备");
  const extra = { ...box2, name: "m2", id: "extra-core-id", host: "extra.invalid" };
  Reflect.set(h.core, "machines", () => (order === "前" ? [extra, box2] : [box2, extra]));
  await h.core.snapshot("reconnect");
  const res = await spawn(server, groupId, workerBody({ machine }));
  return { res, ran: h.wiring.roleRuns().map((run) => run.params.on) };
}

async function spawnedOn(...args: Parameters<typeof spawnWith>): Promise<readonly unknown[]> {
  const { res, ran } = await spawnWith(...args);
  spawnOk(res, "spawn");
  return ran;
}

const CASES = ["前", "后"].flatMap((order) => [
  { order, how: "入参写它的代号", roleLines: [], machine: "m3" },
  { order, how: "入参写它的设备编号", roleLines: [], machine: "extra-core-id" },
]);

const CLASH_CASES = ["前", "后"].flatMap((order) => [
  { order, how: "角色配置写它的设备名", roleLines: ['machine = "m2"'] },
  { order, how: "AI 程序默认设备写它的设备名", roleLines: ["[ai_programs.gemini_app]", 'default_machine = "m2"'] },
]);

it.each(CASES)("名叫 m2 的设备排在列表 $order 面，$how：终端只起在它上面", async ({ order, roleLines, machine }) => {
  expect(await spawnedOn(order, roleLines, machine)).toEqual(["m2"]);
});

it.each(CLASH_CASES)("名叫 m2 的设备排在列表 $order 面，$how：说不清是哪台，拒绝且不起终端", async ({ order, roleLines }) => {
  const { res, ran } = await spawnWith(order, roleLines, undefined);
  expect({ status: res.status, saysRename: /hc machine rename m2 m2-device/u.test(res.text), ran }).toEqual({ status: 400, saysRename: true, ran: [] });
});

it.each(["前", "后"])("名叫 m2 的设备排在列表 %s 面，自动挑设备只有它合格：终端起在它上面，不起在代号是 m2 的那台", async (order) => {
  expect(await spawnedOn(order, [], undefined, false)).toEqual(["m2"]);
});
