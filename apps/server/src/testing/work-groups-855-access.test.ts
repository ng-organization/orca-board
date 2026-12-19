// 验收测试：#855（#746 M1c-2）标准 2——workGroups.spawn 的权限隔离与主控机固定规则（ADR 0026 第 1 节）。
// 黑盒：真后台 + 假 herdr-core（#805 夹具外包 #855 派角色端口），只经 HTTP 调用、只看 terminal.run / file.write 有没有发生。
// 能不能派按角色表 can_spawn_children 判定（代码只硬认 liaison），不按角色名。
import { afterEach, expect, it } from "vitest";
import { runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import {
  REMOTE, REMOTE_ID, bootSpawn, createSpawnHarness, expectRefused, roleToken, spawn, spawnOk, workerBody,
} from "./work-groups-855-test-fixture.ts";

afterEach(runCleanups);

/** 说明「须在主控机 m1」；\b 防组号随机后缀里碰巧出现的 m1 误中。 */
const NAMES_MASTER = /\bm1\b/u;
const CAPTAIN_ROLE = [
  "[roles.captain]", "layer = 2", 'display_name = "Captain"', 'summary = "Custom role that may spawn children for #855."',
  'invocation = "cli"', 'ai_program = "agy"', 'model = "gemini-4-neon-high"', "can_spawn_children = true", 'tool_policy = "read_only"', "",
  "[roles.lead]", "can_spawn_children = false", "",
].join("\n");

it("#855 标准2：交办人与本组 can_spawn_children 角色（负责人）调 spawn 放行，各起一个终端", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody({ name: "wk-owner" })), "owner spawn");
  spawnOk(await spawn(server, groupId, workerBody({ name: "wk-lead" }), roleToken(server, "lead", groupId)), "lead spawn");
  expect(h.spawn.started().map((run) => run.params.labels?.["orca.name"])).toEqual(["wk-owner", "wk-lead"]);
});

it("#855 标准2：本组非 can_spawn_children 角色（工人、审查）与别组负责人调 spawn 一律 403，不签凭证、不起终端", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  const other = await startGroup(server);
  const callers: readonly (readonly [string, string])[] = [
    ["worker of this group", roleToken(server, "worker", groupId)],
    ["reviewer of this group", roleToken(server, "reviewer", groupId)],
    ["lead of another group", roleToken(server, "lead", other.groupId)],
  ];
  const statuses: { readonly caller: string; readonly status: number }[] = [];
  for (const [caller, token] of callers) {
    statuses.push({ caller, status: (await spawn(server, groupId, workerBody(), token)).status });
  }
  expect(statuses).toEqual(callers.map(([caller]) => ({ caller, status: 403 })));
  expect(h.spawn.runs).toEqual([]);
  expect(h.spawn.writes).toEqual([]);
});

it("#855 标准2：can_spawn_children 由角色表决定而非角色名——自定义可起下级的角色能派，把 lead 改成不可起下级后它被 403", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { roles: CAPTAIN_ROLE });
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody(), roleToken(server, "captain", groupId)), "captain spawn");
  expect((await spawn(server, groupId, workerBody({ name: "wk-2" }), roleToken(server, "lead", groupId))).status).toBe(403);
  expect(h.spawn.started()).toHaveLength(1);
});

it("#855 标准2：liaison 与 can_spawn_children 角色（lead、dispatcher）硬拒派往远端设备，AI 程序 default_machine 指向远端也一样，并说明须在 m1", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { agy: `default_machine = "${REMOTE_ID}"` });
  const { groupId } = await startGroup(server);
  for (const role of ["lead", "dispatcher", "liaison"]) {
    expectRefused(await spawn(server, groupId, { role, machine: REMOTE, name: `${role}-remote`, ticket: 855 }), `${role} → ${REMOTE}`, NAMES_MASTER);
  }
  expect(h.spawn.runs).toEqual([]);
  expect(h.spawn.writes).toEqual([]);
});

it("#855 标准2：自定义 can_spawn_children 角色同样固定在 m1，派往远端被拒", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { roles: CAPTAIN_ROLE });
  const { groupId } = await startGroup(server);
  expectRefused(await spawn(server, groupId, { role: "captain", machine: REMOTE, name: "captain-remote" }), "captain → box2", NAMES_MASTER);
  expect(h.spawn.runs).toEqual([]);
});

it("#855 标准2：负责人不写 machine 时不继承 AI 程序指向远端的 default_machine——要么起在 m1，要么拒派并说明，绝不派到远端", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { agy: `default_machine = "${REMOTE_ID}"` });
  const { groupId } = await startGroup(server);
  const res = await spawn(server, groupId, { role: "lead", name: "lead-default", ticket: 855 });
  const placed = h.spawn.started().map((run) => run.params.on ?? "m1");
  const outcome = res.status === 200 ? `started on ${placed.join(",")}` : `refused ${String(res.status)}: ${res.text}`;
  expect(outcome).toMatch(/^(?:started on m1$|refused 4(?!01|04)\d\d: [\s\S]*\bm1\b)/u);
  expect(h.spawn.runs.filter((run) => run.params.on !== undefined && run.params.on !== "m1")).toEqual([]);
});

it("#855 标准2：工人照 AI 程序 default_machine（机器 id）派往对应远端设备，terminal.run 的 on 用设备名", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { agy: `default_machine = "${REMOTE_ID}"` });
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, { role: "worker", name: "wk-default", ticket: 855 }), "worker default machine");
  expect(h.spawn.started().map((run) => run.params.on)).toEqual([REMOTE]);
});
