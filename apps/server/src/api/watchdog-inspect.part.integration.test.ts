// 列不出 herdr-core 终端时 `watchdog.inspect` 回 503，不回空名单（#1168）。判定本身在服务层和验收测试里测。
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { bootWatchdog, callWatchdog, claudeAt, inspectAll, stopWatchdogScenes } from "../testing/watchdog-1168-test-fixture.ts";

afterEach(stopWatchdogScenes);

it("#1168 herdr-core 列不出终端时接口回 503 BACKEND_UNAVAILABLE，不回空名单", async () => {
  const { server, scene } = await bootWatchdog({ terminals: [claudeAt("t1")] });
  expect((await inspectAll(server)).terminals.map((t) => t.address), "列得出时照常回名单").toEqual(["t1"]);
  Object.assign(scene.client, { listTerminals: () => Promise.reject(new Error("socket closed")) });
  const res = await callWatchdog(server, "inspect");
  expect(res.status).toBe(503);
  expect(parseJson(res.text, z.looseObject({ code: z.string() })).code).toBe("BACKEND_UNAVAILABLE");
  expect(res.text).not.toContain("terminals");
});
