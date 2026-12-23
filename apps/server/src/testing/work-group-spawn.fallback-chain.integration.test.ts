// #1366 验收测试（一）：起角色时按「主配置 → order 升序的备选」逐条试，第一条现在能起的就起。
// 黑盒：真后台 + 假 herdr-core / 假设备（#805、#855 夹具），只经 HTTP 起角色，看返回、花名册、终端标签与名额。
//
// 花名册成员与 POST /work-groups/{id}/spawn 的返回都带（字段名照工单）：
//   modelTier          "strong" | "medium" | "light"：实际生效模型的档位
//   rootRoleId         extends 链最上面那个角色 id；没有 extends 就是自己
//   fallbackSelection  { selected, skipped }，严格两个键：
//     selected  用上的备选 id；用主配置起的为 null
//     skipped   排在它前面、没用上的候选，按尝试顺序：[{ candidate: 备选 id（主配置为 null）, reason }]；一条没跳过时为 []；
//               每条只写一个原因；「只剩一家」时要回头再看一遍，写最后那遍没用它的原因
//     reason    when_not_matched | same_vendor_conflict | same_model_conflict | below_min_model_tier
//               | no_account_available | command_not_installed | model_not_available
//   只放备选 id 与原因码，不放账号短名、用量、路径、设备名、报错原文（ADR 0032 §3.7）；号的跳过依据仍在 accountSelection。
//   起失败时没有成员可记：返回 4xx，说明里逐条写备选 id 与原因，并追加花名册 recentSelectionFailures。
//
// 设备：m1 上 agy 与 claude_code 都装了（两家厂商）；box2 只装了 agy，而且只有 google 的模型（只剩一家）。
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WorkGroupRosterDocSchema } from "@orca-board/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";
import { loadServerConfig } from "../adapters/config.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, RemoteExecParams } from "../adapters/herdr-types.ts";
import { statusAndCode } from "../device-pairing-test-fixture.ts";
import type { RunningServer } from "../index.ts";
import { toAddress } from "./work-groups-805-core-test-fixture.ts";
import { boot, okJson, runCleanups, startGroup } from "./work-groups-805-test-fixture.ts";
import { REMOTE, allSlotRefs, createSpawnHarness, expectRefused, roleToken, spawn, type SpawnHarness } from "./work-groups-855-test-fixture.ts";

const CLAUDE_MODELS = "claude-sonnet-5-5\nclaude-opus-5-5\n";
const PRETEST_FILE = "apps/x/pre-written.test.ts";
const PRETESTS = { repoPath: "/srv/orca/repos/repo", pretestsCommit: "a".repeat(40), headCommit: "b".repeat(40) };

function role(id: string, main: readonly string[], fallbacks: Readonly<Record<string, readonly string[]>> = {}): string {
  return [
    `[roles.${id}]`, "layer = 2", `display_name = "${id}"`, `summary = "${id}"`, 'charter = "Do the assigned task."', 'invocation = "cli"', 'tool_policy = "read_only"', ...main,
    ...Object.entries(fallbacks).flatMap(([fid, lines]) => [`[roles.${id}.fallbacks.${fid}]`, ...lines]),
  ].join("\n");
}

function agy(model: string, ...extra: readonly string[]): readonly string[] {
  return ['ai_program = "agy"', `model = "${model}"`, ...extra];
}

function claude(model: string, ...extra: readonly string[]): readonly string[] {
  return ['ai_program = "claude_code"', `model = "${model}"`, ...extra];
}

function binding(alias: string, adapter: "agy_swap" | "cswap", ref: number): string {
  return ["[[account_bindings]]", 'machine_id = "m1"', `account_alias = "${alias}"`, `adapter = "${adapter}"`, `account_ref = "${String(ref)}"`].join("\n");
}

const ON_BOX2 = `machine = "${REMOTE}"`;

const ORCHESTRATION = [
  '[ai_programs.claude_code]\nmodel_check_command = ["claude", "models"]',
  // 备选故意不按 order 的先后写：按书写顺序试会先撞上 third。
  role("chain", claude("claude-sonnet-5-5", 'account_alias = "cc-full"', 'min_model_tier = "light"'), {
    third: ["order = 30", ...claude("claude-opus-5-5", 'account_alias = "cc-free"')],
    first: ["order = 10", ...agy("gemini-helium-high", 'account_alias = "agy-full"')],
    second: ["order = 20", ...agy("gemini-4-neon-high", 'account_alias = "agy-free"')],
  }),
  role("every_reason", agy("gemini-helium-ultra", ON_BOX2), {
    no_program: ["order = 1", ...claude("claude-sonnet-5-5")],
    no_peer: ["order = 2", 'when = { peer_vendor_is = { role = "worker", vendor = "google" } }', ...agy("gemini-helium-high")],
    usable: ["order = 3", ...agy("gemini-4-neon-high")],
  }),
  role("one_vendor", claude("claude-opus-5-5", ON_BOX2, 'must_differ_vendor_from = ["worker"]', 'min_model_tier = "light"'), {
    too_low: ["order = 1", ...agy("gemini-helium-high")],
    twin: ["order = 2", ...agy("gemini-4-neon-high")],
    other_model: ["order = 3", ...agy("gemini-4-carbon-high")],
  }),
  role("other_vendor_full", claude("claude-opus-5-5", 'account_alias = "cc-full"', 'must_differ_vendor_from = ["worker"]', "max_concurrent_per_project = 5"), {
    google_alt: ["order = 1", ...agy("gemini-4-neon-high", 'account_alias = "agy-free"')],
  }),
  role("shared_pool", agy("claude-sonnet-5-5-high", 'account_alias = ["agy-p1", "agy-p2"]', 'must_differ_vendor_from = ["worker"]', "max_concurrent_per_project = 5"), {
    google: ["order = 1", ...agy("gemini-4-neon-high")],
  }),
  role("guarded", agy("gemini-helium-high", 'account_alias = "agy-full"'), {
    tampered: ["order = 1", ...agy("gemini-4-neon-high", 'account_alias = "agy-free"')],
    clean_repo: ["order = 2", ON_BOX2, ...claude("claude-sonnet-5-5")],
    clean_google: ["order = 3", ON_BOX2, ...agy("gemini-4-neon-high")],
  }),
  role("plain", agy("gemini-helium-high", 'account_alias = ["agy-full", "agy-free"]')),
  role("plain_full", agy("gemini-helium-high", 'account_alias = "agy-full"')),
  binding("agy-full", "agy_swap", 1), binding("agy-free", "agy_swap", 2), binding("agy-p1", "agy_swap", 3), binding("agy-p2", "agy_swap", 4),
  binding("cc-full", "cswap", 1), binding("cc-free", "cswap", 2),
].join("\n");

/** 查额度命令的输出（公开标准格式）：1 号两个窗口都用满，其余空着。 */
function quotaJson(accountIds: readonly number[]): string {
  const used = (pct: number) => ({ status: "measured", usedPct: pct, resetsAt: null });
  return JSON.stringify({
    orcaQuotaSchemaVersion: 1,
    accounts: accountIds.map((id) => ({ accountId: String(id), active: false, planLabel: "Pro", fiveHour: used(id === 1 ? 100 : 5), sevenDay: used(id === 1 ? 100 : 5) })),
  });
}

function script(dir: string, name: string, stdout: string): string {
  const bin = join(dir, name);
  writeFileSync(bin, `#!/bin/sh\ncat <<'JSON'\n${stdout}\nJSON\n`, "utf8");
  chmodSync(bin, 0o755);
  return bin;
}

/** 预写测试在 m1 的仓库里被改过，在 box2 的仓库里没动过。 */
function pretestsGit(machine: string, argv: readonly string[]): string {
  const ref = argv.find((arg) => /^[ab]{40}/u.test(arg))?.slice(0, 40) ?? "";
  if (argv.includes("rev-parse")) return `${ref}\n`;
  if (argv.includes("cat-file")) return `tree ${"c".repeat(40)}\n\npre-written tests\n`;
  const touched = machine === "m1" && ref === PRETESTS.headCommit;
  return `100644 blob ${(touched ? "e" : "d").repeat(40)}\t${PRETEST_FILE}\0`;
}

function withInstalledPrograms(inner: HerdrClientPort): HerdrClientPort {
  const exec = (params: RemoteExecParams) => {
    const machine = params.onLocalCore === true ? "m1" : params.machineName;
    if (params.argv.includes("--no-replace-objects")) return Promise.resolve(fakeHcExecResult({ stdout: pretestsGit(machine, params.argv) }));
    if (!["claude", "cswap"].some((bin) => params.argv.includes(bin))) return inner.execOnMachine(params);
    return Promise.resolve(fakeHcExecResult(machine === "m1" ? { stdout: CLAUDE_MODELS } : { code: 127, stderr: "claude: command not found\n" }));
  };
  return { ...inner, execOnMachine: exec };
}

let h: SpawnHarness;
let server: RunningServer;

beforeAll(async () => {
  h = await createSpawnHarness();
  h.spawn.devices.profile(REMOTE).models = ["gemini-helium-high", "gemini-4-neon-high", "gemini-4-carbon-high"];
  const home = join(h.root, "chain-home");
  mkdirSync(join(home, "config"), { recursive: true });
  writeFileSync(join(home, "config", "orchestration.toml"), `${ORCHESTRATION}\n`, "utf8");
  const quota = { agy: script(h.root, "fake-agy-quota", quotaJson([1, 2, 3, 4])), claude_code: script(h.root, "fake-claude-quota", quotaJson([1, 2])) };
  writeFileSync(join(home, "config", "config.toml"), Object.entries(quota).map(([id, bin]) => `[providers.${id}]\nquota_command = ["${bin}"]\n`).join("\n"), "utf8");
  // 写明假的 tailscale，后台就碰不到这台机器上真的 Tailscale。
  const tailscale = script(h.root, "fake-tailscale", '{"BackendState":"Stopped"}');
  const config = loadServerConfig({ env: { ORCA_HOME: home, ORCA_PORT: "0", ORCA_TAILSCALE_BIN: tailscale }, homeDir: home });
  ({ server } = await boot(h, undefined, { client: withInstalledPrograms(h.spawn.client), dispatch: h.spawn.dispatch }, { config }));
});

afterAll(runCleanups);

const RosterSchema = z.looseObject({
  members: z.array(z.looseObject({ terminalId: z.string(), role: z.string() })),
  recentSelectionFailures: z.array(z.looseObject({ role: z.string(), code: z.string(), message: z.string() })).default([]),
});

function rosterOf(groupId: string): z.infer<typeof RosterSchema> {
  const doc = h.core.readDoc(`owg-${groupId}`).value;
  expect(WorkGroupRosterDocSchema.safeParse(doc).error?.message, "花名册须仍过契约").toBeUndefined();
  return RosterSchema.parse(doc);
}

const TerminalSchema = z.looseObject({ terminalId: z.string() });

/** 起 `roleId`，返回接口输出、花名册里的那个成员、终端标签。 */
async function spawned(groupId: string, roleId: string) {
  const output = TerminalSchema.parse(okJson(await spawn(server, groupId, { role: roleId, name: roleId }), `spawn ${roleId}`));
  const member = rosterOf(groupId).members.find((m) => m.terminalId === output.terminalId);
  const run = h.spawn.started().find((r) => r.address === toAddress(output.terminalId));
  return { output, member, labels: run?.params.labels ?? {}, on: run?.params.on ?? "m1" };
}

let peers = 0;
/** 组里已有一个在跑的工人，实际用的程序和模型写在终端标签上。 */
async function addWorker(groupId: string, aiProgram: string, model: string): Promise<void> {
  peers += 1;
  await h.core.addTerminal(`m1:t${String(900 + peers)}`, { group: groupId, "orca.role": "worker", "orca.provider": aiProgram, "orca.model": model });
}

/** 没起任何终端，也没多占名额。 */
async function expectNothingLeft(act: () => Promise<void>): Promise<void> {
  const before = { runs: h.spawn.runs.length, slots: await allSlotRefs(server) };
  await act();
  expect({ runs: h.spawn.runs.length, slots: await allSlotRefs(server) }).toEqual(before);
}

it("#1366 标准1：主配置和第一备选的号全满时，按 order 自动切到第二备选；返回、花名册、终端标签都是实际生效的那条", async () => {
  const { groupId } = await startGroup(server);
  const { output, member, labels } = await spawned(groupId, "chain");
  const effective = {
    role: "chain", aiProgram: "agy", model: "gemini-4-neon-high", modelTier: "medium", rootRoleId: "chain",
    fallbackSelection: {
      selected: "second",
      skipped: [{ candidate: null, reason: "no_account_available" }, { candidate: "first", reason: "no_account_available" }],
    },
  };
  expect(output).toMatchObject(effective);
  expect(member).toMatchObject(effective);
  expect(output["fallbackSelection"], "只有备选 id 与原因码，不多带别的").toStrictEqual(effective.fallbackSelection);
  expect(labels).toMatchObject({ "orca.provider": "agy", "orca.model": "gemini-4-neon-high", "orca.account": "agy-free" });
});

it("#1366 要做1：模型没有、程序没装、when 没命中（组里还没有工人）都跳到下一条，原因逐条记下", async () => {
  const { groupId } = await startGroup(server);
  const { output, member, on } = await spawned(groupId, "every_reason");
  const fallbackSelection = {
    selected: "usable",
    skipped: [
      { candidate: null, reason: "model_not_available" },
      { candidate: "no_program", reason: "command_not_installed" },
      { candidate: "no_peer", reason: "when_not_matched" },
    ],
  };
  expect(output).toMatchObject({ model: "gemini-4-neon-high", fallbackSelection });
  expect(member).toMatchObject({ fallbackSelection });
  expect(on).toBe(REMOTE);
});

const RosterDocSchema = z.looseObject({ pinnedTables: z.looseObject({ roles: z.array(z.looseObject({ id: z.string() })) }) });

/** 配置加载时就拦低于最低档的候选；这里直接抬高本组锁定的最低档，造出运行时才碰到的那种。 */
function raiseMinTier(groupId: string, roleId: string, tier: string): void {
  const doc = RosterDocSchema.parse(h.core.readDoc(`owg-${groupId}`).value);
  const roles = doc.pinnedTables.roles.map((entry) => (entry.id === roleId ? { ...entry, minModelTier: tier } : entry));
  h.core.writeDocDirect(`owg-${groupId}`, { ...doc, pinnedTables: { ...doc.pinnedTables, roles } });
}

it("#1366 标准4：设备上只装了一家时，按顺序取同家、不同模型、不低于最低档的那条，标 degradedToSameVendor", async () => {
  const { groupId } = await startGroup(server);
  raiseMinTier(groupId, "one_vendor", "medium");
  await addWorker(groupId, "agy", "gemini-4-neon-high");
  const { output, member, labels } = await spawned(groupId, "one_vendor");
  const effective = {
    aiProgram: "agy", model: "gemini-4-carbon-high", modelTier: "strong", degradedToSameVendor: true,
    fallbackSelection: {
      selected: "other_model",
      skipped: [
        { candidate: null, reason: "command_not_installed" },
        { candidate: "too_low", reason: "below_min_model_tier" },
        { candidate: "twin", reason: "same_model_conflict" },
      ],
    },
  };
  expect(output).toMatchObject(effective);
  expect(member).toMatchObject(effective);
  expect(labels).toMatchObject({ "orca.model": "gemini-4-carbon-high", "orca.vendor.degraded": "true" });
});

it("#1366 标准4、要做5：另一家只是额度满时不降成同家，起角色失败，说明里逐条写原因，recentSelectionFailures 有记录，不留终端和名额", async () => {
  const { groupId } = await startGroup(server);
  await addWorker(groupId, "agy", "gemini-helium-high");
  await expectNothingLeft(async () => {
    const res = await spawn(server, groupId, { role: "other_vendor_full", name: "blocked" });
    expectRefused(res, "other vendor only out of quota", /no_account_available|quota_exhausted/u);
    expect(res.text, "点名没起来的备选").toContain("google_alt");
    expect(res.text, "说明它为什么没起").toMatch(/same_vendor_conflict|shares vendor/u);
  });
  expect(rosterOf(groupId).recentSelectionFailures.map((f) => f.role)).toContain("other_vendor_full");
});

it("#1366 标准6：跳过的候选不留下占着的号和名额——下一条照样挑到同一个池里的第一个号，名额只占一份", async () => {
  const { groupId } = await startGroup(server);
  await addWorker(groupId, "claude_code", "claude-opus-5-5");
  const slotsBefore = await allSlotRefs(server);
  const { output, labels } = await spawned(groupId, "shared_pool");
  expect(output).toMatchObject({
    model: "gemini-4-neon-high", accountSelection: { selectedAlias: "agy-p1" },
    fallbackSelection: { selected: "google", skipped: [{ candidate: null, reason: "same_vendor_conflict" }] },
  });
  expect(labels["orca.account"]).toBe("agy-p1");
  const added = (await allSlotRefs(server)).filter((ref) => !slotsBefore.includes(ref));
  expect(added.map(toAddress)).toEqual([toAddress(output.terminalId)]);
});

it("#1366 标准5：预写测试被改过时立刻停下，不去试后面仓库干净的备选", async () => {
  const { groupId } = await startGroup(server);
  await expectNothingLeft(async () => {
    const res = await spawn(server, groupId, { role: "guarded", name: "guarded", workflowNode: "implement", pretests: PRETESTS });
    expectRefused(res, "pretests tampered", /pretests_unchanged/u);
    expect(res.text).toContain(PRETEST_FILE);
  });
});

it("#1366 标准5：没有权限、参数不对时立刻停下，一条候选都不试", async () => {
  const { groupId } = await startGroup(server);
  await expectNothingLeft(async () => {
    const denied = await spawn(server, groupId, { role: "chain", name: "denied" }, roleToken(server, "worker", groupId));
    expect(statusAndCode(denied)).toEqual({ status: 403, code: "FORBIDDEN" });
    const unknownNode = await spawn(server, groupId, { role: "chain", name: "bad-node", workflowNode: "no_such_node" });
    expectRefused(unknownNode, "unknown workflow node", /no_such_node/u);
  });
  expect(rosterOf(groupId).recentSelectionFailures).toEqual([]);
});

it("#1366 标准7：kind = side 的角色不许进组，返回 INVALID_INPUT，不起终端、不进花名册", async () => {
  const { groupId } = await startGroup(server);
  await expectNothingLeft(async () => {
    const res = await spawn(server, groupId, { role: "researcher", name: "side" });
    expect(statusAndCode(res)).toEqual({ status: 400, code: "INVALID_INPUT" });
  });
  expect(rosterOf(groupId).members).toEqual([]);
});

it("#1366 标准9：没写备选的角色照旧——池里挑没满的号起主配置；号全满就失败并记一条", async () => {
  const { groupId } = await startGroup(server);
  const { output, member, labels } = await spawned(groupId, "plain");
  expect(output).toMatchObject({
    aiProgram: "agy", model: "gemini-helium-high", degradedToSameVendor: false,
    accountSelection: { selectedAlias: "agy-free", skippedByReason: { quota_exhausted: 1 } },
  });
  expect(member).toMatchObject({ aiProgram: "agy", model: "gemini-helium-high" });
  expect(labels).toMatchObject({ "orca.provider": "agy", "orca.model": "gemini-helium-high", "orca.account": "agy-free" });

  await expectNothingLeft(async () => {
    const res = await spawn(server, groupId, { role: "plain_full", name: "full" });
    expect(statusAndCode(res)).toEqual({ status: 400, code: "INVALID_INPUT" });
    expect(res.text).toContain("quota_exhausted");
  });
  expect(rosterOf(groupId).recentSelectionFailures.map((f) => f.role)).toEqual(["plain_full"]);
});
