// 验收测试：#1029（#1013 子单 2）第 3 条——额度用完自动换号重起、最短间隔守卫（含埋错：去掉最短间隔判断，这里必红）。
// 假 herdr-core 用仓库现成的 FakeWorkGroupCore（共享文档带 version CAS，记下 kill / rm / send），
// 只把 dispatch.runTerminal 换成记账的假实现；不起子进程、不联网。账号、机器、路径全是假的。
//
// 待实现（apps/server/src/service/work-group-supervisor-relaunch.ts）的公开契约（见 #1029 评论）：
//   new QuotaRelaunchThrottle({ gapMinutes, nowMs? })：tryAcquire(groupId, nowMs?) → boolean；lastRelaunchAt(groupId) → number | null
//   （#1148：旧 selectAlternateLeadAccount 已删除，换号共用 selectAccountForRole；下面的挑号用例改走它）
//   buildLeadTakeoverPrompt({ roster, inbox, newAccountAlias, reason, charterText? }) → string
//   relaunchQuotaExhaustedLead({ roster, inbox, leadTerminal, leadRole, aiProgram, machineId, accountBindings, terminals,
//     quotaOutput?, throttle, herdrClient, herdrDispatch, reason, nowMs?, launchWiring })
//     → Promise<{ ok: true, newTerminalAddress, newAccountAlias, takeoverPrompt } | { ok: false, code: "throttled" | "no_alternate_account" | "launch_failed", reason }>
//
// 这里的约定：aiProgram 传 AiProgramEntry、leadRole 传 RoleEntry；machineId 与账号绑定的 machineId 都用 "m1"；
// 额度数据里账号短名 shortName = 终端标签 orca.account；时间一律显式传 nowMs（构造守卫时不传时钟）。
// 接手说明送到新终端的方式不限：写在 runTerminal 参数里，或起好后 sendToTerminal 发过去都算。
// 花名册 owg-<groupId> 的 leadTerminalId 改成新终端 address 或 "m1:<address>" 都算；旧终端 kill 或 rm 任一即算停掉。
import {
  AgentIdSchema, WorkGroupRosterDocSchema, workGroupRosterDocName,
  type AccountBindingEntry, type AiProgramEntry, type ListQuotaOutput, type RoleEntry, type WorkGroupInboxEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { expect, it, onTestFinished } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import type { HerdrClientPort, HerdrRunParams, HerdrTerminal } from "../adapters/herdr-types.ts";
import { createNoopLogger } from "../adapters/logger.ts";
import { createMemoryBoard } from "../testing/work-group-memory-board-test-fixture.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createAccountSelectionRuntime } from "./work-group-account-runtime.ts";
import { selectAccountForRole } from "./work-group-account-select.ts";
import { WorkGroupCleanupTracker } from "./work-group-cleanup.ts";
import type { LeadLauncher } from "./work-group-lead-launch.ts";
import type { LeadRelaunchWiring } from "./work-group-lead-relaunch-launch.ts";

// ───────── 按约定对齐：只改这一节 ─────────
const MODULE_PATH = "./work-group-supervisor-relaunch.ts";
async function member(name: string): Promise<unknown> {
  const mod: unknown = await import(MODULE_PATH);
  const value: unknown = typeof mod === "object" && mod !== null ? Reflect.get(mod, name) : undefined;
  if (typeof value !== "function") throw new Error(`#1029 待实现：${MODULE_PATH} 没有导出 ${name}`);
  return value;
}
async function call(name: string, input: unknown): Promise<unknown> {
  const fn = await member(name);
  return typeof fn === "function" ? Promise.resolve<unknown>(Reflect.apply(fn, undefined, [input])) : undefined;
}
async function newThrottle(gapMinutes: number): Promise<{ readonly handle: object; readonly invoke: (method: string, ...args: unknown[]) => unknown }> {
  const ctor = await member("QuotaRelaunchThrottle");
  const handle: unknown = typeof ctor === "function" ? Reflect.construct(ctor, [{ gapMinutes }]) : null;
  if (typeof handle !== "object" || handle === null) throw new Error("QuotaRelaunchThrottle 构造结果不是对象");
  const invoke = (method: string, ...args: unknown[]): unknown => {
    const fn: unknown = Reflect.get(handle, method);
    if (typeof fn !== "function") throw new Error(`QuotaRelaunchThrottle 缺少方法 ${method}`);
    const out: unknown = Reflect.apply(fn, handle, args);
    return out;
  };
  return { handle, invoke };
}
// ─────────────────────────────────────────

const T0 = Date.UTC(2026, 11, 20, 8, 0, 0);
const MIN = 60_000;
const GROUP = "wg-1029-relnch";
const OTHER_GROUP = "wg-1029-other1";
const OLD_LEAD = "t-lead";
const WORKTREE = "/work/fake-repo-wt-1029";
const QUOTA_MSG = "Claude usage limit reached. Your limit will reset at 5pm.";

const CLAUDE: AiProgramEntry = {
  id: "claude", mode: "cli", defaultMachine: "m1", adapter: "builtin:claude_code", command: ["claude"],
  modelVendorRules: { claude: "anthropic" }, statusReporting: "osc7501",
};
const LEAD_ROLE: RoleEntry = {
  id: "lead", layer: 1, displayName: "负责人", summary: "带组推进工单", invocation: "cli", aiProgram: "claude",
  model: "claude-opus-test", accountAlias: "claude-a", machine: "m1", canSpawnChildren: true,
  mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "worker",
};

// 账号编号与下面 quota() 按出场顺序编的 accountId（51 起）对上，挑号才能按编号找到额度。
const REFS: Readonly<Record<string, string>> = { "claude-a": "51", "claude-c": "52", "claude-b": "53" };
const bind = (accountAlias: string, adapter: "cswap" | "agy_swap", machineId = "m1"): AccountBindingEntry =>
  ({ machineId, accountAlias, adapter, accountRef: REFS[accountAlias] ?? `ref-${accountAlias}` });
const ALL_BINDINGS = [bind("claude-a", "cswap"), bind("agy-x", "agy_swap"), bind("claude-remote", "cswap", "box2-core-id"), bind("claude-c", "cswap"), bind("claude-b", "cswap")];
const NO_ALTERNATE = [bind("claude-a", "cswap"), bind("agy-x", "agy_swap"), bind("claude-remote", "cswap", "box2-core-id")];

function quota(usage: Readonly<Record<string, readonly [number, number]>>): ListQuotaOutput {
  const at = new Date(T0).toISOString();
  const win = (usedPct: number) => ({ status: "measured" as const, usedPct, resetsAt: null });
  const accounts = Object.entries(usage).map(([shortName, [five, seven]], i) => ({
    accountId: String(51 + i), slotNumber: 51 + i, shortName, active: i === 0, disabled: false, planLabel: "Max" as const,
    fiveHour: win(five), sevenDay: win(seven), extraPools: [], status: "ok" as const, unavailableReason: null,
    dataUpdatedAt: at, lastKnownAt: at, retryAt: null,
  }));
  return { providers: [{ provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: at, accounts }], fetchedAt: at, cacheTtlSeconds: 300, nextManualRefreshAt: null };
}
const QUOTA = quota({ "claude-a": [100, 60], "claude-c": [20, 100], "claude-b": [20, 30] });

const ROSTER: WorkGroupRosterDoc = {
  groupId: GROUP, projectId: "repo:abcdef0123456789", issueNumber: 1029, issueQueue: [], completedIssues: [], leadTerminalId: OLD_LEAD,
  configVersion: "b".repeat(64), createdAt: new Date(T0 - 60 * MIN).toISOString(),
  members: [{ terminalId: "t-wk", address: "t-wk", role: "worker", deliveredReportSeq: 1 }],
  worktrees: [{ machineCode: "m1", branch: "feat/1029-demo", repoPath: "/work/fake-repo", worktreePath: WORKTREE }],
  scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
};
const INBOX: WorkGroupInboxEntry[] = [
  { id: "e1", seq: 1, time: new Date(T0 - 30 * MIN).toISOString(), from: "t-wk", role: "worker", kind: "stuck", summary: "INBOX-MARK-1 工人卡在装依赖", links: [], read: true },
  { id: "e2", seq: 2, time: new Date(T0 - 5 * MIN).toISOString(), from: "t-wk", role: "worker", kind: "done", summary: "INBOX-MARK-2 PR 已开等审", links: ["pr#7"], read: false },
];

const leadLabels = (account: string): Record<string, string> => ({
  group: GROUP, "orca.role": "lead", "orca.name": "lead-1029", "orca.ticket": "1029", "orca.model": "claude-opus-test", "orca.account": account,
});
function leadTerminal(address: string, account: string): HerdrTerminal {
  return {
    address, name: address, parent: null, labels: leadLabels(account), argv: ["claude"], cwd: WORKTREE, state: "live",
    created_ms: T0 - 60 * MIN, title: "", turn: 9, reported: true, status: { state: "error", msg: QUOTA_MSG }, status_ms: T0 - MIN,
  };
}

async function harness(): Promise<{ readonly core: FakeWorkGroupCore; readonly runs: HerdrRunParams[]; readonly dispatch: HerdrDispatchPort }> {
  const core = new FakeWorkGroupCore(WORKTREE);
  core.writeDocDirect(workGroupRosterDocName(GROUP), ROSTER);
  await core.addTerminal(OLD_LEAD, leadLabels("claude-a"));
  const runs: HerdrRunParams[] = [];
  const runTerminal = async (params: HerdrRunParams): Promise<HerdrTerminal> => {
    runs.push(params);
    const address = `t-new${String(runs.length)}`;
    await core.addTerminal(address, params.labels ?? {});
    return { ...leadTerminal(address, params.labels?.["orca.account"] ?? ""), argv: [...params.argv], status: { state: "idle" } };
  };
  return { core, runs, dispatch: { ...core.dispatch, runTerminal } };
}

type Harness = Awaited<ReturnType<typeof harness>>;
interface RelaunchArgs {
  readonly lead: HerdrTerminal;
  readonly nowMs: number;
  readonly throttle: object;
  readonly roster?: WorkGroupRosterDoc;
  readonly bindings?: readonly AccountBindingEntry[];
  readonly quotaOutput?: ListQuotaOutput;
}

/** 第一次起负责人那几步的替身：不写文件，只把账号包到命令上；凭证服务是内存里真的那个。 */
function withLaunchWiring<T extends { readonly herdrClient: HerdrClientPort; readonly herdrDispatch: HerdrDispatchPort }>(input: T): T & { readonly launchWiring: LeadRelaunchWiring } {
  const { herdrClient, herdrDispatch } = input;
  const logger = createNoopLogger();
  const board = createMemoryBoard(herdrClient, logger);
  onTestFinished(() => board.close());
  const leadLauncher: LeadLauncher = {
    buildIdentity: () => ({ kind: "standalone_agent", machineCode: "m1", agentId: AgentIdSchema.parse("m1:t-new") }),
    stage: ({ wrapCommand }) => Promise.resolve({
      dirPath: "/tmp/orca-role.unit", credentialFilePath: "", orcaScriptPath: "", settingsFilePath: "", devicePath: "", providerEnv: {}, command: wrapCommand(["claude"]),
    }),
    run: ({ labels }, staged) => herdrDispatch.runTerminal({ argv: staged.command, labels }),
  };
  const cleanupTracker = new WorkGroupCleanupTracker({ herdrClient, authService: board.authService, logger });
  return { ...input, launchWiring: { leadLauncher, authService: board.authService, cleanupTracker, getApiBaseUrl: () => "local-api", logger } };
}

function relaunch(h: Harness, args: RelaunchArgs): Promise<unknown> {
  return call("relaunchQuotaExhaustedLead", withLaunchWiring({
    roster: args.roster ?? ROSTER, inbox: INBOX, leadTerminal: args.lead, leadRole: { ...LEAD_ROLE, accountAlias: (args.bindings ?? ALL_BINDINGS).map((entry) => entry.accountAlias) },
    aiProgram: CLAUDE, machineId: "m1", accountBindings: args.bindings ?? ALL_BINDINGS, terminals: [args.lead], throttle: args.throttle,
    herdrClient: h.core.client, herdrDispatch: h.dispatch, reason: QUOTA_MSG, nowMs: args.nowMs,
    ...(args.quotaOutput !== undefined ? { quotaOutput: args.quotaOutput } : {}),
  }));
}

async function pickAlternate(input: {
  readonly current: string; readonly bindings: readonly AccountBindingEntry[];
  readonly terminals: readonly HerdrTerminal[]; readonly quotaOutput: ListQuotaOutput;
}) {
  const runtime = createAccountSelectionRuntime({ logger: { warn: () => undefined, info: () => undefined }, now: () => T0 });
  return selectAccountForRole({
    runtime, role: { id: "lead", accountAlias: input.bindings.map((entry) => entry.accountAlias) }, aiProgram: CLAUDE,
    model: LEAD_ROLE.model, targetMachineId: "m1", targetMachineKey: "m1", localCoreId: null, bindings: input.bindings,
    aiPrograms: [CLAUDE], allRoles: [], snapshot: { capturedAtMs: T0, terminals: input.terminals },
    quotaOutput: input.quotaOutput, excludeAccountAliases: [input.current],
  });
}

const field = (obj: unknown, key: string): unknown => (typeof obj === "object" && obj !== null ? Reflect.get(obj, key) : undefined);
const savedRoster = (h: Harness): WorkGroupRosterDoc => WorkGroupRosterDocSchema.parse(h.core.readDoc(workGroupRosterDocName(GROUP)).value);

it("#1029 标准3：QuotaRelaunchThrottle 间隔内同一工作组拒绝、过了间隔才放行，别的组互不影响（埋错：去掉最短间隔判断必红）", async () => {
  const { invoke } = await newThrottle(10);
  expect(invoke("lastRelaunchAt", GROUP)).toBeNull();
  expect(invoke("tryAcquire", GROUP, T0)).toBe(true);
  expect(invoke("lastRelaunchAt", GROUP)).toBe(T0);
  expect(invoke("tryAcquire", GROUP, T0 + 5 * MIN)).toBe(false);
  expect(invoke("tryAcquire", OTHER_GROUP, T0 + 5 * MIN)).toBe(true);
  expect(invoke("tryAcquire", GROUP, T0 + 9 * MIN)).toBe(false);
  expect(invoke("lastRelaunchAt", GROUP)).toBe(T0);
  expect(invoke("tryAcquire", GROUP, T0 + 11 * MIN)).toBe(true);
  expect(invoke("lastRelaunchAt", GROUP)).toBe(T0 + 11 * MIN);
});

it("#1029 标准3：负责人命中额度提示 → 挑非耗尽备选号、停旧终端、用新账号起新终端、发带花名册和收件箱的接手说明、更新 leadTerminalId", async () => {
  const h = await harness();
  const { handle } = await newThrottle(10);
  const out = await relaunch(h, { lead: leadTerminal(OLD_LEAD, "claude-a"), nowMs: T0, throttle: handle, quotaOutput: QUOTA });
  expect(out).toMatchObject({ ok: true, newTerminalAddress: "t-new1", newAccountAlias: "claude-b" });
  expect([...h.core.kills, ...h.core.removes]).toContain(OLD_LEAD);
  expect(h.runs).toHaveLength(1);
  const run = h.runs[0];
  expect(run?.labels).toMatchObject({ group: GROUP, "orca.role": "lead", "orca.account": "claude-b" });
  expect(run?.argv).toContain("53");
  expect(run?.argv).not.toContain("51");
  const prompt = field(out, "takeoverPrompt");
  expect(typeof prompt).toBe("string");
  for (const fact of ["1029", "t-wk", WORKTREE, "claude-b", "INBOX-MARK-1", "INBOX-MARK-2"]) expect(String(prompt)).toContain(fact);
  const delivered = JSON.stringify(run).includes("INBOX-MARK-2") || h.core.sendsTo("t-new1").some((send) => send.text.includes("INBOX-MARK-2"));
  expect(delivered).toBe(true);
  expect(["t-new1", "m1:t-new1"]).toContain(savedRoster(h).leadTerminalId);
});

it("#1029 标准3：间隔内再次触发同一工作组不重复重起（runTerminal 只 1 次），过了间隔可重起第 2 次（埋错：去掉最短间隔判断必红）", async () => {
  const h = await harness();
  const { handle } = await newThrottle(10);
  const twoAccounts = [bind("claude-a", "cswap"), bind("claude-b", "cswap")];
  const first = await relaunch(h, { lead: leadTerminal(OLD_LEAD, "claude-a"), nowMs: T0, throttle: handle, bindings: twoAccounts });
  expect(first).toMatchObject({ ok: true, newTerminalAddress: "t-new1", newAccountAlias: "claude-b" });
  const again = { lead: leadTerminal("t-new1", "claude-b"), throttle: handle, bindings: twoAccounts, roster: savedRoster(h) };
  expect(await relaunch(h, { ...again, nowMs: T0 + 5 * MIN })).toMatchObject({ ok: false, code: "throttled" });
  expect(h.runs).toHaveLength(1);
  expect(await relaunch(h, { ...again, nowMs: T0 + 11 * MIN })).toMatchObject({ ok: true, newTerminalAddress: "t-new2", newAccountAlias: "claude-a" });
  expect(h.runs).toHaveLength(2);
  expect(["t-new2", "m1:t-new2"]).toContain(savedRoster(h).leadTerminalId);
});

it("#1029 标准3：没有可用备选号时返回失败，不起新终端", async () => {
  const h = await harness();
  const { handle } = await newThrottle(10);
  const out = await relaunch(h, { lead: leadTerminal(OLD_LEAD, "claude-a"), nowMs: T0, throttle: handle, bindings: NO_ALTERNATE, quotaOutput: QUOTA });
  expect(out).toMatchObject({ ok: false, code: "no_alternate_account" });
  expect(typeof field(out, "reason")).toBe("string");
  expect(h.runs).toHaveLength(0);
  const allFull = await pickAlternate({
    current: "claude-a", bindings: [bind("claude-a", "cswap"), bind("claude-c", "cswap")],
    terminals: [], quotaOutput: quota({ "claude-a": [100, 50], "claude-c": [100, 80] }),
  });
  expect(allFull).toMatchObject({ ok: false });
  expect(typeof field(allFull, "message")).toBe("string");
});

it("#1029 标准3：换号挑号（共用 selectAccountForRole）跳过当前号、不兼容的号、别的机器的号和 5h/7d 已满的号", async () => {
  const out = await pickAlternate({
    current: "claude-a", bindings: ALL_BINDINGS, terminals: [leadTerminal(OLD_LEAD, "claude-a")], quotaOutput: QUOTA,
  });
  expect(out).toMatchObject({ ok: true, accountAlias: "claude-b", binding: { accountAlias: "claude-b", machineId: "m1" } });
});

it("#1029 标准3：buildLeadTakeoverPrompt 用花名册、组收件箱和负责人章程拼接手说明", async () => {
  const prompt = await call("buildLeadTakeoverPrompt", {
    roster: ROSTER, inbox: INBOX, newAccountAlias: "claude-b", reason: QUOTA_MSG, charterText: "CHARTER-MARK 负责人章程正文",
  });
  expect(typeof prompt).toBe("string");
  for (const fact of ["1029", "t-wk", WORKTREE, OLD_LEAD, "claude-b", "INBOX-MARK-1", "INBOX-MARK-2", "CHARTER-MARK"]) {
    expect(String(prompt)).toContain(fact);
  }
});
