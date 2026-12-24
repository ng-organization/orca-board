// 负责人换号重起时的投放、发凭证和收拾：设置文件、章程、权限规则少一样都不起人；每一步失败都不留能用的凭证、目录和半截终端。
// 假 herdr-core + 内存里的真凭证服务。`leadLauncher` 是第一次起负责人那几步的替身：投放用真的 stageWorkGroupRoleAssets。
import { resolveRoleCharterBundle } from "@orca-board/charters";
import {
  LOCAL_MACHINE_CODE, WorkGroupDocGroupIdSchema, workGroupRosterDocName, type AiProgramEntry, type RoleEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { renderDialog, trustDialog } from "../testing/claude-startup-dialogs-test-fixture.ts";
import { AGY, CLAUDE, LIAISON, NOW, bound, liveTerminal } from "../testing/work-group-account-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-group-core-test-fixture.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { SpawnCore } from "../testing/work-group-spawn-core-test-fixture.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import {
  launchReplacementLead, resolveLeadRelaunchDeps, resolveReplacementPlacement, type LeadRelaunchDeps, type LeadRelaunchWiring,
} from "./work-group-lead-relaunch-launch.ts";
import { createLeadLauncher, type LeadLaunchRequest } from "./work-group-lead-launch.ts";
import { checkAndRelaunchQuotaLead } from "./work-group-supervisor-quota-scan.ts";
import { QuotaRelaunchThrottle, relaunchQuotaExhaustedLead } from "./work-group-supervisor-relaunch.ts";
import { buildMachineLookupFromViews } from "./work-group-terminal-address.ts";

const SECRET_TEXT = "/home/someone/.secret refused for someone@example.com";
const CHARTER = "# Relaunch Charter\n- Keep the evidence.";
const LEAD: RoleEntry = { ...LIAISON, id: "lead", accountAlias: "new-account", charter: CHARTER };
const BACKEND_URL = ["http", "://", "127.0.0.1:1/api"].join("");
const OLD = "t1";
/** 两家程序各把章程写成什么文件。 */
const CHARTER_FILE: Readonly<Record<string, string>> = { claude_code: "role-charter.md", agy: "agent.md" };

const REQUEST: LeadLaunchRequest = {
  groupId: WorkGroupDocGroupIdSchema.parse("wg-1-abcdef"), projectId: "repo:0123456789abcdef", issueNumber: 1, role: LEAD, program: CLAUDE,
  wrapCommand: (command) => ["swap", "new-account", ...command], cwd: "/work/tree", prompt: "take over", labels: { "orca.role": "lead" }, name: "lead-1", parent: "t0",
};

interface Rig {
  readonly core: FakeWorkGroupCore;
  readonly spawn: SpawnCore;
  readonly deps: LeadRelaunchDeps;
  readonly launch: (request?: LeadLaunchRequest) => ReturnType<typeof launchReplacementLead>;
  /** 到现在为止投放过的凭证里，还能用的有几份。 */
  readonly usableTokens: () => number;
  readonly issued: () => readonly string[];
  readonly leftDirs: () => readonly string[];
}

type Faults = Partial<Readonly<Record<"write" | "chmod", string>>>;

/** `faults`：投放目录里文件名带这个词的，写入或收紧权限被拒。 */
async function newRig(faults: Faults = {}): Promise<Rig> {
  const core = new FakeWorkGroupCore("/work/tree");
  await core.addTerminal(OLD);
  const spawn = new SpawnCore(core);
  const refused = (word: string | undefined, path: string) => word !== undefined && path.includes(word);
  const client: HerdrClientPort = { ...spawn.client, execOnMachine: (params) => (params.argv[0] === "chmod" && refused(faults.chmod, params.argv[2] ?? "") ? Promise.reject(new Error(SECRET_TEXT)) : spawn.client.execOnMachine(params)) };
  const dispatch: HerdrDispatchPort = { ...spawn.dispatch, writeFile: (params) => (refused(faults.write, params.path) || spawn.dispatch.writeFile === undefined ? Promise.reject(new Error(SECRET_TEXT)) : spawn.dispatch.writeFile(params)) };
  const logger = createNoopLogger();
  const board = createMemoryBoard(client, logger);
  onTestFinished(() => board.close());
  const deps: LeadRelaunchDeps = {
    launcher: createLeadLauncher({ herdrClient: client, herdrDispatch: dispatch }), authService: board.authService, backendUrl: BACKEND_URL, logger, herdrClient: client, herdrDispatch: dispatch,
    cleanupTracker: new WorkGroupCleanupTracker({ herdrClient: client, authService: board.authService, logger }),
  };
  const issued = () => spawn.writes.filter((write) => write.path.endsWith("role-credential.json")).flatMap((write) => /orca_[\w-]+/u.exec(write.data.toString("utf8")) ?? []);
  const stopOld = async (): Promise<null> => { await dispatch.killTerminal?.({ terminal: OLD }); return null; };
  return {
    core, spawn, deps, issued, launch: (request = REQUEST) => launchReplacementLead(deps, request, stopOld),
    usableTokens: () => issued().filter((token) => board.authService.authenticateBearerHeader(`Bearer ${token}`) !== null).length,
    leftDirs: () => spawn.leftovers(LOCAL_MACHINE_CODE, "/tmp").filter((path) => path.includes("orca-role")),
  };
}

async function launched(rig: Rig) {
  const outcome = await rig.launch();
  if (!outcome.ok) throw new Error(outcome.reason);
  return outcome.lead;
}

async function expectNothingLeft(rig: Rig): Promise<void> {
  expect(rig.issued().length, "对照：这次投放过凭证").toBeGreaterThan(0);
  expect(rig.usableTokens()).toBe(0);
  expect(rig.leftDirs()).toEqual([]);
  expect(rig.deps.cleanupTracker.snapshotTrackedEntries().size).toBe(0);
  const live = (await rig.core.client.listTerminals(true)).terminals.filter((t) => t.state === "live" && t.address !== OLD);
  expect(live).toEqual([]);
}

it("新负责人有自己的凭证，身份是本组负责人；命令包着新账号，指向自己目录里的设置和章程", async () => {
  const rig = await newRig();
  const lead = await launched(rig);
  const [run] = rig.spawn.started();
  expect(run?.address).toBe(lead.address);
  expect(run?.params.argv.slice(0, 3)).toEqual(["swap", "new-account", "claude"]);
  const dir = run?.params.env?.["PATH"]?.split(":")[0] ?? "";
  expect(run?.params.argv).toContain(`${dir}/role-settings.json`);
  expect(rig.spawn.writes.some((write) => write.path.startsWith(`${dir}/`) && write.data.toString("utf8").includes("# Relaunch Charter"))).toBe(true);
  expect(rig.issued()).toHaveLength(1);
  expect(rig.deps.authService.authenticateBearerHeaderWithMeta(`Bearer ${rig.issued()[0] ?? ""}`))
    .toMatchObject({ identity: { kind: "role", role: "lead", workGroupId: "m1:wg-1-abcdef", issueNumber: 1 } });
  expect([...rig.deps.cleanupTracker.snapshotTrackedEntries()]).toMatchObject([{ groupId: "wg-1-abcdef", address: lead.address, dirPath: dir }]);
});

describe.each([CLAUDE, AGY])("$id：投放不成就不起人", (program) => {
  it.each<Faults & { readonly what: string }>([
    { what: "设置文件（含权限规则）写不进去", write: "role-settings.json" },
    { what: "设置文件写进去了，收紧权限失败", chmod: "role-settings.json" },
    { what: "章程写不进去", write: CHARTER_FILE[program.id] ?? "" },
  ])("$what：报重起失败，旧负责人还在，什么都不留", async (faults) => {
    const rig = await newRig(faults);
    const outcome = await rig.launch({ ...REQUEST, program });
    expect(outcome).toEqual({ ok: false, reason: "The launch failed: could not put the role files in place (call_failed). Check herdr-core on that machine, then retry." });
    expect(rig.spawn.runs).toEqual([]);
    expect(rig.core.kills).toEqual([]);
    await expectNothingLeft(rig);
  });
});

it("旧终端停不掉：不起新的，凭证和目录收干净", async () => {
  const rig = await newRig();
  const outcome = await launchReplacementLead(rig.deps, REQUEST, () => Promise.resolve("still running"));
  expect(outcome).toEqual({ ok: false, reason: "still running" });
  expect(rig.spawn.runs).toEqual([]);
  await expectNothingLeft(rig);
});

it("新终端起不来：只报哪一步和原因码，凭证和目录收干净", async () => {
  const rig = await newRig();
  rig.spawn.failRuns = true;
  expect(await rig.launch()).toEqual({ ok: false, reason: "The launch failed: could not start the terminal (spawn_failed). Check herdr-core on that machine, then retry." });
  await expectNothingLeft(rig);
});

it("凭证登记不上：新终端停掉，目录收干净", async () => {
  const rig = await newRig();
  vi.spyOn(rig.deps.authService, "registerPreparedCredential").mockImplementation(() => { throw new Error(SECRET_TEXT); });
  const outcome = await rig.launch();
  expect(outcome).toEqual({ ok: false, reason: "The launch failed (call_failed). The terminal was removed: retry." });
  await expectNothingLeft(rig);
});

it("起来以后再收回：终端停掉，凭证作废，目录删掉", async () => {
  const rig = await newRig();
  const lead = await launched(rig);
  expect(rig.usableTokens(), "对照：收回之前凭证能用").toBe(1);
  expect(await lead.abandon(new Error(SECRET_TEXT))).toBe("The launch failed (call_failed). The terminal was removed: retry.");
  await expectNothingLeft(rig);
});

it("收回时终端停不掉：如实报出来，凭证照样作废", async () => {
  const rig = await newRig();
  const stuck: HerdrDispatchPort = { ...rig.deps.herdrDispatch, killTerminal: () => Promise.reject(new Error(SECRET_TEXT)) };
  const outcome = await launchReplacementLead({ ...rig.deps, herdrDispatch: stuck }, REQUEST, () => Promise.resolve(null));
  expect(outcome.ok && await outcome.lead.abandon(new Error(SECRET_TEXT))).toContain("The terminal is still running");
  expect(rig.usableTokens()).toBe(0);
  expect(rig.leftDirs()).toEqual([]);
});

it("收回时凭证撤不掉、目录删不掉：日志只记原因码，不带异常原文", async () => {
  const { deps } = await newRig();
  const warn = vi.fn();
  const herdrClient: HerdrClientPort = { ...deps.herdrClient, execOnMachine: () => Promise.reject(new Error(SECRET_TEXT)) };
  vi.spyOn(deps.authService, "revokeCredentialsForAgent").mockImplementation(() => { throw new Error(SECRET_TEXT); });
  const outcome = await launchReplacementLead({ ...deps, herdrClient, logger: { ...deps.logger, warn } }, REQUEST, () => Promise.resolve(null));
  expect(outcome.ok && await outcome.lead.abandon(new Error(SECRET_TEXT))).toContain("left behind: credential, role directory");
  expect(warn.mock.calls.filter(([event]) => event !== "work_group_launch_failed")).toEqual([
    ["work_group_lead_relaunch_rollback_cred_failed", { reason: "call_failed" }], ["work_group_lead_relaunch_rollback_dir_failed", { reason: "call_failed" }],
  ]);
  expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET_TEXT);
});

it("算不出本组身份：不投放、不停旧的", async () => {
  const rig = await newRig();
  expect(await rig.launch({ ...REQUEST, projectId: "not a project" })).toMatchObject({ ok: false });
  expect([rig.issued(), rig.core.kills, rig.spawn.runs]).toEqual([[], [], []]);
});

it.each<keyof LeadRelaunchWiring>(["leadLauncher", "authService", "cleanupTracker", "getApiBaseUrl", "logger"])("后台没给 %s：拒绝重起", async (missing) => {
  const { deps } = await newRig();
  const { launcher: leadLauncher, authService, cleanupTracker, logger, ...herdr } = deps;
  const wiring: LeadRelaunchWiring = { leadLauncher, authService, cleanupTracker, logger, getApiBaseUrl: () => BACKEND_URL };
  expect(resolveLeadRelaunchDeps(wiring, herdr)).toMatchObject({ ok: true });
  expect(resolveLeadRelaunchDeps({ ...wiring, [missing]: undefined }, herdr)).toMatchObject({ ok: false });
  expect(resolveLeadRelaunchDeps({ ...wiring, getApiBaseUrl: () => "" }, herdr)).toMatchObject({ ok: false });
});

const ROSTER: WorkGroupRosterDoc = {
  groupId: REQUEST.groupId, projectId: REQUEST.projectId, issueNumber: 1, issueQueue: [], completedIssues: [], leadTerminalId: OLD,
  configVersion: "a".repeat(64), createdAt: new Date(NOW).toISOString(), members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
};
const FIRST_LABELS = {
  group: ROSTER.groupId, "orca.managed": "1", "orca.project": ROSTER.projectId, "orca.role": "lead", "orca.ticket": "1", "orca.model": LEAD.model,
  "orca.provider": "claude_code", "orca.name": "lead-one", "orca.effort": "high", "orca.account": "old-account",
};

/** 从旧负责人 `old` 真走一遍换号重起。`wired: false` 是后台没接好；`role` 盖在负责人角色配置上。 */
async function relaunchFrom(rig: Rig, old: Partial<HerdrTerminal>, wired = true, role: Partial<RoleEntry> = {}, others: readonly HerdrTerminal[] = []) {
  const { launcher: leadLauncher, authService, cleanupTracker, logger, herdrClient, herdrDispatch } = rig.deps;
  rig.core.writeDocDirect(workGroupRosterDocName(ROSTER.groupId), ROSTER);
  const throttle = new QuotaRelaunchThrottle({ gapMinutes: 1 });
  const outcome = await relaunchQuotaExhaustedLead({
    roster: ROSTER, inbox: [], leadTerminal: { ...liveTerminal(OLD, FIRST_LABELS), ...old }, leadRole: { ...LEAD, accountAlias: ["old-account", "new-account"], ...role },
    aiProgram: CLAUDE, machineId: "m1", accountBindings: [bound("old-account", "1", "cswap"), bound("new-account", "2", "cswap")],
    terminals: [liveTerminal("t0"), { ...liveTerminal("t-ended"), state: "finished" }, ...others], throttle, herdrClient, herdrDispatch, reason: "quota exhausted", nowMs: NOW,
    ...(wired ? { launchWiring: { leadLauncher, authService, cleanupTracker, logger, getApiBaseUrl: () => BACKEND_URL } } : {}),
  });
  return { outcome, throttle, run: rig.spawn.runs[0]?.params };
}

it("后台没接好：报重起失败，旧负责人不动，不占冷却时间", async () => {
  const rig = await newRig();
  const { outcome, throttle } = await relaunchFrom(rig, {}, false);
  expect(outcome).toMatchObject({ ok: false, code: "launch_failed" });
  expect([rig.core.kills, rig.spawn.runs, throttle.lastRelaunchAt(ROSTER.groupId)]).toEqual([[], [], null]);
});

it("第一次起时有的标签都带过去，只换账号；上报用的临时标签不带", async () => {
  const { run } = await relaunchFrom(await newRig(), { labels: { ...FIRST_LABELS, "orca.report": "done" } });
  expect(run?.labels).toEqual({ ...FIRST_LABELS, "orca.account": "new-account" });
});

it("旧负责人原来没有的标签不多出来", async () => {
  const own = { group: ROSTER.groupId, "orca.role": "lead", "orca.name": "lead-one" };
  const { run } = await relaunchFrom(await newRig(), { labels: own });
  expect(run?.labels).toEqual({ ...own, "orca.account": "new-account" });
});

it.each<{ readonly what: string; readonly old: Partial<HerdrTerminal>; readonly role?: string; readonly others?: readonly HerdrTerminal[]; readonly name: string }>([
  { what: "沿用旧终端的名字", old: { name: "lead-named" }, name: "lead-named" },
  { what: "没起过名，orca.name 是 lead #2", old: { name: OLD, labels: { "orca.name": "lead #2" } }, name: "lead-1" },
  { what: "没起过名，orca.name 是中文", old: { name: OLD, labels: { "orca.name": "修登录页" } }, name: "lead-1" },
  { what: "没起过名，也没有 orca.name", old: { name: OLD, labels: {} }, name: "lead-1" },
  { what: "旧终端的名字核心不收", old: { name: "Lead One" }, name: "lead-1" },
  { what: "角色编号太长，单号不能截掉", old: { name: OLD }, role: "l".repeat(32), name: `${"l".repeat(30)}-1` },
  { what: "这个名字正被别的活终端用着", old: { name: OLD }, others: [{ ...liveTerminal("t5"), name: "lead-1" }], name: "lead-1-2" },
  { what: "用过这个名字的终端已经结束", old: { name: OLD }, others: [{ ...liveTerminal("t5"), name: "lead-1", state: "finished" }], name: "lead-1" },
])("终端名：$what", async ({ old, role = "lead", others = [], name }) => {
  const { run } = await relaunchFrom(await newRig(), old, true, { id: role }, others);
  expect(run?.name).toBe(name);
  expect(run?.name, "核心只收这些字符").toMatch(/^[a-z0-9_-]{1,32}$/u);
});

it("角色编号里有核心不收的字符：换成短横线，大写变小写", () => {
  expect(resolveReplacementPlacement({ previous: liveTerminal(OLD), terminals: [], roleId: "lead.Small", issueNumber: 1 })).toEqual({ name: "lead-small-1", parent: null });
});

it("挂在旧负责人原来的上级下面；没有上级、上级不在了或已经结束，就不挂", async () => {
  expect((await relaunchFrom(await newRig(), { parent: "t0" })).run).toMatchObject({ parent: "t0" });
  for (const parent of [null, "t-gone", "t-ended"]) {
    const { run } = await relaunchFrom(await newRig(), { parent });
    expect(run).toMatchObject({ noParent: true });
    expect(run?.parent).toBeUndefined();
  }
});

it("投放用旧负责人的工作目录；接手说明里是配置写的章程，前面带通用规矩", async () => {
  const rig = await newRig();
  const { outcome, run } = await relaunchFrom(rig, { cwd: "/work/old-tree" });
  expect(run?.cwd).toBe("/work/old-tree");
  const prompt = outcome.ok ? outcome.takeoverPrompt : "";
  expect(prompt).toContain(CHARTER);
  const bundle = resolveRoleCharterBundle("lead");
  expect(prompt).toContain(bundle.commonRules);
  expect(prompt, "不能退回自带的负责人章程").not.toContain(bundle.roleCharter);
  expect(rig.core.sendsTo("t101").map((send) => send.text)).toEqual([prompt]);
});

it("过信任框时拿旧负责人的工作目录去比：对得上才确认", async () => {
  const rig = await newRig();
  const dialog = trustDialog({ directory: "/work/old-tree" });
  const keys: string[] = [];
  const { herdrClient: client, herdrDispatch: dispatch } = rig.deps;
  const herdrClient: HerdrClientPort = {
    ...client,
    listTerminals: async (all) => { const listed = await client.listTerminals(all); return keys.includes("enter") ? listed : { ...listed, terminals: listed.terminals.map((t) => (t.address === "t101" ? { ...t, status: dialog.status } : t)) }; },
    readTerminalScreen: () => Promise.resolve({ text: keys.includes("enter") ? "" : renderDialog(dialog, keys.length), complete: true, how: "plain", why: null }),
    // 信任框那边问两次路径：起的那个目录（末尾带着传进去的目录）和主目录。
    execOnMachine: (params) => (params.argv[2]?.endsWith("pwd -P") === true ? Promise.resolve(fakeHcExecResult({ stdout: `${params.argv.length > 3 ? params.argv.at(-1) ?? "" : "/home/someone"}\n` })) : client.execOnMachine(params)),
  };
  const herdrDispatch: HerdrDispatchPort = { ...dispatch, sendTerminalKeys: (params) => { keys.push(...params.keys); return Promise.resolve({ status: "blocked", turn: 0 }); } };
  const { outcome } = await relaunchFrom({ ...rig, deps: { ...rig.deps, herdrClient, herdrDispatch } }, { cwd: "/work/old-tree" });
  expect([outcome.ok, keys]).toEqual([true, ["down", "enter"]]);
});

it("组里登记改不成：原因只带原因码，不带异常原文", async () => {
  const rig = await newRig();
  const herdrDispatch: HerdrDispatchPort = { ...rig.deps.herdrDispatch, setDoc: () => Promise.reject(new Error(SECRET_TEXT)) };
  const { outcome } = await relaunchFrom({ ...rig, deps: { ...rig.deps, herdrDispatch } }, {});
  const why: unknown = expect.stringContaining("Failed to update the lead in the group roster (call_failed)");
  expect(outcome).toMatchObject({ ok: false, reason: why });
  expect(JSON.stringify(outcome)).not.toContain(SECRET_TEXT);
});

it("自定义负责人角色没有章程可用：报重起失败，旧负责人不动", async () => {
  const rig = await newRig();
  const { outcome } = await relaunchFrom(rig, {}, true, { id: "custom_lead", charter: undefined });
  expect(outcome).toMatchObject({ ok: false, code: "launch_failed" });
  expect([rig.core.kills, rig.spawn.runs]).toEqual([[], []]);
});

/** 从巡检走一遍：负责人额度用完，后台要按哪个角色、哪家程序、哪个号去投放。 */
async function requestFromScan(roster: WorkGroupRosterDoc, current: { readonly roles: readonly RoleEntry[]; readonly aiPrograms: readonly AiProgramEntry[] }, aliases: readonly string[]) {
  const { deps } = await newRig();
  const stage = vi.spyOn(deps.launcher, "stage").mockRejectedValue(new Error("stop here"));
  const nowIso = new Date(NOW).toISOString();
  const lead: HerdrTerminal = { ...liveTerminal(OLD, FIRST_LABELS), status: { state: "error", msg: "Claude usage limit reached. Your limit will reset at 5pm." } };
  await checkAndRelaunchQuotaLead({
    deps: {
      ...deps, ...current, leadLauncher: deps.launcher, getApiBaseUrl: () => BACKEND_URL, getLocalCoreId: () => null,
      accountBindings: aliases.map((alias, i) => bound(alias, String(i + 1), "cswap")), throttle: new QuotaRelaunchThrottle({ gapMinutes: 1 }),
    },
    roster, inbox: [], terminals: [lead], nowMs: NOW, nowIso, getQuotaOutcome: () => Promise.resolve({ ok: false, reason: "none" }),
    machineCtx: buildMachineLookupFromViews({ boardService: { listMachineStates: () => [] }, store: { ensureMachineCode: () => "m2" }, machines: [], nowIso }),
  });
  return stage.mock.calls[0]?.[0];
}

describe("巡检发现额度用完以后重起，角色和 AI 程序来自同一份表", () => {
  const role = (model: string): RoleEntry => ({ ...LEAD, model, accountAlias: ["old-account", "new-account"] });
  const pinned = { roles: [role("claude-pinned")], aiPrograms: [{ ...CLAUDE, command: ["/opt/pinned/claude"] }], workflow: [] };
  const current = { roles: [role("claude-current")], aiPrograms: [{ ...CLAUDE, command: ["/opt/current/claude"] }] };

  it.each([
    { what: "建组时锁定过：配置改了也按锁定的来", roster: { ...ROSTER, pinnedTables: pinned }, used: pinned },
    { what: "没锁定过：都用当前配置", roster: ROSTER, used: current },
  ])("$what", async ({ roster, used }) => {
    const request = await requestFromScan(roster, current, ["old-account", "new-account"]);
    expect({ model: request?.role.model, command: request?.program.command })
      .toEqual({ model: used.roles[0]?.model, command: used.aiPrograms[0]?.command });
  });
});

it("锁定以后对接换了号、对接又没在跑：不拿对接现在的号给负责人用", async () => {
  const tables = (liaisonAccount: string) => ({ roles: [{ ...LEAD, accountAlias: "old-account" }, { ...LIAISON, accountAlias: liaisonAccount }], aiPrograms: [CLAUDE] });
  const roster = { ...ROSTER, pinnedTables: { ...tables("liaison-old"), workflow: [] } };
  const request = await requestFromScan(roster, tables("liaison-now"), ["old-account", "liaison-now", "spare"]);
  expect(request?.role.accountAlias).toBe("spare");
});
