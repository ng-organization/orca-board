// 报错里给的 `hc` 命令照抄就能用：`hc machine update` 只认设备名（`hc machine update <MACHINE>`：The machine's name），
// 不认代号，也不能不带设备。经真后台、真 HTTP：给调用方看的回应是洗过机器名的那一份。
import { afterEach, expect, it } from "vitest";
import type { ApiResult } from "../device-pairing-test-fixture.ts";
import { startGroup } from "./work-group-api-test-fixture.ts";
import { hcCommandsIn, runsAsWritten } from "./work-group-device-name-clash-test-fixture.ts";
import { call, runCleanups } from "./work-group-server-test-fixture.ts";
import { bootSpawn, createSpawnHarness, spawn, workerBody } from "./work-group-spawn-test-fixture.ts";

afterEach(runCleanups);

function commandsOf(res: ApiResult): object {
  const commands = hcCommandsIn(res);
  return { gaveCommand: commands.length > 0, broken: commands.filter((command) => !runsAsWritten(command, ["box2"])) };
}

const USABLE = { gaveCommand: true, broken: [] };

it.each([
  { where: "远端设备", old: "box2" },
  { where: "主控机", old: "m1" },
])("标准 3、应该怎样「报错里给的命令照抄就能用」：$where 的 hc 过旧，查设备和起人给的命令都能照抄", async ({ old }) => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  h.spawn.devices.profile(old).hcVersion = "hc 0.1.20";

  const checked = await call(server, "POST", "/work-groups/devices/box2/check", {});
  const spawned = await spawn(server, groupId, workerBody());

  expect({ check: commandsOf(checked), spawn: commandsOf(spawned) }).toEqual({ check: USABLE, spawn: USABLE });
});
