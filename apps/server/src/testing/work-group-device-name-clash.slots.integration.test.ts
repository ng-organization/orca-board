// 放名额：名额编号（scope）里手写设备名时，照列表返回的编号去放要么真放掉、要么照实报没放掉；
// 名字和代号撞上时拒绝，两台的名额都不动。经真后台、真 HTTP。
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { RunningServer } from "../index.ts";
import { acquire, release } from "./work-group-api-test-fixture.ts";
import { GOOD_REFUSAL, ORDERS, addDevice, readRefusal } from "./work-group-device-name-clash-test-fixture.ts";
import { boot, call, createHarness, okJson, runCleanups, type Harness } from "./work-group-server-test-fixture.ts";

afterEach(runCleanups);

const BOX2_SCOPE = "resource:box2:gemini_app";
const NAMED_M2_SCOPE = "resource:m2:gemini_app";
const HOLDERS = ["m1:t71", "m1:t72"] as const;

const SlotsSchema = z.looseObject({
  slots: z.array(z.looseObject({ scope: z.string(), holders: z.array(z.looseObject({ holder: z.string() })) })),
});
const ReleasedSchema = z.looseObject({ released: z.boolean() });

async function rig(): Promise<{ readonly h: Harness; readonly server: RunningServer }> {
  const h = await createHarness();
  const { server } = await boot(h);
  for (const holder of HOLDERS) await h.core.addTerminal(holder);
  return { h, server };
}

async function listed(server: RunningServer): Promise<z.infer<typeof SlotsSchema>["slots"]> {
  return SlotsSchema.parse(okJson(await call(server, "GET", "/slots"), "slots.list")).slots;
}

async function held(server: RunningServer): Promise<readonly string[]> {
  return (await listed(server)).flatMap((slot) => slot.holders.map((entry) => entry.holder)).sort();
}

async function take(server: RunningServer, scope: string, holder: string): Promise<void> {
  okJson(await acquire(server, scope, holder), `slots.acquire ${scope}`);
}

it("标准 1「照列表返回的编号去释放」：编号里手写的设备名，放掉了就是放掉了，放不掉不能回成功", async () => {
  const { server } = await rig();
  const [holder] = HOLDERS;
  await take(server, BOX2_SCOPE, holder);
  const [slot] = await listed(server);
  const [entry] = slot?.holders ?? [];
  if (slot === undefined || entry === undefined) throw new Error("名额列表里没有刚占上的那个");

  const res = await release(server, slot.scope, entry.holder);
  const saidReleased = res.status === 200 && ReleasedSchema.parse(okJson(res, "slots.release")).released;
  const gone = (await held(server)).length === 0;

  // 放掉了：回 200 且 released 为 true。没放掉：不能是 200。
  expect({ saidReleased, gone, status: res.status === 200 ? "成功" : "报错" })
    .toEqual(gone ? { saidReleased: true, gone: true, status: "成功" } : { saidReleased: false, gone: false, status: "报错" });
});

const SCOPE_CASES = [
  { how: "只有 box2 的名额占着（列表里显示成 m2）", scopes: [BOX2_SCOPE] },
  { how: "两台的名额都占着", scopes: [BOX2_SCOPE, NAMED_M2_SCOPE] },
].flatMap((one) => ORDERS.map((order) => ({ ...one, order })));

it.each(SCOPE_CASES)(
  "标准 2、应该怎样「撞名直接拒绝、没放掉照实说」·放名额：$how（撞名那台 $order box2）",
  async ({ scopes, order }) => {
    const { h, server } = await rig();
    const holders = HOLDERS.slice(0, scopes.length);
    for (const [index, scope] of scopes.entries()) await take(server, scope, holders[index] ?? "");
    await addDevice(h, "m2", order);

    const res = await release(server, NAMED_M2_SCOPE, holders.at(-1) ?? "");

    expect({ ...readRefusal(res), stillHeld: await held(server) }).toEqual({ ...GOOD_REFUSAL, stillHeld: [...holders] });
  },
);

it.each(ORDERS)("标准 2、应该怎样「写明撞了哪两台、怎么改」·放名额：占用者写成 m2/终端（撞名那台 %s box2）", async (order) => {
  const { h, server } = await rig();
  await addDevice(h, "m2", order);

  const res = await release(server, BOX2_SCOPE, "m2/t71");

  expect(readRefusal(res, /rename|terminalId/iu)).toEqual(GOOD_REFUSAL);
});
