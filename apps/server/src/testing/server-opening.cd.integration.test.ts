// #1388 已经有归属的终端进了还没认过的目录：先留在原处，认出来再挪，不经过「正在识别」。
import { afterEach, expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { MIN, NOW } from "../service/board-activity-1124-test-fixture.ts";
import { BOX, worker } from "../service/board-queue-lag-test-fixture.ts";
import {
  closeWorlds, createWorld, openServer, placesOf, runFor, watch, type Watch, type World,
} from "./server-opening-test-fixture.ts";

const ALPHA = "git@github.com:acme/alpha.git";
const BETA = "git@github.com:acme/beta.git";
/** 跑着 AI 的一个，和自己不在仓库里、跟着它归项目的一个。 */
const BOTH = ["m2:t1", "m2:t2"];

afterEach(closeWorlds);

/** 认完以后让 box/t1 换到 `cwd`，远程每条命令 1 秒；返回换目录以后看到的一切。 */
async function changeDirectory(cwd: string, prepare: (world: World) => void): Promise<Watch> {
  const world = createWorld([BOX], []);
  const still = { status_ms: NOW - MIN };
  world.core.terminals = [
    worker("box/t1", { ...still, cwd: "/srv/alpha" }), worker("box/t2", { ...still, cwd: "/srv/loose", parent: "box/t1" }),
  ];
  world.core.origins.set("/srv/alpha", ALPHA);
  prepare(world);
  const server = await openServer(world);
  await runFor(world, 5_000);
  const seen = watch(server);
  world.core.commandMs = 1_000;
  const moved = world.core.emit("foreground", "box/t1", { pid: 9_001, name: "claude", argv: ["claude"], cwd });
  await runFor(world, 30_000);
  await moved;
  return seen;
}

it("换到同一个仓库的子目录：一次都不挪", async () => {
  const seen = await changeDirectory("/srv/alpha/sub", (world) => { world.core.origins.set("/srv/alpha/sub", ALPHA); });
  for (const id of BOTH) expect(placesOf(seen, id).listed, id).toEqual(["alpha"]);
  expect(BOTH.flatMap((id) => placesOf(seen, id).pushed).filter((place) => place !== "alpha")).toEqual([]);
});

it("换到另一个仓库：认出来以后挪一次", async () => {
  const seen = await changeDirectory("/srv/beta", (world) => { world.core.origins.set("/srv/beta", BETA); });
  for (const id of BOTH) expect(placesOf(seen, id).listed, id).toEqual(["alpha", "beta"]);
});

it("换到的目录一直问不出来：留在原处", async () => {
  const seen = await changeDirectory("/srv/unknown", (world) => {
    world.core.origins.set("/srv/unknown", BETA);
    const answer = world.core.respond;
    world.core.respond = (params) => (params.cwd === "/srv/unknown" ? fakeHcExecResult({ code: null, timedOut: true }) : answer(params));
  });
  for (const id of BOTH) expect(placesOf(seen, id).listed, id).toEqual(["alpha"]);
});
