// #1388 查主机名不挡开门：没问到之前一律照「还没查到」办，检查不放宽；问到了再放行。
// 用的是临时目录里的假 tailscale，答案文件出现之前一直不回话；时间用假时钟推。造法见 server-opening-*-test-fixture.ts。
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  closeServer, closeWorlds, createWorld, openServer, statusFor, type World,
} from "./server-opening-test-fixture.ts";

const NAME = "m1.tailnet.example";
/** 现在的后台要先等满 2 秒才开门。 */
const NO_WAIT_MS = 1_000;

afterEach(closeWorlds);

const answerFile = (world: World): string => join(world.root, "tailscale-answer.json");

function worldWithHeldTailscale(): World {
  const world = createWorld([], []);
  const file = answerFile(world);
  writeFileSync(world.tailscaleBin, [
    "#!/bin/sh", "if [ \"$1\" = serve ]; then echo '{}'; exit 0; fi",
    `while [ ! -f '${file}' ]; do sleep 0.02; done`, `cat '${file}'`, "",
  ].join("\n"), { mode: 0o755 });
  world.tailscaleHolds = true;
  return world;
}

function answer(world: World): void {
  const status = {
    BackendState: "Running", MagicDNSSuffix: "tailnet.example", CurrentTailnet: { MagicDNSEnabled: true },
    CertDomains: [NAME], Self: { DNSName: `${NAME}.` },
  };
  writeFileSync(`${answerFile(world)}.tmp`, JSON.stringify(status));
  renameSync(`${answerFile(world)}.tmp`, answerFile(world));
}

it("主机名一直没问到：不等它就开门；用这个名字来的先不放行，别的陌生地址照样拒绝；问到了再放行", async () => {
  const world = worldWithHeldTailscale();
  const server = await openServer(world, NO_WAIT_MS);
  expect(await statusFor(server, "/api/agents", NAME), "名字还没问到").toBe(503);
  expect(await statusFor(server, "/api/agents", "192.0.2.7"), "陌生地址").toBe(403);
  answer(world);
  await expect.poll(() => statusFor(server, "/api/agents", NAME), { message: "问到以后", timeout: 2_000 }).toBe(200);
  expect(await statusFor(server, "/api/agents", "other.tailnet.example"), "不是自己的名字").toBe(403);
});

it("上次存着名字：不等这次问到就开门，存着的名字直接能用，别的名字不行", async () => {
  const world = worldWithHeldTailscale();
  answer(world);
  const first = await openServer(world);
  await expect.poll(() => statusFor(first, "/api/agents", NAME), { timeout: 2_000 }).toBe(200);
  await closeServer(world);
  renameSync(answerFile(world), `${answerFile(world)}.old`);
  const server = await openServer(world, NO_WAIT_MS);
  expect(await statusFor(server, "/api/agents", NAME)).toBe(200);
  // 都是拒绝：Mac 上有存着的名字就算查到了，回 403；别的平台这次还在查，回 503。
  expect([403, 503]).toContain(await statusFor(server, "/api/agents", "other.tailnet.example"));
});
