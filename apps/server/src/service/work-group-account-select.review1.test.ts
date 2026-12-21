import { type AccountBindingEntry, type AiProgramEntry, type ListQuotaOutput, type RoleEntry, type WorkGroupRosterDoc } from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { expect, it } from "vitest";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import { createAccountSelectionRuntime } from "./work-group-account-runtime.ts";
import { buildCandidateVerifier } from "./work-group-spawn-account.ts";
import { applyAccountBindingToCommand, resolveSelectionMachineId, validateRoleAccountBinding } from "./work-group-spawn-wiring.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { QuotaRelaunchThrottle, resolveLaunchArgv, resolveRelaunchPool, selectReplacementAccount } from "./work-group-supervisor-relaunch.ts";
import { selectAccountForRole, type SelectAccountForRoleInput } from "./work-group-account-select.ts";
import { createTargetModelChecker } from "./work-group-model-check.ts";

const NOW = Date.UTC(2026, 11, 21, 9, 0, 0);
const fakeCore = new FakeWorkGroupCore("/work");
const unusedClient = fakeCore.client;
const unusedDispatch = fakeCore.dispatch;
const iso = (h: number): string => new Date(NOW + h * 3_600_000).toISOString();
const AGY: AiProgramEntry = { id: "agy", mode: "cli", defaultMachine: "m1", adapter: "builtin:agy", command: ["agy"], modelCheckCommand: ["agy", "models"], modelVendorRules: { gemini: "google" }, statusReporting: "osc7501" };
const LIAISON: RoleEntry = {
  id: "liaison", layer: 1, displayName: "Liaison", summary: "Talks to the owner.", invocation: "cli", aiProgram: "claude_code",
  model: "claude-opus-5-5", machine: "m1", canSpawnChildren: true, mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only",
};
const CLAUDE: AiProgramEntry = { id: "claude_code", mode: "cli", defaultMachine: "m1", adapter: "builtin:claude_code", command: ["claude"], modelVendorRules: { claude: "anthropic" }, statusReporting: "osc7501" };
const bind = (alias: string, ref: string, adapter: "agy_swap" | "cswap", extra: Partial<AccountBindingEntry> = {}): AccountBindingEntry =>
  ({ machineId: "m1", accountAlias: alias, adapter, accountRef: ref, ...extra });

function quotaForTwo(): ListQuotaOutput {
  const base1 = quotaFor("agy", false);
  const group = base1.providers[0];
  const account = group?.accounts[0];
  if (group === undefined || account === undefined) throw new Error("fixture");
  return { ...base1, providers: [{ ...group, accounts: [account, { ...account, accountId: "2", slotNumber: 2 }] }] };
}

function quotaFor(provider: "agy" | "claude_code", active: boolean): ListQuotaOutput {
  const win = { status: "measured" as const, usedPct: 10, resetsAt: iso(2) };
  const account = {
    accountId: "1", slotNumber: 1, shortName: null, active, disabled: false, planLabel: "Max" as const, fiveHour: win, sevenDay: win,
    extraPools: [], status: "ok" as const, unavailableReason: null, dataUpdatedAt: iso(-0.01), lastKnownAt: iso(-0.01), retryAt: null,
  };
  return { providers: [{ provider, status: "ok", unavailableReason: null, dataUpdatedAt: iso(-0.01), accounts: [account] }], fetchedAt: iso(-0.01), cacheTtlSeconds: 180, nextManualRefreshAt: null };
}

function leadTerminalFixture(): HerdrTerminal {
  return {
    address: "t1", name: "t1", parent: null, labels: {}, argv: [], cwd: "/work", state: "live", created_ms: NOW, title: "", turn: 0,
    reported: true, status: { state: "idle" }, status_ms: NOW,
  };
}

function relaunchRoster(): WorkGroupRosterDoc {
  return {
    groupId: "wg-1-abcdef", projectId: "repo:0123456789abcdef", issueNumber: 1, issueQueue: [], completedIssues: [], leadTerminalId: "t1",
    configVersion: "a".repeat(64), createdAt: iso(-1), members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
  };
}

function base(overrides: Partial<SelectAccountForRoleInput>): SelectAccountForRoleInput {
  const runtime = createAccountSelectionRuntime({ logger: { warn: () => undefined, info: () => undefined }, now: () => NOW });
  return {
    runtime, role: { id: "worker", accountAlias: ["agy-pool"], allowBorrowExpiring: true }, aiProgram: AGY, model: "gemini-4-neon-high",
    targetMachineId: "m1", targetMachineKey: "m1", localCoreId: null, bindings: [], aiPrograms: [AGY, CLAUDE], allRoles: [LIAISON],
    snapshot: { capturedAtMs: NOW, terminals: [] }, ...overrides,
  };
}

it("#1148 评审1-1：cswap 与 agy_swap 同号 \"1\" 不串号——对接程序的默认登录号只保护同一额度来源的绑定", async () => {
  const lend = { lendable: true } as const;
  const claudeGroup = quotaFor("claude_code", true).providers[0];
  const agyGroup = quotaFor("agy", false).providers[0];
  if (claudeGroup === undefined || agyGroup === undefined) throw new Error("fixture");
  const out = await selectAccountForRole(base({
    bindings: [bind("agy-pool", "9", "agy_swap"), bind("claude-default", "1", "cswap", lend), bind("agy-lend", "1", "agy_swap", lend)],
    quotaOutput: { ...quotaFor("agy", false), providers: [claudeGroup, agyGroup] },
  }));
  expect(out).toMatchObject({ ok: true, accountAlias: "agy-lend", record: { borrowedExpiring: true } });
});

it("#1148 评审1-1：手动进程负载按 orca.provider 分域，跨程序同名终端不抵扣 agy 号的手动进程", async () => {
  const bindings = [bind("agy-a", "1", "agy_swap"), bind("agy-b", "2", "agy_swap")];
  const input = base({
    bindings, role: { id: "worker", accountAlias: ["agy-b", "agy-a"] }, quotaOutput: quotaForTwo(),
    snapshot: { capturedAtMs: NOW, terminals: [{ ...leadTerminalFixture(), address: "tc1", labels: { "orca.account": "agy-b", "orca.provider": "claude_code" } }] },
  });
  const runtime = { ...input.runtime, runningAccountCounts: (provider: string) => new Map(provider === "agy" ? [["2", 1]] : []) };
  // agy-b 在 agy 的号 "2" 上有 1 个手动进程；claude_code 的同名终端不能把它抵扣掉，所以 agy-a 先
  expect(await selectAccountForRole({ ...input, runtime })).toMatchObject({ ok: true, accountAlias: "agy-a" });
});

it("#1148 评审1-1：手动进程负载只统计同一额度来源的绑定，cswap 同号 \"1\" 绑定不算到 agy 号头上", async () => {
  const bindings = [bind("agy-a", "1", "agy_swap"), bind("agy-b", "2", "agy_swap"), bind("agy-b", "1", "cswap")];
  const input = base({ bindings, role: { id: "worker", accountAlias: ["agy-a", "agy-b"] }, quotaOutput: quotaForTwo() });
  const runtime = { ...input.runtime, runningAccountCounts: (provider: string) => new Map(provider === "agy" ? [["1", 1]] : []) };
  // agy-a 的号 "1" 有 1 个手动进程；同号的 cswap 绑定若被算进来，agy-b 也会多 1 个负载而与 agy-a 打平
  expect(await selectAccountForRole({ ...input, runtime })).toMatchObject({ ok: true, accountAlias: "agy-b" });
});

it("#1148 评审1-2：verifyCandidate 抛异常时释放保留句柄再重新抛出", async () => {
  const input = base({
    bindings: [bind("agy-pool", "1", "agy_swap")], quotaOutput: quotaFor("agy", false),
    verifyCandidate: () => Promise.reject(new Error("boom")),
  });
  await expect(selectAccountForRole(input)).rejects.toThrow("boom");
  expect(input.runtime.registry.size()).toBe(0);
});

it("#1148 评审1-4：包装核对遇 ENOENT 归类 command_not_installed", async () => {
  const checker = createTargetModelChecker({
    client: { execOnMachine: () => Promise.reject(Object.assign(new Error("spawn agy-swap ENOENT"), { code: "ENOENT" })) }, now: () => NOW,
  });
  const res = await checker.check({ machine: "m1", program: AGY, model: "gemini-4-neon-high", accountAlias: "agy-pool", argv: ["agy-swap", "run", "1", "--", "models"] });
  expect(res).toMatchObject({ ok: false, reason: "command_not_installed" });
});

it("#1148 评审1-4：逐号核对前先做设备级裸探测，设备未安装整体停下；默认号无该模型不拦", async () => {
  const calls: string[] = [];
  const mk = (bareCode: number, bareOut: string) => createAccountSelectionRuntime({
    herdrClient: {
      listTerminals: () => Promise.reject(new Error("unused")),
      execOnMachine: (params) => {
        calls.push(params.argv[0] ?? "");
        return Promise.resolve(params.argv[0] === "agy" ? fakeHcExecResult({ code: bareCode, stdout: bareOut }) : fakeHcExecResult({ code: 0, stdout: "gemini-4-neon-high\n" }));
      },
    },
    logger: { warn: () => undefined, info: () => undefined }, now: () => NOW,
  });
  const binding = bind("agy-pool", "1", "agy_swap");
  const verifierFor = (runtime: ReturnType<typeof mk>) => buildCandidateVerifier({
    runtime, program: AGY, model: "gemini-4-neon-high", machine: "m1", machineId: "m1", localCoreId: null, bindings: [binding],
  });
  const missing = verifierFor(mk(127, ""));
  expect(await missing?.({ accountAlias: "agy-pool", binding })).toMatchObject({ ok: false, scope: "device", reason: "command_not_installed" });
  expect(calls).toEqual(["agy"]);
  calls.length = 0;
  const defaultLacksModel = verifierFor(mk(0, "other-model\n"));
  expect(await defaultLacksModel?.({ accountAlias: "agy-pool", binding })).toEqual({ ok: true });
  expect(calls).toEqual(["agy", "agy-swap"]);
});

it("#1148 评审1-5：本机 m1 在 localCoreId 未就绪时仍用本机编号参与挑号", () => {
  expect(resolveSelectionMachineId({ isLocal: true, hcMachineId: null })).toBe("m1");
  expect(resolveSelectionMachineId({ isLocal: true, hcMachineId: "core-1" })).toBe("core-1");
  expect(resolveSelectionMachineId({ isLocal: false, hcMachineId: null })).toBeNull();
});

it("#1148 评审1-3：换号重起包装 m1 绑定时传 localCoreId，且兼容池不并入对接专用号", () => {
  const bindings = [bind("claude-a", "1", "cswap"), { ...bind("claude-b", "2", "cswap"), machineId: "core-1" }, bind("claude-liaison", "3", "cswap")];
  const liaison: RoleEntry = { ...LIAISON, accountAlias: "claude-liaison" };
  const lead: RoleEntry = { ...LIAISON, id: "lead", accountAlias: ["claude-a"] };
  const roster = relaunchRoster();
  const leadTerminal = leadTerminalFixture();
  const common = {
    roster, inbox: [], leadTerminal, leadRole: lead, aiProgram: CLAUDE, machineId: "core-1",
    localCoreId: "core-1", accountBindings: bindings, terminals: [], allRoles: [liaison, lead],
    throttle: new QuotaRelaunchThrottle({ gapMinutes: 1 }), herdrClient: unusedClient, herdrDispatch: unusedDispatch, reason: "r",
  };
  expect(resolveRelaunchPool(common)).toEqual(["claude-a", "claude-b"]);
  const argv = resolveLaunchArgv({ ...common, buildLeadCommand: () => ["claude"] }, "claude-a", "takeover");
  expect(argv.slice(0, 3)).toEqual(["cswap", "run", "1"]);
});

it("#1148 评审2-2：对接未配短名且主控机默认登录号 active 时，换号重起不并入该号", () => {
  const bindings = [bind("claude-a", "1", "cswap"), bind("claude-b", "2", "cswap"), bind("claude-default", "3", "cswap")];
  const unconfigured: RoleEntry = { ...LIAISON, accountAlias: undefined };
  const lead: RoleEntry = { ...LIAISON, id: "lead", accountAlias: ["claude-a"] };
  const win = { status: "measured" as const, usedPct: 10, resetsAt: iso(2) };
  const account = (id: string, active: boolean) => ({
    accountId: id, slotNumber: Number(id), shortName: null, active, disabled: false, planLabel: "Max" as const, fiveHour: win, sevenDay: win,
    extraPools: [], status: "ok" as const, unavailableReason: null, dataUpdatedAt: iso(-0.01), lastKnownAt: iso(-0.01), retryAt: null,
  });
  const quotaOutput: ListQuotaOutput = {
    providers: [{ provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: iso(-0.01), accounts: [account("1", false), account("2", false), account("3", true)] }],
    fetchedAt: iso(-0.01), cacheTtlSeconds: 180, nextManualRefreshAt: null,
  };
  const core = new FakeWorkGroupCore("/work");
  const pool = resolveRelaunchPool({
    roster: relaunchRoster(), inbox: [], leadTerminal: leadTerminalFixture(), leadRole: lead, aiProgram: CLAUDE, machineId: "m1", localCoreId: null,
    accountBindings: bindings, terminals: [], allRoles: [unconfigured, lead], quotaOutput, throttle: new QuotaRelaunchThrottle({ gapMinutes: 1 }),
    herdrClient: core.client, herdrDispatch: core.dispatch, reason: "r",
  });
  expect(pool).toEqual(["claude-a", "claude-b"]);
});

it("#1148 评审2-1：本机 m1 且 localCoreId 为空时，绑定校验与命令包装照常走通", () => {
  const binding = bind("agy-pool", "5", "agy_swap");
  const target = { isLocal: true, machineCode: "m1" as const, hcMachineName: "m1", hcMachineId: null };
  const role: RoleEntry = { ...LIAISON, id: "worker", aiProgram: "agy", invocation: "cli", model: "gemini-4-neon-high", accountAlias: "agy-pool", canSpawnChildren: false, machine: undefined };
  expect(validateRoleAccountBinding({ role, program: AGY, target, accountBindings: [binding], localCoreId: null })).toMatchObject({ ok: true, binding: { accountAlias: "agy-pool" } });
  const argv = applyAccountBindingToCommand({
    command: ["agy", "--model", "gemini-4-neon-high"], role, targetMachineCoreId: resolveSelectionMachineId(target), targetMachineName: "m1",
    accountBindings: [binding], localCoreId: null,
  });
  expect(argv.slice(0, 3)).toEqual(["agy-swap", "run", "5"]);
});

it("#1148 评审3-1：直接传 targetMachineCoreId: null 的本机 m1 仍包装账号，远端设备则保持不包装", () => {
  const binding = bind("agy-pool", "5", "agy_swap");
  const role: RoleEntry = { ...LIAISON, id: "worker", aiProgram: "agy", model: "gemini-4-neon-high", accountAlias: "agy-pool", canSpawnChildren: false, machine: undefined };
  const common = { command: ["agy", "--model", "gemini-4-neon-high"], role, targetMachineCoreId: null, accountBindings: [binding], localCoreId: null };
  expect(applyAccountBindingToCommand({ ...common, targetMachineName: "m1" }).slice(0, 3)).toEqual(["agy-swap", "run", "5"]);
  expect(applyAccountBindingToCommand({ ...common, targetMachineName: "box2" })).toEqual(common.command);
});

it("#1148 评审3-2：不预传 quotaOutput、经 accountRuntime 现读额度时，换号重起仍排除对接默认登录号", async () => {
  const bindings = [bind("claude-a", "1", "cswap"), bind("claude-b", "2", "cswap"), bind("claude-default", "3", "cswap")];
  const unconfigured: RoleEntry = { ...LIAISON, accountAlias: undefined };
  const lead: RoleEntry = { ...LIAISON, id: "lead", accountAlias: ["claude-a", "claude-b"] };
  const mk = (id: string, usedPct: number, active: boolean) => ({
    accountId: id, slotNumber: Number(id), shortName: null, active, disabled: false, planLabel: "Max" as const,
    fiveHour: { status: "measured" as const, usedPct: 5, resetsAt: iso(2) }, sevenDay: { status: "measured" as const, usedPct, resetsAt: iso(50) },
    extraPools: [], status: "ok" as const, unavailableReason: null, dataUpdatedAt: iso(-0.01), lastKnownAt: iso(-0.01), retryAt: null,
  });
  const output: ListQuotaOutput = {
    providers: [{ provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: iso(-0.01), accounts: [mk("1", 90, false), mk("2", 80, false), mk("3", 0, true)] }],
    fetchedAt: iso(-0.01), cacheTtlSeconds: 180, nextManualRefreshAt: null,
  };
  const accountRuntime = createAccountSelectionRuntime({
    quotaService: { listQuota: () => Promise.resolve(output), resolveAgentQuotaAccount: () => null, dispose: () => undefined },
    logger: { warn: () => undefined, info: () => undefined }, now: () => NOW,
  });
  const core = new FakeWorkGroupCore("/work");
  const picked = await selectReplacementAccount({
    roster: relaunchRoster(), inbox: [], leadTerminal: { ...leadTerminalFixture(), labels: { "orca.account": "claude-a" } }, leadRole: lead,
    aiProgram: CLAUDE, machineId: "m1", localCoreId: null, accountBindings: bindings, terminals: [], allRoles: [unconfigured, lead], nowMs: NOW,
    accountRuntime, throttle: new QuotaRelaunchThrottle({ gapMinutes: 1 }), herdrClient: core.client, herdrDispatch: core.dispatch, reason: "r",
  });
  expect(picked).toMatchObject({ ok: true, accountAlias: "claude-b" });
});
