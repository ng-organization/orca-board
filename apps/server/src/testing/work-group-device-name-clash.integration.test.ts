// 两台假远端设备：box2（代号 m2）和一台设备名就叫 m2 的（代号 m3）。写 "m2" 说不清是哪台：
// 起人、起旁活、预检查都要拒绝，写明撞了哪两台、怎么改，不起终端、也不挑一台去查。经真后台、真 HTTP。
import { afterEach, expect, it } from "vitest";
import { api, type ApiResult } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { startGroup } from "./work-group-api-test-fixture.ts";
import {
  EXTRA_ID, GOOD_REFUSAL, ORDERS, addDevice, readRefusal, recordExecs, type SentExec,
} from "./work-group-device-name-clash-test-fixture.ts";
import { binding, call, runCleanups } from "./work-group-server-test-fixture.ts";
import { bootSpawn, createSpawnHarness, spawn, workerBody, type SpawnHarness } from "./work-group-spawn-test-fixture.ts";

afterEach(runCleanups);

interface Rig {
  readonly h: SpawnHarness;
  readonly server: RunningServer;
  readonly groupId: string;
  readonly sent: readonly SentExec[];
}

async function rig(order: (typeof ORDERS)[number], config: { readonly agy?: string; readonly roles?: string } = {}): Promise<Rig> {
  const h = await createSpawnHarness();
  const sent = recordExecs(h.spawn.client);
  const roles = [config.roles ?? "", binding(EXTRA_ID, "agy-helium", "agy_swap", "1")].join("\n");
  const { server } = await bootSpawn(h, { ...config, roles });
  const { groupId } = await startGroup(server);
  await addDevice(h, "m2", order);
  return { h, server, groupId, sent };
}

/** 做一次请求，连同它起了几个终端、往哪些远端设备发过命令一起看。 */
async function observe({ h, sent }: Rig, request: () => Promise<ApiResult>): Promise<object> {
  const before = { runs: h.spawn.runs.length, sent: sent.length };
  const res = await request();
  return {
    ...readRefusal(res),
    runs: h.spawn.runs.slice(before.runs).map((run) => run.params.on ?? "m1"),
    reached: [...new Set(sent.slice(before.sent).map((exec) => exec.to).filter((to) => to === "box2" || to === "m2"))],
  };
}

const UNTOUCHED = { ...GOOD_REFUSAL, runs: [], reached: [] };

function sideStart(server: RunningServer, extra: Readonly<Record<string, unknown>> = {}): Promise<ApiResult> {
  const body = { role: "researcher", purpose: "check which device is used", prompt: "Write one line.", ...extra };
  return api(server, "POST", "/side/start", { token: server.ownerToken, body });
}

const SPAWN_CASES = [
  { how: "角色配置 machine 写它的设备名", config: { roles: '[roles.worker]\nmachine = "m2"' }, machine: undefined },
  { how: "AI 程序 default_machine 写它的设备名", config: { agy: 'default_machine = "m2"' }, machine: undefined },
  { how: "请求里写 machine", config: {}, machine: "m2" },
].flatMap((one) => ORDERS.map((order) => ({ ...one, order })));

it.each(SPAWN_CASES)(
  "标准 2、应该怎样「撞名直接拒绝」·起人（命令行类 AI）：$how（撞名那台 $order box2）",
  async ({ config, machine, order }) => {
    const r = await rig(order, config);
    expect(await observe(r, () => spawn(r.server, r.groupId, workerBody({ machine })))).toEqual(UNTOUCHED);
  },
);

const SIDE_CASES = [
  { how: "角色配置 machine 写它的设备名", roles: '[roles.researcher]\nmachine = "m2"', extra: {} },
  { how: "AI 程序 default_machine 写它的设备名", roles: '[ai_programs.claude_code]\ndefault_machine = "m2"', extra: {} },
  { how: "请求里写 machine", roles: "", extra: { machine: "m2" } },
].flatMap((one) => ORDERS.map((order) => ({ ...one, order })));

it.each(SIDE_CASES)(
  "标准 2、应该怎样「撞名直接拒绝」·起旁活：$how（撞名那台 $order box2）",
  async ({ roles, extra, order }) => {
    const r = await rig(order, { roles });
    expect(await observe(r, () => sideStart(r.server, extra))).toEqual(UNTOUCHED);
  },
);

it.each(ORDERS)("标准 2、应该怎样「撞名直接拒绝」·预检查：查设备 m2（撞名那台 %s box2）", async (order) => {
  const r = await rig(order);
  expect(await observe(r, () => call(r.server, "POST", "/work-groups/devices/m2/check", {}))).toEqual(UNTOUCHED);
});
