// #1388 后台重启：先开门答话，认项目、查主机名都放到开门以后。这里看「开门要多久」和「一台机器不回话会不会拖累别的」。
// 起真的后台，底下是假 herdr-core（同一条连接一次只跑一条远程命令），时间全用假时钟推，造法见 server-opening-*-test-fixture.ts。
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { MIN, NOW, iso } from "../service/board-activity-1124-test-fixture.ts";
import { BOX, BOX_B, DONE, worker } from "../service/board-queue-lag-test-fixture.ts";
import type { MachineMood } from "./server-opening-core-test-fixture.ts";
import {
  agentOf, closeServer, closeWorlds, createWorld, openServer, rowsOf, runFor, timeUntil, type World,
} from "./server-opening-test-fixture.ts";

const LOCAL = 90;
const REMOTE = 60;
const PROMPT_MS = 1_000;
const WORKING_SINCE = NOW - 180 * MIN;

afterEach(closeWorlds);

const addresses = (prefix: string, count: number): string[] => [...Array(count).keys()].map((i) => `${prefix}t${String(i + 1)}`);
const folderOf = (address: string): string => `/srv/${address.replace("/", "-")}`;

/** 150 个 AI：本机 90 个在同一个目录，box 上 60 个各有各的目录；`isRepo` 说远端的目录是不是 git 仓库。 */
function fleet(isRepo: boolean, more: readonly HerdrTerminal[] = []): World {
  const world = createWorld([BOX, BOX_B], []);
  const remote = addresses("box/", REMOTE);
  world.core.terminals = [
    ...addresses("", LOCAL).map((a) => worker(a, { cwd: join(world.root, "local") })),
    ...remote.map((a) => worker(a, { cwd: folderOf(a) })), ...more,
  ];
  if (isRepo) for (const a of remote) world.core.origins.set(folderOf(a), "git@github.com:acme/alpha.git");
  return world;
}

const placesIn = (rows: readonly (readonly [string, string])[], machine: string): string[] =>
  [...new Set(rows.filter(([, id]) => id.startsWith(`${machine}:`)).map(([place]) => place))];

it.each([
  { folders: "都是没认过的 git 仓库", isRepo: true, ends: "alpha" },
  { folders: "都不是 git 仓库", isRepo: false, ends: "other" },
])("60 个远端目录$folders，远程每次 1 秒：3 秒内答话，150 个全在；没认出来的先放「正在识别」，认完各归各位", async ({ isRepo, ends }) => {
  const world = fleet(isRepo);
  world.core.commandMs = 1_000;
  const server = await openServer(world);
  expect(rowsOf(server)).toHaveLength(LOCAL + REMOTE);
  expect(placesIn(rowsOf(server), "m2")).toEqual(["resolving"]);
  world.core.commandMs = 0;
  await runFor(world, 3_000);
  expect([placesIn(rowsOf(server), "m1"), placesIn(rowsOf(server), "m2")]).toEqual([["other"], [ends]]);
});

it.each<{ readonly how: string; readonly mood: MachineMood }>([
  { how: "每条命令都超时", mood: "timed_out" },
  { how: "什么都不回", mood: "silent" },
])("一台远端$how：照样 3 秒内答话，它的终端留在「正在识别」、不标停住；别的机器照样认项目、照样更新", async ({ mood }) => {
  const others = addresses("box-b/", 10);
  const world = fleet(true, others.map((a) => worker(a, { cwd: folderOf(a) })));
  for (const a of others) world.core.origins.set(folderOf(a), "git@github.com:acme/beta.git");
  world.core.commandMs = 100;
  world.core.moods.set(BOX.name, mood);
  const server = await openServer(world);
  expect(rowsOf(server)).toHaveLength(LOCAL + REMOTE + others.length);
  await runFor(world, 10_000);
  const rows = rowsOf(server);
  expect([placesIn(rows, "m1"), placesIn(rows, "m2"), placesIn(rows, "m3")]).toEqual([["other"], ["resolving"], ["beta"]]);
  const unread = agentOf(server, "m2:t1");
  expect(unread).toMatchObject({ status: "working", statusSince: iso(WORKING_SINCE), anomaly: null });
  expect(unread, "没读过就不带动静时间，页面照状态时间显示").not.toHaveProperty("lastActivityAt");
  world.core.setStatus("t1", DONE);
  world.core.setStatus("box-b/t1", DONE);
  const lagMs = await timeUntil(world, () =>
    agentOf(server, "m1:t1")?.status === "new_reply" && agentOf(server, "m3:t1")?.status === "new_reply", PROMPT_MS);
  expect(lagMs, "别的机器的状态晚了多少毫秒").toBeLessThanOrEqual(PROMPT_MS);
});

it.each([
  { damage: "内容是乱的", ruin: (file: string) => { writeFileSync(file, "{ not json"); } },
  { damage: "读不出来", ruin: (file: string) => { rmSync(file); mkdirSync(file); } },
])("存档文件$damage：当成没存，照样 3 秒内答话，之后重新认出来", async ({ ruin }) => {
  const world = fleet(true);
  const plain = addresses("box/", 10).map(folderOf);
  for (const folder of plain) world.core.origins.delete(folder);
  const before = await openServer(world);
  await runFor(world, 3_000);
  const { stateDir } = before.config.paths;
  await closeServer(world);
  const archives = readdirSync(stateDir).filter((name) => name.endsWith(".json"));
  expect(archives.length).toBeGreaterThan(0);
  for (const name of archives) ruin(join(stateDir, name));

  world.core.commandMs = 1_000;
  const server = await openServer(world);
  expect(rowsOf(server)).toHaveLength(LOCAL + REMOTE);
  world.core.commandMs = 0;
  await runFor(world, 3_000);
  expect(placesIn(rowsOf(server), "m2").sort()).toEqual(["alpha", "other"]);
});
