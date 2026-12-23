// 验收测试：起人以后把任务送到（工单「负责人用精简版 orca 起工人走不通」口径补充第三节，下面写作「口径三.N」）。
// 黑盒：真后台 + 假 herdr-core / 假设备，只经 HTTP 起人，看发给终端的字、终端、名册、名额、凭证和目录。
// 假核心的状态随时间变，见 work-groups-spawn-delivery-test-fixture.ts；60 秒、15 秒用假时间快进，不真等。
import { afterEach, expect, it, vi } from "vitest";
import { statusAndCode, type ApiResult } from "../device-pairing-test-fixture.ts";
import { runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { SINGLE_VENDOR_MODELS } from "./work-groups-855-device-test-fixture.ts";
import {
  REMOTE, bootSpawn, spawn, spawnOk, stagedAssets, startedRun, tokenStatus, workerBody,
} from "./work-groups-855-test-fixture.ts";
import { AGY_MODELS, bootWiring, createWiringHarness, runWiringCleanups } from "./work-groups-910-test-fixture.ts";
import {
  createDeliveryHarness, footprint, rosterOf, rpcError, spawnTimed, stillStarting, worktreeInput,
  type DeliveryHarness, type Phase, type SendStep,
} from "./work-groups-spawn-delivery-test-fixture.ts";

afterEach(async () => {
  vi.useRealTimers();
  await runWiringCleanups();
  await runCleanups();
});

const PROMPT = "**先看工单，再动手。**做完跑 `pnpm test`，结果贴在 PR 里：\n1. 只改 `apps/server`；\n2. don't push to \"main\".";
const WORKER = '[roles.worker]\nmax_concurrent_per_project = 2\naccount_alias = "agy-helium"\n';
/** 配置里的自定义程序；不写 status_reporting 就是「不报状态」。 */
const HOMEBREW = [
  "[ai_programs.homebrew]", 'mode = "cli"', 'adapter = "custom"', 'command = ["homebrew-ai"]', 'model_vendor_rules = { gemini = "google" }',
].join("\n");
const TREE = worktreeInput("wk-delivery");

const at = (seconds: number, state: Phase["state"], turn?: number): Phase => ({ afterMs: seconds * 1_000, state, ...(turn !== undefined ? { turn } : {}) });

async function bootGroup(h: DeliveryHarness, roles: string = WORKER) {
  const { server } = await bootSpawn(h, { roles });
  const { groupId } = await startGroup(server);
  return { server, groupId };
}

function body(overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return workerBody({ prompt: PROMPT, ...overrides });
}

function textsSentTo(h: DeliveryHarness, address: string): readonly string[] {
  return h.core.sendsTo(address).map((send) => send.text);
}

function expectBetween(value: number, min: number, max: number, label: string): void {
  const text = `${label}：${String(value)} 毫秒，应在 ${String(min)}–${String(max)} 之间`;
  expect(value, text).toBeGreaterThanOrEqual(min);
  expect(value, text).toBeLessThanOrEqual(max);
}

interface GoodCase {
  readonly name: string;
  readonly plan: readonly Phase[];
  readonly steps?: readonly SendStep[];
  readonly attempts: number;
  readonly state: Phase["state"];
  readonly notBeforeMs: number;
}

const DELIVERED: readonly GoodCase[] = [
  { name: "口径三.1：先没状态、再在干，等到空闲才发", plan: [at(1, "unreported"), at(3, "working"), at(8, "idle")], attempts: 1, state: "idle", notBeforeMs: 8_000 },
  { name: "口径三.1：第 55 秒才报「做完」也算能收字，60 秒之内一直等", plan: [at(55, "done")], attempts: 1, state: "done", notBeforeMs: 55_000 },
  {
    name: "口径三.3：发话报 unavailable 且写明 still starting 的再试，直到打进去", plan: [at(1, "idle")],
    steps: [{ error: stillStarting() }, { error: stillStarting() }], attempts: 3, state: "idle", notBeforeMs: 1_000,
  },
  {
    name: "口径三.4：started=false，第 10 秒状态变成在干，算送到，不补发", plan: [at(1, "idle")],
    steps: [{ started: false, then: [at(0, "idle"), at(10, "working")] }], attempts: 1, state: "idle", notBeforeMs: 1_000,
  },
  {
    name: "口径三.4：started=false，状态还是空闲但轮次前进了，算送到，不补发", plan: [at(1, "idle")],
    steps: [{ started: false, then: [at(0, "idle", 1), at(10, "idle", 2)] }], attempts: 1, state: "idle", notBeforeMs: 1_000,
  },
];

for (const c of DELIVERED) it(`${c.name}；任务原文恰好送到一次，发之前名册已登记`, async () => {
  const h = await createDeliveryHarness();
  const { server, groupId } = await bootGroup(h);
  h.delivery.plan = c.plan;
  h.delivery.sendSteps = [...(c.steps ?? [])];
  const registered: boolean[] = [];
  h.delivery.onAttempt = ({ address }) => { registered.push(rosterOf(h, groupId).members.some((m) => m.address === address)); };
  spawnOk(await spawnTimed(h, server, groupId, body()), c.name);
  const run = startedRun(h);
  expect(textsSentTo(h, run.address), "只发 prompt 原文，不重复发章程，也不发第二遍").toEqual([PROMPT]);
  expect(h.delivery.attempts.map((a) => a.state)).toEqual(Array.from({ length: c.attempts }, () => c.state));
  expectBetween(h.delivery.attempts[0]?.atMs ?? -1, c.notBeforeMs, 60_000, "第一次发话的时刻");
  expect(registered, "发话时名册里已有这个人").toEqual(Array.from({ length: c.attempts }, () => true));
  expect(rosterOf(h, groupId).members).toHaveLength(1);
  expect(await tokenStatus(server, stagedAssets(h, run).token), "送到以后凭证照常可用").toBe(200);
});

const SCREEN_TOP = "SCREEN-TOP-MARK";
const SCREEN_END = "Do you trust the files in this folder? SCREEN-END-MARK";
const LONG_SCREEN = [SCREEN_TOP, ...Array.from({ length: 600 }, () => `old output ${"x".repeat(80)}`), SCREEN_END].join("\n");

interface BadCase {
  readonly name: string;
  readonly plan: readonly Phase[];
  readonly steps?: readonly SendStep[];
  /** 发了几次话（最少、最多）。 */
  readonly attempts: readonly [number, number];
  readonly delivered: number;
  /** 什么时候该撤（终端起来以后的毫秒数）。 */
  readonly stop: readonly [number, number];
  /** 报错里要写明的当时状态。 */
  readonly says: RegExp;
}

const FAILED: readonly BadCase[] = [
  { name: "口径三.2：停在弹框或提问上（blocked），不发", plan: [at(3, "blocked")], attempts: [0, 0], delivered: 0, stop: [3_000, 10_000], says: /blocked/iu },
  { name: "口径三.2：报错（error），不发", plan: [at(1, "working"), at(3, "error")], attempts: [0, 0], delivered: 0, stop: [3_000, 10_000], says: /error/iu },
  { name: "口径三.2：程序退出，不发", plan: [at(3, "exited")], attempts: [0, 0], delivered: 0, stop: [3_000, 10_000], says: /exit|finished/iu },
  {
    name: "口径三.2：60 秒还没报出状态，不发", plan: [at(0, "unreported")], attempts: [0, 0], delivered: 0, stop: [55_000, 66_000],
    says: /60 ?s|no status|not report|never report|unreported|unknown|without report/iu,
  },
  {
    name: "口径三.3：一直 still starting，再试到 60 秒为止", plan: [at(1, "idle")], steps: Array.from({ length: 2_000 }, () => ({ error: stillStarting() })),
    attempts: [2, 2_000], delivered: 0, stop: [50_000, 66_000], says: /still starting|not settled/iu,
  },
  {
    name: "口径三.3：unavailable 但没写 still starting，不重发", plan: [at(1, "idle")], steps: [{ error: rpcError("unavailable", "delivery link lost") }],
    attempts: [1, 1], delivered: 0, stop: [1_000, 20_000], says: /delivery link lost|unavailable/iu,
  },
  {
    name: "口径三.3：发话的连接断了（可能已经送到），不重发", plan: [at(1, "idle")], steps: [{ error: new Error("connection closed before reply") }],
    attempts: [1, 1], delivered: 0, stop: [1_000, 20_000], says: /connection closed|confirm/iu,
  },
  {
    name: "口径三.4：started=false 之后 15 秒里没开始干、轮次也没动，不补发", plan: [at(1, "idle")], steps: [{ started: false }],
    attempts: [1, 1], delivered: 1, stop: [15_000, 22_000], says: /idle|not start|did ?n[o']t start|never start/iu,
  },
];

function expectDeliveryError(res: ApiResult, says: RegExp): void {
  expect(statusAndCode(res).code, `应报 BACKEND_UNAVAILABLE：HTTP ${String(res.status)} ${res.text.slice(0, 400)}`).toBe("BACKEND_UNAVAILABLE");
  expect(res.status).toBeGreaterThanOrEqual(500);
  expect(res.text, "写明任务没送到，或无法确认").toMatch(/not (?:be |been |yet )?(?:deliver|sent|receiv)|n't (?:be )?(?:deliver|sent|send)|undelivered|(?:cannot|can't|could not|unable to|not) (?:be )?(?:confirm|deliver|send)|unconfirmed|fail\w* to (?:deliver|send|confirm)/iu);
  expect(res.text, "写明当时的状态").toMatch(says);
  expect(res.text, "写明下一步怎么办").toMatch(/retry|try again|again|re-?run|re-?spawn/iu);
  expect(res.text, "带屏幕最后几行").toContain("SCREEN-END-MARK");
  expect(res.text, "屏幕只带最后几行").not.toContain(SCREEN_TOP);
  expect(res.text.length, "屏幕内容要限长").toBeLessThan(8_000);
}

for (const c of FAILED) it(`${c.name}；口径三.6：整个撤掉并报错`, async () => {
  const h = await createDeliveryHarness();
  const { server, groupId } = await bootGroup(h);
  const before = await footprint(h, server, groupId);
  h.delivery.plan = c.plan;
  h.delivery.sendSteps = [...(c.steps ?? [])];
  h.delivery.screen = LONG_SCREEN;
  const res = await spawnTimed(h, server, groupId, body({ worktree: TREE }));
  expectDeliveryError(res, c.says);
  const run = startedRun(h);
  expect(h.delivery.attempts.length, "发话次数").toBeGreaterThanOrEqual(c.attempts[0]);
  expect(h.delivery.attempts.length, "发话次数").toBeLessThanOrEqual(c.attempts[1]);
  expect(textsSentTo(h, run.address)).toHaveLength(c.delivered);
  const [min, max] = c.stop;
  expectBetween(h.delivery.stoppedAtMs.get(run.address) ?? -1, min, max, "撤掉终端的时刻");
  const assets = stagedAssets(h, run);
  expect(await footprint(h, server, groupId), "名册（人、工作目录、待清目录）、名额、终端都回到起之前").toEqual(before);
  expect(await tokenStatus(server, assets.token), "凭证已吊销").toBe(401);
  expect(h.spawn.leftovers(REMOTE, assets.dir), "角色目录已清掉").toEqual([]);
  expect(h.spawn.devices.execsWith(REMOTE, "worktree", "add", TREE.worktreePath), "这次确实新建过工作目录").toHaveLength(1);
  expect(h.spawn.devices.fs.get(REMOTE, TREE.worktreePath), "这次新建的工作目录已撤掉").toBeUndefined();
});

it("口径三.6：撤掉失败的人时，原来就有的人、名额、工作目录和它们在名册里的记录都不动", async () => {
  const h = await createDeliveryHarness();
  const { server, groupId } = await bootGroup(h);
  const kept = worktreeInput("wk-kept");
  const gone = worktreeInput("wk-gone");
  spawnOk(await spawnTimed(h, server, groupId, body({ name: "wk-kept", worktree: kept })), "first worker");
  const roster = rosterOf(h, groupId);
  // 另一条登记还在、目录已被人手工删掉的工作目录：这次在同一路径上重建，撤掉时只删目录，原来的登记留着。
  const [entry] = roster.worktrees;
  expect(entry, "第一个人的工作目录应已登记").toBeDefined();
  h.core.writeDocDirect(`owg-${groupId}`, { ...roster, worktrees: [...roster.worktrees, { ...entry, worktreePath: gone.worktreePath, branch: gone.branch }] });
  const before = await footprint(h, server, groupId);
  const keptToken = stagedAssets(h, startedRun(h)).token;
  h.delivery.plan = [at(2, "blocked")];
  const res = await spawnTimed(h, server, groupId, body({ name: "wk-second", worktree: gone }));
  expect(statusAndCode(res).code, res.text.slice(0, 400)).toBe("BACKEND_UNAVAILABLE");
  expect(await footprint(h, server, groupId)).toEqual(before);
  expect(h.spawn.devices.fs.get(REMOTE, kept.worktreePath), "原来的工作目录还在").toBeDefined();
  expect(h.spawn.devices.fs.get(REMOTE, gone.worktreePath), "这次重建的目录撤掉").toBeUndefined();
  expect(await tokenStatus(server, keptToken), "原来那个人的凭证照常可用").toBe(200);
});

it("口径三.6（现在就绿，防误伤）：指定的工作目录本来就在时起人被拒，目录不动、不起终端", async () => {
  const h = await createDeliveryHarness();
  const { server, groupId } = await bootGroup(h);
  const before = await footprint(h, server, groupId);
  h.spawn.devices.fs.mkdir(REMOTE, TREE.worktreePath, 0o755);
  const res = await spawn(server, groupId, body({ worktree: TREE }));
  expect(res.status, res.text.slice(0, 400)).toBeGreaterThanOrEqual(400);
  expect(h.spawn.runs).toEqual([]);
  expect(h.spawn.devices.fs.get(REMOTE, TREE.worktreePath), "原来就有的工作目录不能删").toBeDefined();
  expect(await footprint(h, server, groupId)).toEqual(before);
});

const UNSURE = /(?:sent|deliver\w*)[^"]*(?:cannot|can't|could not|unable|not)[^"]*(?:confirm|verif)|(?:cannot|can't|could not|unable)[^"]*(?:confirm|verif)[^"]*(?:sent|deliver|receiv)|已发出[^"]*无法确认/iu;

it("口径三.5：配置里不报状态的自定义程序直接发（still starting 照样再试），成功时在 warning 里写明已发出、无法确认收到，原有的告警还在", async () => {
  const h = await createDeliveryHarness();
  const google = [HOMEBREW, WORKER, "[roles.reviewer]", 'ai_program = "homebrew"', 'model = "gemini-helium-low"', 'min_model_tier = "light"', 'must_differ_vendor_from = ["worker"]'];
  const others = ["liaison", "verifier", "researcher", "side_reviewer", "prototyper"].flatMap((id) => [`[roles.${id}]`, 'ai_program = "agy"', 'model = "gemini-4-neon-high"']);
  // 默认备选里的 Claude Code 会接手，也会让设备上算有两家：都去掉。
  const noClaude = ["worker", "reviewer"].flatMap((id) => [`[roles.${id}.fallbacks.sonnet_claude_code]`, "remove = true"]);
  const { server, groupId } = await bootGroup(h, [...google, ...others, ...noClaude].join("\n"));
  for (const machine of ["m1", REMOTE]) h.spawn.devices.profile(machine).models = SINGLE_VENDOR_MODELS;
  spawnOk(await spawnTimed(h, server, groupId, body({ prompt: undefined })), "worker without a task");
  h.delivery.plan = [at(0, "unreported")];
  h.delivery.sendSteps = [{ error: stillStarting() }];
  const out = spawnOk(await spawnTimed(h, server, groupId, body({ role: "reviewer", name: "rv-homebrew" })), "custom reviewer");
  expect(textsSentTo(h, startedRun(h, 1).address)).toEqual([PROMPT]);
  expect(h.delivery.attempts.map((a) => a.state)).toEqual(["unreported", "unreported"]);
  expectBetween(h.delivery.attempts[0]?.atMs ?? -1, 0, 2_000, "没法判断状态，不必先等 60 秒");
  expect(out.warning ?? "").toMatch(UNSURE);
  expect(out.degradedToSameVendor).toBe(true);
  expect(out.warning ?? "", "同厂商降级的告警不能被盖掉").toMatch(/degraded/iu);
});

it("口径三.5：自定义程序在配置里写了会报状态（osc7501）的，照样先等状态，停在弹框上不发", async () => {
  const h = await createDeliveryHarness();
  const custom = `${HOMEBREW}\nstatus_reporting = "osc7501"\n[roles.worker]\nai_program = "homebrew"\n`;
  const { server, groupId } = await bootGroup(h, custom);
  h.delivery.plan = [at(3, "blocked")];
  const res = await spawnTimed(h, server, groupId, body());
  expect(statusAndCode(res).code, res.text.slice(0, 400)).toBe("BACKEND_UNAVAILABLE");
  expect(h.delivery.attempts).toEqual([]);
});

it("口径三（现在就绿，防误伤）：没带 prompt 的不发，也不等状态", async () => {
  const h = await createDeliveryHarness();
  const { server, groupId } = await bootGroup(h);
  h.delivery.plan = [at(0, "unreported")];
  const out = spawnOk(await spawnTimed(h, server, groupId, body({ prompt: undefined })), "spawn without prompt");
  expect(out.warning).toBeUndefined();
  expect(h.delivery.attempts).toEqual([]);
  expect(rosterOf(h, groupId).members).toHaveLength(1);
});

it("口径三（现在就绿，防误伤）：桌面版 Gemini 自己读任务文件，带了 prompt 也不发", async () => {
  const h = await createWiringHarness();
  h.wiring.prepareMac(REMOTE);
  const server = await bootWiring(h, { toml: [AGY_MODELS, "[roles.worker]", 'invocation = "gemini_app"', 'ai_program = "gemini_app"'].join("\n") });
  const { groupId } = await startGroup(server);
  spawnOk(await spawn(server, groupId, body({ name: "wk-gem" })), "spawn gemini_app");
  expect(h.wiring.roleRuns()).toHaveLength(1);
  expect(h.core.sends).toEqual([]);
});
