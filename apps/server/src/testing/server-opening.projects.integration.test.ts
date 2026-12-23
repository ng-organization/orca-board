// #1388 重启以后项目归属：上次认过的目录直接在原处，次序不变；没认过的先放「正在识别」，认出来挪一次、只挪一次。
// 从外面看：起一次后台、关掉、同一份数据再起一次，每次推送后都看整张列表。造法见 server-opening-*-test-fixture.ts。
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { MIN, NOW } from "../service/board-activity-1124-test-fixture.ts";
import { BOX, worker } from "../service/board-queue-lag-test-fixture.ts";
import type { MachineMood } from "./server-opening-core-test-fixture.ts";
import {
  closeServer, closeWorlds, createWorld, openServer, placesOf, rowsOf, runFor, watch, type Watch, type World,
} from "./server-opening-test-fixture.ts";

const ALPHA = "git@github.com:acme/alpha.git";
const BETA = "git@github.com:acme/beta.git";
type Rows = ReturnType<typeof rowsOf>;

afterEach(closeWorlds);

const range = (count: number): string[] => [...Array(count).keys()].map((i) => String(i + 1));
/** 状态都是 1 分钟前的，看的是归属，不掺「停住」。 */
const ai = (address: string, cwd: string, patch: Partial<HerdrTerminal> = {}): HerdrTerminal =>
  worker(address, { cwd, status_ms: NOW - MIN, ...patch });
/** 没跑 AI 的普通终端。 */
const shell = (address: string, cwd: string): HerdrTerminal =>
  ai(address, cwd, { argv: ["zsh"], status: null, status_ms: null, reported: false });

/** 本机和远端都有：git 目录、不是 git 的目录、普通终端，还有一个自己不在仓库里、跟着上级归项目的。 */
function mixedWorld(): World {
  const world = createWorld([BOX], []);
  const local = join(world.root, "local");
  world.core.terminals = [
    ...range(5).map((n) => ai(`t${n}`, local)), shell("t6", local),
    ...range(6).map((n) => ai(`box/t${n}`, `/srv/alpha-${n}`)), ...range(4).map((n) => ai(`box/t1${n}`, `/srv/beta-${n}`)),
    ...range(6).map((n) => ai(`box/t2${n}`, `/srv/plain-${n}`)), ...range(4).map((n) => shell(`box/t3${n}`, `/srv/shell-${n}`)),
    ai("box/t40", "/srv/child", { parent: "box/t1" }),
  ];
  for (const n of range(6)) world.core.origins.set(`/srv/alpha-${n}`, ALPHA);
  for (const n of range(4)) world.core.origins.set(`/srv/beta-${n}`, BETA);
  return world;
}

/** 起一次、认完、关掉；返回关掉前的列表。 */
async function earlierRun(world: World): Promise<Rows> {
  const server = await openServer(world);
  await runFor(world, 5_000);
  const rows = rowsOf(server);
  await closeServer(world);
  return rows;
}

/** 每次看到的整张列表，去掉连着重复的。 */
function differentLists(seen: Watch, keep: (id: string) => boolean = () => true): Rows[] {
  const lists = seen.lists.map((rows) => rows.filter(([, id]) => keep(id)));
  return lists.filter((rows, index) => JSON.stringify(rows) !== JSON.stringify(lists[index - 1]));
}

const placeIn = (rows: Rows, id: string): string | undefined => rows.find((row) => row[1] === id)?.[0];

it("同一批终端重启，远程每次 1 秒：一开门就都在原来的项目里，之后每次推送归属和次序都不变", async () => {
  const world = mixedWorld();
  const before = await earlierRun(world);
  expect(["m2:t1", "m2:t11", "m2:t21", "m2:t31", "m2:t40", "m1:t1", "m1:t6"].map((id) => placeIn(before, id)))
    .toEqual(["alpha", "beta", "other", "other", "alpha", "other", "other"]);
  world.core.commandMs = 1_000;
  const seen = watch(await openServer(world));
  await runFor(world, 40_000);
  expect(differentLists(seen)).toEqual([before]);
  expect(before.filter(([place, id]) => placesOf(seen, id).pushed.some((pushed) => pushed !== place)), "推送里到过别处的").toEqual([]);
});

it.each<{ readonly how: string; readonly mood: MachineMood }>([
  { how: "每条命令都超时", mood: "timed_out" },
  { how: "什么都不回", mood: "silent" },
])("重启时远端$how：认过的照样 3 秒内列在原处，一直不挪", async ({ mood }) => {
  const world = mixedWorld();
  const before = await earlierRun(world);
  world.core.moods.set(BOX.name, mood);
  const seen = watch(await openServer(world));
  await runFor(world, 40_000);
  expect(differentLists(seen)).toEqual([before]);
});

it("关掉以后新开的：先在「正在识别」，认出来各挪一次；老的归属和次序不受影响", async () => {
  const world = mixedWorld();
  const before = await earlierRun(world);
  world.core.terminals = [
    ...world.core.terminals, ai("box/t51", "/srv/new-repo"), ai("box/t52", "/srv/new-plain"), shell("box/t53", "/srv/new-shell"),
  ];
  world.core.origins.set("/srv/new-repo", BETA);
  world.core.commandMs = 1_000;
  const seen = watch(await openServer(world));
  await runFor(world, 60_000);
  expect(placesOf(seen, "m2:t51").listed).toEqual(["resolving", "beta"]);
  expect(placesOf(seen, "m2:t52").listed).toEqual(["resolving", "other"]);
  expect(placesOf(seen, "m2:t53").listed).toEqual(["resolving", "other"]);
  expect(["m2:t51", "m2:t52", "m2:t53"].filter((id) => placesOf(seen, id).pushed.length > 2), "推送里来回挪的").toEqual([]);
  expect(differentLists(seen, (id) => placeIn(before, id) !== undefined)).toEqual([before]);
});

it("存着「不是 git 仓库」的目录后来建了仓库：开门时先在原处，后台核完挪到对的项目，只挪一次", async () => {
  const world = mixedWorld();
  const before = await earlierRun(world);
  world.core.origins.set("/srv/plain-1", ALPHA);
  world.core.origins.set("/srv/shell-1", BETA);
  world.core.commandMs = 1_000;
  const seen = watch(await openServer(world));
  await runFor(world, 60_000);
  expect(placesOf(seen, "m2:t21").listed).toEqual(["other", "alpha"]);
  expect(placesOf(seen, "m2:t31").listed).toEqual(["other", "beta"]);
  const moved = new Set(["m2:t21", "m2:t31"]);
  expect(differentLists(seen, (id) => !moved.has(id))).toEqual([before.filter(([, id]) => !moved.has(id))]);
});
