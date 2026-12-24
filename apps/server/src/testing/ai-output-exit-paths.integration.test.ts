// 返回里家目录洗成了 `~`，调用方会原样传回来。`~` 交给 git 是个普通的目录名，会在执行目录里建出叫 `~` 的目录：
// 主控机上按它的家目录展开；拿不到家目录的设备，动任何东西之前就拒掉。经真后台、真 HTTP。
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { expandHomePathInputs, refuseUnexpandableHomePath } from "../service/ai-output-exit.ts";
import { startGroup } from "./work-group-api-test-fixture.ts";
import { call, okJson, runCleanups } from "./work-group-server-test-fixture.ts";
import { worktreeInput } from "./work-groups-spawn-delivery-test-fixture.ts";
import { bootSpawn, createSpawnHarness, spawn, spawnOk, workerBody, type SpawnHarness } from "./work-group-spawn-test-fixture.ts";

afterEach(runCleanups);

const REFUSAL = 'A path starting with "~" can only be used when the target is the master machine (machine "m1"). Nothing was done. Pass an absolute path instead.';

/** 匹配器的类型是 any，收成 unknown 再放进对象里。 */
const objectWith = (shape: object): unknown => expect.objectContaining(shape);

const WorktreesSchema = z.looseObject({
  workGroup: z.looseObject({ worktrees: z.array(z.looseObject({ repoPath: z.string(), worktreePath: z.string() })) }),
});

function tree(root: string): Record<string, string> {
  return { originUrl: worktreeInput("a").originUrl, repoPath: `${root}/repos/widget`, worktreePath: `${root}/trees/a`, branch: "feat/a" };
}

/** 起一个带工作目录的工人，再从 `workGroups.get` 读回（洗过的）那两条路径。 */
async function spawnThenRead(machine: string, rootOf: (h: SpawnHarness) => string) {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  const worktree = tree(rootOf(h));
  spawnOk(await spawn(server, groupId, workerBody({ machine, worktree })), "spawn");
  const read = WorktreesSchema.parse(okJson(await call(server, "GET", `/work-groups/${groupId}`), "workGroups.get"));
  const [washed] = read.workGroup.worktrees;
  if (washed === undefined) throw new Error("花名册里没有工作目录");
  const echoed = { ...worktree, repoPath: washed.repoPath, worktreePath: washed.worktreePath };
  return { h, server, groupId, worktree, echoed };
}

/** 交给设备执行的参数里，凡是以 `~` 开头的。 */
function tildeArgs(h: SpawnHarness): readonly string[] {
  return h.spawn.devices.execs.flatMap((exec) => exec.argv.filter((arg) => arg === "~" || arg.startsWith("~/")));
}

it("主控机：返回的路径原样传回起人，按主控机的家目录展开，没有建出叫 ~ 的目录", async () => {
  // 主控机的家目录就是隔离出来的数据目录。
  const masterHome = (h: SpawnHarness): string => join(h.root, readdirSync(h.root).find((name) => name.startsWith("home-")) ?? "");
  const { h, server, groupId, worktree, echoed } = await spawnThenRead("m1", masterHome);
  expect([echoed.repoPath, echoed.worktreePath]).toEqual(["~/repos/widget", "~/trees/a"]);
  const before = h.spawn.devices.execs.length;
  spawnOk(await spawn(server, groupId, workerBody({ machine: "m1", name: "wk-again", worktree: echoed })), "spawn again");
  expect(tildeArgs(h)).toEqual([]);
  const used = h.spawn.devices.execs.slice(before).flatMap((exec) => exec.argv);
  expect(used).toContain(worktree["repoPath"]);
});

it("远端设备和没写设备：返回的路径原样传回起人被拒，什么都没动", async () => {
  const { h, server, groupId, echoed } = await spawnThenRead("box2", () => "/home/dev");
  expect([echoed.repoPath, echoed.worktreePath]).toEqual(["~/repos/widget", "~/trees/a"]);
  const before = { execs: h.spawn.devices.execs.length, runs: h.spawn.runs.length };
  for (const machine of ["box2", undefined]) {
    const res = await spawn(server, groupId, workerBody({ machine, name: "wk-again", worktree: echoed }));
    expect([res.status, parseJson(res.text, z.unknown())]).toEqual([400, expect.objectContaining({
      code: "INVALID_INPUT", message: REFUSAL, data: objectWith({ params: { field: "worktree.repoPath" } }),
    })]);
  }
  expect({ execs: h.spawn.devices.execs.length, runs: h.spawn.runs.length }).toEqual(before);
  expect(tildeArgs(h)).toEqual([]);
});

const LOGGER = { getSanitizerContext: () => ({ homeDir: "/srv/people/alice/", hostName: "secret-workstation" }) };

it("cwd 只用在起在主控机上的开组和调度：不写设备也展开；起人的三个路径要写明 m1", () => {
  expect(expandHomePathInputs({ cwd: "~" }, LOGGER)).toEqual({ cwd: "/srv/people/alice" });
  expect(expandHomePathInputs({ machine: "m1", cwd: "~/w", pretests: { repoPath: "~/r" } }, LOGGER))
    .toEqual({ machine: "m1", cwd: "/srv/people/alice/w", pretests: { repoPath: "/srv/people/alice/r" } });
  const untouched = { cwd: "/abs/~/x", worktree: { repoPath: "~other/r" }, pretests: { repoPath: "~/r" } };
  expect(expandHomePathInputs(untouched, LOGGER)).toEqual(untouched);
  for (const input of [{ cwd: "~/w", machine: "box2" }, { pretests: { repoPath: "~/r" } }, { worktree: { worktreePath: "~" } }]) {
    expect(() => { refuseUnexpandableHomePath(input, LOGGER); }, JSON.stringify(input)).toThrow(REFUSAL);
  }
  for (const input of [{ cwd: "~/w" }, { machine: "m1", worktree: { repoPath: "~/r" } }, { worktree: { repoPath: "/abs" } }]) {
    expect(() => { refuseUnexpandableHomePath(input, LOGGER); }, JSON.stringify(input)).not.toThrow();
  }
  // 拿不到清洗表的日志实例给不出家目录。
  expect(() => { refuseUnexpandableHomePath({ cwd: "~/w" }, {}); }).toThrow(REFUSAL);
});
