// 放名额没放掉要照实报错，不能回成功。经真后台、真 HTTP。
import { afterEach, expect, it } from "vitest";
import { acquire, release } from "./work-group-api-test-fixture.ts";
import { addDevice } from "./work-group-device-name-clash-test-fixture.ts";
import { boot, createHarness, okJson, runCleanups } from "./work-group-server-test-fixture.ts";

afterEach(runCleanups);

it.each([
  { how: "这个编号下没人占", scope: "resource:box2:other", holder: "m1:t71" },
  { how: "占着的是别人", scope: "resource:box2:gemini_app", holder: "m1:t72" },
])("$how：回 400，原来的名额不动", async ({ scope, holder }) => {
  const h = await createHarness();
  const { server } = await boot(h);
  await h.core.addTerminal("m1:t71");
  okJson(await acquire(server, "resource:box2:gemini_app", "m1:t71"), "slots.acquire");

  const res = await release(server, scope, holder);

  expect([res.status, res.text]).toEqual([400, expect.stringContaining("Nothing was released")]);
  expect(okJson(await release(server, "resource:box2:gemini_app", "m1:t71"), "slots.release")).toMatchObject({ released: true });
});

it.each(["m1", "m2"])("远端设备名叫 %s 时，项目名额编号里的代号照常放得掉", async (name) => {
  const h = await createHarness();
  const { server } = await boot(h);
  await h.core.addTerminal("m1:t71");
  const scope = `project:local:${name}:0123456789abcdef`;
  okJson(await acquire(server, scope, "m1:t71"), "slots.acquire");
  await addDevice(h, name, "after");

  expect(okJson(await release(server, scope, "m1:t71"), "slots.release")).toMatchObject({ released: true });
});
