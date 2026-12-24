// 派角色前的硬核对：设备、模型、厂商、流程节点。哪一项不过就拒派，说清原因，什么都不留下，也没有绕过的办法。
// 每一项怎么判在各自的单测里测全；这里只看接到派角色接口上之后的结果。
import { parseJson } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { REMOTE } from "./work-group-core-test-fixture.ts";
import { SINGLE_VENDOR_MODELS, type DeviceProfile } from "./work-group-devices-test-fixture.ts";
import { closeMemorySpawns, startMemorySpawn } from "./work-group-memory-spawn-test-fixture.ts";

afterEach(closeMemorySpawns);

const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);
const NOTHING = { terminals: [], sideEffects: [], slots: [] };
// 每个请求都带一个名额，起成了才会占；不带的话默认角色没有上限，「没占名额」永远成立
const slot = (role: string) => ({ slotScopes: [`resource:${REMOTE}:${role}`] });
const WORKER = { role: "worker", machine: REMOTE, name: "wk", prompt: "Implement step 1.", ...slot("worker") };
const REVIEWER = { role: "reviewer", machine: REMOTE, name: "rv", ...slot("reviewer") };
// 去掉默认备选：这里看的是主配置不行就拒派，留着会自动换到下一条
const WORKER_ALONE = '[roles.worker.fallbacks.sonnet_agy]\nremove = true\n[roles.worker.fallbacks.sonnet_claude_code]\nremove = true\n';
const REVIEWER_ALONE = '[roles.reviewer.fallbacks.carbon_gemini_app]\nremove = true\n[roles.reviewer.fallbacks.neon_agy]\nremove = true\n';
const REVIEWER_ON_GOOGLE = `${REVIEWER_ALONE}[roles.reviewer]\nai_program = "agy"\nmodel = "gemini-helium-low"\nmin_model_tier = "light"\n`;
// 审查自己也跑在 agy 上，用的是另一家的模型
const REVIEWER_ON_AGY = 'ai_program = "agy"\nmodel = "claude-sonnet-5-5-high"\n';
const NO_ROLE_RULE = "must_differ_vendor_from = []\n";

const DeviceCheckSchema = z.looseObject({
  ok: z.boolean(), machine: z.string(), checks: z.array(z.looseObject({ id: z.string(), status: z.string(), message: z.string(), fix: z.string().optional() })),
});
const SpawnedSchema = z.looseObject({ degradedToSameVendor: z.boolean(), warning: z.string().optional() });

async function checkDevice(env: Awaited<ReturnType<typeof startMemorySpawn>>) {
  const res = await env.send("POST", `/work-groups/devices/${REMOTE}/check`, {});
  expect(res.status, res.text).toBe(200);
  return parseJson(res.text, DeviceCheckSchema);
}

it("核对设备的接口逐项返回结果，全过时 ok 为 true", async () => {
  const env = await startMemorySpawn();
  const result = await checkDevice(env);
  expect(result).toMatchObject({ ok: true, machine: REMOTE });
  expect(result.checks.map((check) => [check.id, check.status])).toEqual([
    ["hc_version", "pass"], ["hc_version", "pass"], ["leak_guard_shims", "pass"], ["gitleaks", "pass"], ["private_words", "pass"],
    ["gh_auth", "pass"], ["runtime", "pass"], ["keeps_running_after_logout", "not_applicable"],
  ]);
  expect(env.wiring.spawn.devices.execsWith(REMOTE, "hc", "--version")).toHaveLength(1);
});

it.each([
  { name: "hc 过旧", broken: { hcVersion: "hc 0.1.20" }, id: "hc_version", fix: /device \\?"box2\\?" and run `hc update` there/u },
  { name: "gh 没登录", broken: { ghAuthed: false }, id: "gh_auth", fix: /gh auth login/u },
] satisfies readonly { name: string; broken: Partial<DeviceProfile>; id: string; fix: RegExp }[])("设备没过（$name）：核对接口给出修法；派角色拒派，写明是哪一项、怎么修，什么都不留下", async ({ broken, id, fix }) => {
  const env = await startMemorySpawn();
  const groupId = await env.startGroup();
  Object.assign(env.wiring.spawn.devices.profile(REMOTE), broken);
  const result = await checkDevice(env);
  expect.soft(result.ok).toBe(false);
  expect.soft(result.checks.filter((check) => check.status === "fail")).toEqual([expect.objectContaining({ id, fix: matching(fix) })]);
  const res = await env.spawn(groupId, WORKER);
  expect.soft(res.status, res.text).toBe(400);
  expect.soft(res.text).toContain(id);
  expect.soft(res.text).toMatch(fix);
  expect.soft(await env.leftovers()).toEqual(NOTHING);
});

it.each([
  { name: "设备没过", hcVersion: "hc 0.1.20" },
  { name: "设备全过", hcVersion: "hc 0.1.23" },
])("请求里带任何绕过开关都回 400，什么都不留下：$name", async ({ hcVersion }) => {
  const env = await startMemorySpawn();
  const groupId = await env.startGroup();
  env.wiring.spawn.devices.profile(REMOTE).hcVersion = hcVersion;
  for (const flag of ["skipPreflight", "force", "skipModelCheck", "allowSameVendor", "parent", "bypassChecks"]) {
    expect.soft((await env.spawn(groupId, { ...WORKER, [flag]: true })).status, flag).toBe(400);
  }
  expect(await env.leftovers()).toEqual(NOTHING);
});

it.each([
  {
    name: "角色的模型不在目标设备的列表里", toml: `${WORKER_ALONE}[roles.worker]\nmodel = "gemini-helium-ultra"\n`, body: WORKER,
    reasons: [/gemini-helium-ultra/u], modelLists: { m1: 0, box2: 1 },
  },
  {
    name: "节点要求核对模型，负责人的模型在主控机的列表里没有", toml: '[roles.lead]\nmodel = "gemini-4-neon-ultra"\n', body: { role: "lead", name: "ld", workflowNode: "dispatch", ...slot("lead") },
    reasons: [/model_id_available/u, /gemini-4-neon-ultra/u], modelLists: { m1: 1, box2: 0 },
  },
  {
    name: "节点要求比对预写测试，没给比对参数", toml: "", body: { role: "verifier", name: "vf", workflowNode: "judge", ...slot("verifier") },
    reasons: [/pretests_unchanged/u, /pretestsCommit/u], modelLists: { m1: 0, box2: 0 },
  },
  { name: "流程表里没有这个节点", toml: "", body: { ...WORKER, workflowNode: "no_such_node" }, reasons: [/no_such_node/u], modelLists: { m1: 0, box2: 0 } },
])("拒派并点名原因，什么都不留下：$name", async ({ toml, body, reasons, modelLists }) => {
  const env = await startMemorySpawn({ toml });
  const res = await env.spawn(await env.startGroup(), body);
  expect.soft(res.status, res.text).toBe(400);
  for (const reason of reasons) expect.soft(res.text).toMatch(reason);
  const listedOn = (machine: string) => env.wiring.spawn.devices.execsWith(machine, "agy", "models").length;
  expect.soft({ m1: listedOn("m1"), box2: listedOn(REMOTE) }, "只在目标设备上查模型").toEqual(modelLists);
  expect.soft(await env.leftovers()).toEqual(NOTHING);
});

it("节点要求核对模型，目标设备上有：放行", async () => {
  const env = await startMemorySpawn();
  const res = await env.spawn(await env.startGroup(), { role: "lead", name: "ld", workflowNode: "dispatch", ...slot("lead") });
  expect(res.status, res.text).toBe(200);
  expect(env.wiring.spawn.started()).toHaveLength(1);
  expect((await env.leftovers()).slots, "起成了就占一个名额").toHaveLength(1);
});

/** 组里先有一个 google 的干活角色 `role`，再派审查；`oneVendor` 是两台设备上都只列得出 google 的模型。 */
async function reviewAfterWorker(options: { readonly toml: string; readonly role?: string | undefined; readonly oneVendor?: boolean | undefined; readonly body?: Readonly<Record<string, unknown>> | undefined }) {
  const env = await startMemorySpawn({ toml: options.toml });
  if (options.oneVendor === true) for (const machine of ["m1", REMOTE]) env.wiring.spawn.devices.profile(machine).models = SINGLE_VENDOR_MODELS;
  const groupId = await env.startGroup();
  const worker = await env.spawn(groupId, { ...WORKER, role: options.role ?? "worker" });
  expect(worker.status, worker.text).toBe(200);
  expect(parseJson(worker.text, SpawnedSchema).degradedToSameVendor).toBe(false);
  return { env, groupId, review: await env.spawn(groupId, { ...REVIEWER, ...options.body }) };
}

const ALL_ON_GOOGLE = [
  WORKER_ALONE,
  '[roles.liaison]\nai_program = "agy"\nmodel = "gemini-4-neon-high"\n', '[roles.verifier]\nai_program = "agy"\nmodel = "gemini-4-neon-high"\n', REVIEWER_ON_GOOGLE,
].join("\n");
const AT_REVIEW_NODE = { workflowNode: "review" };

it.each([
  { name: "角色表要求不同家，装了两家却撞同家", toml: REVIEWER_ON_GOOGLE, reasons: [/vendor/iu, /google/u] },
  {
    name: "只装了一家，但模型也一样", toml: ALL_ON_GOOGLE.replace('model = "gemini-helium-low"', 'model = "gemini-helium-high"'), oneVendor: true,
    reasons: [/gemini-helium-high/u],
  },
  { name: "角色表没要求，审查节点自己要求", toml: REVIEWER_ON_GOOGLE + NO_ROLE_RULE, body: AT_REVIEW_NODE, reasons: [/"field":"workflowNode"/u, /vendor_differs_from_worker/u, /google/u, /peer role \\"worker\\"/u] },
  {
    name: "审查节点按角色是不是干活的来认，不认名字叫 worker", toml: REVIEWER_ON_GOOGLE + NO_ROLE_RULE, role: "worker_complex", body: AT_REVIEW_NODE,
    reasons: [/"field":"workflowNode"/u, /vendor_differs_from_worker/u, /google/u, /peer role \\"worker_complex\\"/u],
  },
])("审查跟干活的撞了就拒派并说明，不起审查终端：$name", async ({ reasons, toml, role, oneVendor, body }) => {
  const { env, review } = await reviewAfterWorker({ toml, role, oneVendor, body });
  expect.soft(review.status, review.text).toBe(400);
  for (const reason of reasons) expect.soft(review.text).toMatch(reason);
  expect.soft(env.wiring.spawn.started()).toHaveLength(1);
  expect.soft((await env.leftovers()).slots, "只有干活的占着名额").toHaveLength(1);
});

it.each([
  { name: "干活的是 worker", role: "worker", reviewer: REVIEWER_ON_AGY, listings: 2 },
  { name: "干活的是 worker_complex", role: "worker_complex", reviewer: REVIEWER_ON_AGY, listings: 2 },
  { name: "审查跑在 claude_code 上，跟干活的不撞，不再去问 agy 装了哪几家", role: "worker", reviewer: 'ai_program = "claude_code"\nmodel = "claude-opus-5-5"\n', listings: 1 },
])("审查节点上用另一家的模型就放行，不算降级：$name", async ({ role, reviewer, listings }) => {
  const { env, review } = await reviewAfterWorker({ toml: `[roles.reviewer]\n${reviewer}${NO_ROLE_RULE}`, role, body: AT_REVIEW_NODE });
  expect(review.status, review.text).toBe(200);
  expect(parseJson(review.text, SpawnedSchema).degradedToSameVendor).toBe(false);
  expect(env.wiring.spawn.started()).toHaveLength(2);
  expect((await env.leftovers()).slots, "起成的两个各占一个名额").toHaveLength(2);
  const listedOn = (machine: string) => env.wiring.spawn.devices.execsWith(machine, "agy", "models").map((exec) => exec.argv);
  const listing = ["agy", "models", "--plain"];
  expect({ m1: listedOn("m1"), box2: listedOn(REMOTE) }, "派干活的问一次；审查自己也跑在 agy 上才再问一次；都问目标设备").toEqual({ m1: [], box2: Array.from({ length: listings }, () => listing) });
});

it("只装了一家、模型不同：放行，返回里标降级并带告警，花名册或终端标签里也标出来", async () => {
  const { env, groupId, review } = await reviewAfterWorker({ toml: ALL_ON_GOOGLE, oneVendor: true });
  expect(review.status, review.text).toBe(200);
  expect(parseJson(review.text, SpawnedSchema)).toMatchObject({ degradedToSameVendor: true, warning: matching(/\S/u) });
  expect(JSON.stringify([env.wiring.spawn.started()[1]?.params.labels, env.roster(groupId)])).toMatch(/degrad/iu);
});
