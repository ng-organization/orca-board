// `orca run` 用的 /agents/launch 认设备：撞名、远端设备名叫 m1 时拒绝且不起终端。经真后台、真 HTTP。
import { afterEach, expect, it } from "vitest";
import { api } from "../device-pairing-test-fixture.ts";
import { EXTRA_ID, ORDERS, addDevice } from "./work-group-device-name-clash-test-fixture.ts";
import { runCleanups } from "./work-group-server-test-fixture.ts";
import { bootSpawn, createSpawnHarness } from "./work-group-spawn-test-fixture.ts";

afterEach(runCleanups);

const CASES = [
  { name: "m2", machine: "m2" },
  { name: "m1", machine: "m3" },
  { name: "m1", machine: EXTRA_ID },
].flatMap((one) => ORDERS.map((order) => ({ ...one, order })));

it.each(CASES)("远端设备名叫 $name（排在 $order box2），指定 $machine：拒绝并说怎么改，不起终端", async ({ name, machine, order }) => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  await addDevice(h, name, order);

  const body = { provider: "agy", args: [], machine, isWorkerRole: false };
  const res = await api(server, "POST", "/agents/launch", { token: server.ownerToken, body });

  expect({ status: res.status, saysRename: res.text.includes(`hc machine rename ${name} ${name}-device`), runs: h.spawn.runs.length })
    .toEqual({ status: 400, saysRename: true, runs: 0 });
});
