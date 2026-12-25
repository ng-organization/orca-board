// 真后台（startServer）把配置里的绑定、角色表、流程表和设备核对都接到了派角色上：不过就拒派、不留东西，过了才起。
// 各种不过的情形在 work-group-spawn-gates、work-group-spawn-binding、work-group-pinned-tables 三份里测全，这里只证明接上了。
import { afterAll, beforeAll, expect, it } from "vitest";
import { startGroup } from "./work-group-api-test-fixture.ts";
import { LOCAL_CORE_ID, REMOTE, REMOTE_ID } from "./work-group-core-test-fixture.ts";
import { VERSION_PROBE } from "./work-group-memory-spawn-test-fixture.ts";
import { AGY_MODELS, binding, call, runCleanups } from "./work-group-server-test-fixture.ts";
import { spawn, workerBody } from "./work-group-spawn-test-fixture.ts";
import { NOTHING_LEFT, bootWiring, createWiringHarness, leftovers, type WiringHarness } from "./work-group-wiring-test-fixture.ts";
import type { RunningServer } from "../index.ts";

// 负责人、工人都写了并发上限，起成了才会占名额；不写的话「没占名额」永远成立。工人在三条用例里一共起 4 个
const BASE = [
  // 去掉默认备选：这里看的是主配置不行就拒派，留着会自动换到下一条
  '[roles.reviewer.fallbacks.carbon_gemini_app]\nremove = true\n[roles.reviewer.fallbacks.neon_agy]\nremove = true\n',
  AGY_MODELS, '[roles.lead]\nmodel = "gemini-4-neon-ultra"\nmax_concurrent_per_project = 1', binding(REMOTE_ID, "agy-helium", "agy_swap", "5"), binding(LOCAL_CORE_ID, "agy-helium", "agy_swap", "8"),
];
const BEFORE = [...BASE, '[roles.reviewer]\nai_program = "agy"\nmodel = "gemini-4-neon-high"\nmust_differ_vendor_from = []', '[roles.worker]\naccount_alias = "agy-helium"\nmax_concurrent_per_project = 4', "[workflow.review]\nchecks = []"].join("\n");
const AFTER = [...BASE, '[roles.reviewer]\nai_program = "agy"\nmodel = "gemini-4-neon-high"\nmust_differ_vendor_from = ["worker"]', '[roles.worker]\naccount_alias = "agy-helium"\nmax_concurrent_per_project = 4\nmodel = "gemini-helium-low"', '[workflow.review]\nchecks = ["vendor_differs_from_worker"]'].join("\n");
const REVIEW = { role: "reviewer", machine: REMOTE, workflowNode: "review" };

let h: WiringHarness;
let server: RunningServer;
let groupId: string;

beforeAll(async () => {
  h = await createWiringHarness();
  server = await bootWiring(h, { toml: BEFORE });
  groupId = (await startGroup(server)).groupId;
});
afterAll(runCleanups);

it("设备、模型、流程节点、绕过开关：哪一样不过都拒派，什么都不留下", async () => {
  const profile = h.wiring.spawn.devices.profile(REMOTE);
  profile.hcVersion = "hc 0.1.20";
  const checked = await call(server, "POST", `/work-groups/devices/${REMOTE}/check`, {});
  expect.soft([checked.status, checked.text]).toEqual([200, expect.stringMatching(/"ok":false.*device \\\\?"m2\\\\?" and run `hc update` there/u)]);
  const oldHc = await spawn(server, groupId, workerBody());
  expect.soft([oldHc.status, oldHc.text]).toEqual([400, expect.stringMatching(/hc_version.*device \\\\?"m2\\\\?" and run `hc update` there/u)]);
  expect.soft((await spawn(server, groupId, workerBody({ force: true }))).status).toBe(400);
  profile.hcVersion = "hc 0.1.23";
  const noModel = await spawn(server, groupId, { role: "lead", name: "ld", workflowNode: "dispatch" });
  expect.soft([noModel.status, noModel.text]).toEqual([400, expect.stringMatching(/model_id_available.*gemini-4-neon-ultra/u)]);
  const left = await leftovers(h, server);
  expect.soft({ ...left, sideEffects: left.sideEffects.filter((effect) => !effect.endsWith(VERSION_PROBE)) }).toEqual(NOTHING_LEFT);
  expect.soft(h.wiring.spawn.runs).toEqual([]);
});

it("都过了才起：远端和本机各按自己的 herdr-core 设备编号命中绑定", async () => {
  const before = h.wiring.spawn.started().length;
  const statuses = [(await spawn(server, groupId, workerBody())).status, (await spawn(server, groupId, workerBody({ machine: "m1", name: "wk-local" }))).status];
  expect.soft(statuses).toEqual([200, 200]);
  expect.soft((await leftovers(h, server)).slots, "起成的两个各占一个名额").toHaveLength(2);
  expect.soft(h.wiring.spawn.started().slice(before).map((run) => [run.params.on, ...run.params.argv.slice(0, 3)])).toEqual([
    [REMOTE, "agy-swap", "run", "5"], [undefined, "agy-swap", "run", "8"],
  ]);
});

it("改表后换空数据目录重启：旧组按起组时的表走，新组按新表走", async () => {
  await server.stop();
  server = await bootWiring(h, { toml: AFTER });
  const before = h.wiring.spawn.started().length;
  const fresh = (await startGroup(server)).groupId;
  const statuses: number[] = [];
  for (const [group, tag] of [[groupId, "old"], [fresh, "new"]] as const) {
    statuses.push((await spawn(server, group, workerBody({ name: `wk-${tag}-2` }))).status, (await spawn(server, group, { ...REVIEW, name: `rv-${tag}` })).status);
  }
  expect.soft(statuses).toEqual([200, 200, 200, 400]);
  expect.soft(h.wiring.spawn.started().slice(before).map((run) => run.params.labels?.["orca.model"])).toEqual(["gemini-helium-high", "gemini-4-neon-high", "gemini-helium-low"]);
});
