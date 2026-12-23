// 验收测试：#855（#746 M1c-2）标准 3——派活前安全 / 模型 / 厂商硬核对，不提供绕过开关（ADR 0026 第 2、3 节）。
// 黑盒：真后台 + 假设备（work-groups-855-device-test-fixture.ts 按真机命令应答），只经 HTTP 调用。
// 「装了几家模型厂商」按目标设备上 model_check_command 列出的模型所属厂商算；单厂商场景同时把角色表的模型都改成同一家。
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import type { RunningServer } from "../index.ts";
import { call, okJson, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { SINGLE_VENDOR_MODELS } from "./work-groups-855-device-test-fixture.ts";
import {
  REMOTE, bootSpawn, createSpawnHarness, expectRefused, spawn, spawnOk, startedRun, workerBody, type SpawnHarness,
} from "./work-groups-855-test-fixture.ts";

afterEach(runCleanups);

const DeviceCheckSchema = z.looseObject({
  ok: z.boolean(),
  machine: z.string(),
  checks: z.array(z.looseObject({ id: z.string(), status: z.string(), message: z.string(), fix: z.string().optional() })),
});
const REQUIRED_CHECKS: readonly string[] = ["hc_version", "leak_guard_shims", "gitleaks", "private_words", "gh_auth", "runtime"];
const REVIEWER_ON_AGY = '[roles.reviewer]\nai_program = "agy"\nmodel = "gemini-helium-low"\nmin_model_tier = "light"\n';
const ALL_GOOGLE_ROLES = [
  '[roles.liaison]\nai_program = "agy"\nmodel = "gemini-4-neon-high"\n',
  '[roles.verifier]\nai_program = "agy"\nmodel = "gemini-4-neon-high"\n',
  REVIEWER_ON_AGY,
].join("\n");
const BYPASS_FLAGS: readonly string[] = ["skipPreflight", "force", "skipModelCheck", "allowSameVendor", "parent", "bypassChecks"];

async function checkDevice(server: RunningServer, machine: string): Promise<z.infer<typeof DeviceCheckSchema>> {
  return DeviceCheckSchema.parse(okJson(await call(server, "POST", `/work-groups/devices/${machine}/check`, {}), `checkDevice ${machine}`));
}

it("#855 标准3：POST /work-groups/devices/box2/check 返回逐项预检结果，全部通过时 ok=true", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const result = await checkDevice(server, REMOTE);
  expect(result.machine).toBe(REMOTE);
  expect(result.checks.map((item) => item.id)).toEqual(expect.arrayContaining([...REQUIRED_CHECKS]));
  expect(result.checks.filter((item) => item.status === "fail")).toEqual([]);
  expect(result.ok).toBe(true);
  expect(h.spawn.devices.execsWith(REMOTE, "hc", "--version").length, "须在目标设备上核对 hc 版本").toBeGreaterThan(0);
});

interface PreflightFailure {
  readonly label: string;
  readonly id: string;
  readonly fix: RegExp;
  readonly breakIt: (h: SpawnHarness) => void;
}

const PREFLIGHT_FAILURES: readonly PreflightFailure[] = [
  {
    label: "远端 hc 过旧", id: "hc_version", fix: /hc machine update box2/u,
    breakIt: (h) => { h.spawn.devices.profile(REMOTE).hcVersion = "hc 0.1.20"; },
  },
  {
    label: "远端 gh 未登录", id: "gh_auth", fix: /gh auth login/u,
    breakIt: (h) => { h.spawn.devices.profile(REMOTE).ghAuthed = false; },
  },
];

for (const failure of PREFLIGHT_FAILURES) {
  it(`#855 标准3：${failure.label}时设备核对 ok=false 并给修法；spawn 拒派、回传失败项，不签凭证不起终端`, async () => {
    const h = await createSpawnHarness();
    const { server } = await bootSpawn(h);
    const { groupId } = await startGroup(server);
    failure.breakIt(h);
    const result = await checkDevice(server, REMOTE);
    expect(result.ok).toBe(false);
    const failed = result.checks.filter((item) => item.status === "fail");
    expect(failed.map((item) => item.id)).toContain(failure.id);
    expect(failed.find((item) => item.id === failure.id)?.fix ?? "").toMatch(failure.fix);
    const res = await spawn(server, groupId, workerBody());
    expectRefused(res, `spawn while ${failure.id} fails`, new RegExp(failure.id, "u"));
    expect(res.text, "拒派时回传修法").toMatch(failure.fix);
    expect(h.spawn.runs).toEqual([]);
    expect(h.spawn.writes).toEqual([]);
  });
}

it("#855 标准3：spawn 请求体不收任何绕过开关——预检不过时带 skipPreflight / force 等也一律 400，不起终端", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h);
  const { groupId } = await startGroup(server);
  h.spawn.devices.profile(REMOTE).hcVersion = "hc 0.1.20";
  const statuses: { readonly flag: string; readonly status: number }[] = [];
  for (const flag of BYPASS_FLAGS) statuses.push({ flag, status: (await spawn(server, groupId, workerBody({ [flag]: true }))).status });
  expect(statuses).toEqual(BYPASS_FLAGS.map((flag) => ({ flag, status: 400 })));
  expect(h.spawn.runs).toEqual([]);
});

it("#855 标准3：角色的固定模型编号不在目标设备可用模型列表里时拒派并点名该模型，核对在目标设备上做", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { roles: '[roles.worker]\nmodel = "gemini-helium-ultra"\n' });
  const { groupId } = await startGroup(server);
  expectRefused(await spawn(server, groupId, workerBody()), "model not on box2", /gemini-helium-ultra/u);
  expect(h.spawn.devices.execsWith(REMOTE, "agy", "models").length, "须在 box2 上跑 model_check_command").toBeGreaterThan(0);
  expect(h.spawn.runs).toEqual([]);
  expect(h.spawn.writes).toEqual([]);
});

it("#855 标准3：must_differ_vendor_from——装了两家厂商时，审查与本组工人撞同家（google）拒派并说明厂商冲突", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { roles: REVIEWER_ON_AGY });
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody()), "worker spawn");
  const res = await spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv-855", ticket: 855 });
  expectRefused(res, "reviewer same vendor as worker", /vendor|厂商/iu);
  expect(h.spawn.started()).toHaveLength(1);
});

it("#855 标准3：只装一家厂商时照决定第 50 条③放行同家不同模型，返回 degradedToSameVendor: true 与告警，并在花名册或终端标签标出", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { roles: ALL_GOOGLE_ROLES });
  for (const machine of ["m1", REMOTE]) h.spawn.devices.profile(machine).models = SINGLE_VENDOR_MODELS;
  const { groupId } = await startGroup(server);
  expect(spawnOk(await spawn(server, groupId, workerBody()), "worker spawn").degradedToSameVendor).toBe(false);
  const reviewer = spawnOk(await spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv-855", ticket: 855 }), "reviewer spawn");
  expect(reviewer.degradedToSameVendor).toBe(true);
  expect(reviewer.warning ?? "", "须带降级告警").not.toBe("");
  const marked = JSON.stringify(startedRun(h, 1).params.labels ?? {}) + JSON.stringify(h.core.readDoc(`owg-${groupId}`).value);
  expect(marked, "降级须在花名册或终端标签里显式标出").toMatch(/degrad/iu);
});

it("#855 标准3：同一厂商连模型都一样时，即使只装一家也拒派", async () => {
  const h = await createSpawnHarness();
  const { server } = await bootSpawn(h, { roles: ALL_GOOGLE_ROLES.replace('model = "gemini-helium-low"', 'model = "gemini-helium-high"') });
  for (const machine of ["m1", REMOTE]) h.spawn.devices.profile(machine).models = SINGLE_VENDOR_MODELS;
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, workerBody()), "worker spawn");
  expectRefused(await spawn(server, groupId, { role: "reviewer", machine: REMOTE, name: "rv-855", ticket: 855 }), "reviewer same model", /gemini-helium-high/u);
  expect(h.spawn.started()).toHaveLength(1);
});
