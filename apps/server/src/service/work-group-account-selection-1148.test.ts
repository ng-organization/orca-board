// #1148 验收测试（标准 3 ⑤ 逐号模型核对防邮箱泄露与错误分类、⑧ #1029 换号重起共用 selectAccountForRole
// 并删除旧 selectAlternateLeadAccount）。纯内存单元测试，不起进程、不碰 SQLite 与外网。
//
// 预期导出路径与精确签名：
// - apps/server/src/service/work-group-model-check.ts：
//   createTargetModelChecker({ client, now, ttlMs? }) 的 check(input) 支持可选 accountAlias?: string 与
//   argv?: readonly string[]（用于逐号包装核对，缓存键含 (machine, programId, accountAlias, argv)）：
//   1. 经账号包装执行的核对失败时，返回值 message 严禁包含原始 stderr/stdout（防假换号工具打印邮箱泄露）；
//   2. 裸探测返回 127 或抛 ENOENT 归类 reason = "command_not_installed"；
//   3. 包装核对丢弃 stderr 前识别无隔离平台错误归类 reason = "account_isolation_unavailable" 且 message 不含原始 stderr。
// - apps/server/src/service/work-group-supervisor-relaunch.ts：
//   1. 删除旧导出 selectAlternateLeadAccount；
//   2. relaunchQuotaExhaustedLead 共用 selectAccountForRole（rankAccountCandidates 新口径）：
//      按 burnRateScore 排序而非旧 usedPct 简单升序，且按 fiveHourQuotaCapPct(默认 90) 跳过 5h 快满候选号。
import {
  AiProgramEntrySchema, WorkGroupRosterDocSchema, workGroupRosterDocName,
  type AccountBindingEntry, type AiProgramEntry, type ListQuotaOutput, type RoleEntry, type WorkGroupRosterDoc,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import type { HerdrDispatchPort } from "../adapters/herdr-dispatch.ts";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrRunParams, HerdrTerminal, RemoteExecParams } from "../adapters/herdr-types.ts";
import { FakeWorkGroupCore } from "../testing/work-groups-805-core-test-fixture.ts";
import { createTargetModelChecker } from "./work-group-model-check.ts";
import * as relaunchMod from "./work-group-supervisor-relaunch.ts";

const T0 = Date.UTC(2026, 11, 21, 9, 0, 0);
const HOUR_MS = 3_600_000;
const FAKE_EMAIL = "leaked-swap-owner@secret-corp.invalid";
const WORKTREE = "/work/fake-1148-wt";
const GROUP_ID = "wg-1148-relaunch";

const AGY_PROG = AiProgramEntrySchema.parse({
  id: "agy", mode: "cli", adapter: "builtin:agy",
  modelCheckCommand: ["agy", "models", "--plain"], modelVendorRules: { gemini: "google", claude: "anthropic" },
});
const CLAUDE_PROG: AiProgramEntry = AiProgramEntrySchema.parse({
  id: "claude_code", mode: "cli", adapter: "builtin:claude_code",
  command: ["claude"], modelVendorRules: { claude: "anthropic" },
});

const isoAt = (offsetHours: number): string => new Date(T0 + offsetHours * HOUR_MS).toISOString();

function invokeCheck(checker: ReturnType<typeof createTargetModelChecker>, input: Readonly<Record<string, unknown>>): Promise<unknown> {
  const fn: unknown = Reflect.get(checker, "check");
  if (typeof fn !== "function") throw new Error("checker 缺少 check 方法");
  return Promise.resolve<unknown>(Reflect.apply(fn, checker, [input]));
}

it("#1148 标准 3 ⑤ 缓存键区分 (machine, programId, accountAlias, argv)，同设备同程序不同账号各自核对", async () => {
  const calls: RemoteExecParams[] = [];
  const client: Pick<HerdrClientPort, "execOnMachine"> = {
    execOnMachine: (params) => {
      calls.push(params);
      return Promise.resolve(fakeHcExecResult({ code: 0, stdout: params.argv[2] === "1" ? "gemini-helium-high\n" : "gemini-4-neon-high\n" }));
    },
  };
  const checker = createTargetModelChecker({ client, now: () => T0, ttlMs: 60_000 });
  const argv1 = ["agy-swap", "run", "1", "--no-failover", "--", "models", "--plain"];
  const argv2 = ["agy-swap", "run", "2", "--no-failover", "--", "models", "--plain"];
  expect(await invokeCheck(checker, { machine: "m1", program: AGY_PROG, model: "gemini-helium-high", accountAlias: "agy-one", argv: argv1 })).toMatchObject({ ok: true, verified: true });
  expect(await invokeCheck(checker, { machine: "m1", program: AGY_PROG, model: "gemini-helium-high", accountAlias: "agy-one", argv: argv1 })).toMatchObject({ ok: true, verified: true });
  expect(await invokeCheck(checker, { machine: "m1", program: AGY_PROG, model: "gemini-helium-high", accountAlias: "agy-two", argv: argv2 })).toMatchObject({ ok: false, reason: "model_not_available" });
  expect(calls).toHaveLength(2);
  expect(calls[0]?.argv).toEqual(argv1);
  expect(calls[1]?.argv).toEqual(argv2);
});

it("#1148 标准 3 ⑤ 假换号工具在 stderr 打印假邮箱并失败时，返回值零邮箱泄露且不回显原始 stderr", async () => {
  const client: Pick<HerdrClientPort, "execOnMachine"> = {
    execOnMachine: () => Promise.resolve(fakeHcExecResult({ code: 1, stderr: `FATAL: session mismatch for ${FAKE_EMAIL} (slot=1) token_dump=abc\n` })),
  };
  const checker = createTargetModelChecker({ client, now: () => T0 });
  const res = await invokeCheck(checker, {
    machine: "m1", program: AGY_PROG, model: "gemini-helium-high", accountAlias: "agy-bad",
    argv: ["agy-swap", "run", "1", "--no-failover", "--", "models", "--plain"],
  });
  const serialized = JSON.stringify(res);
  expect(res).toMatchObject({ ok: false });
  expect(serialized).not.toContain(FAKE_EMAIL);
  expect(serialized).not.toContain("token_dump=abc");
});

it("#1148 标准 3 ⑤ 丢弃 stderr 前识别无隔离平台错误归类为 account_isolation_unavailable，且不泄露邮箱", async () => {
  const client: Pick<HerdrClientPort, "execOnMachine"> = {
    execOnMachine: () => Promise.resolve(fakeHcExecResult({ code: 1, stderr: `Error: platform does not support isolated session for ${FAKE_EMAIL} (account isolation unavailable)\n` })),
  };
  const checker = createTargetModelChecker({ client, now: () => T0 });
  const res = await invokeCheck(checker, {
    machine: "m1", program: AGY_PROG, model: "gemini-helium-high", accountAlias: "agy-no-iso",
    argv: ["agy-swap", "run", "1", "--no-failover", "--", "models", "--plain"],
  });
  const serialized = JSON.stringify(res);
  expect(res).toMatchObject({ ok: false, reason: "account_isolation_unavailable" });
  expect(serialized).not.toContain(FAKE_EMAIL);
});

it("#1148 标准 3 ⑤ 裸探测退出码 127 与 ENOENT 均归类为 command_not_installed", async () => {
  const c1 = createTargetModelChecker({ client: { execOnMachine: () => Promise.resolve(fakeHcExecResult({ code: 127, stderr: "sh: agy: command not found\n" })) }, now: () => T0 });
  const c2 = createTargetModelChecker({ client: { execOnMachine: () => Promise.reject(Object.assign(new Error("spawn agy ENOENT"), { code: "ENOENT" })) }, now: () => T0 });
  expect(await c1.check({ machine: "m1", program: AGY_PROG, model: "gemini-helium-high" })).toMatchObject({ ok: false, reason: "command_not_installed" });
  expect(await c2.check({ machine: "m1", program: AGY_PROG, model: "gemini-helium-high" })).toMatchObject({ ok: false, reason: "command_not_installed" });
});

function makeLeadRole(aliases: readonly string[]): RoleEntry {
  return {
    id: "lead", layer: 2, displayName: "Lead", summary: "Coordinates group work.",
    invocation: "cli", aiProgram: "claude_code", model: "claude-opus-5-5",
    accountAlias: [...aliases], machine: "m1", canSpawnChildren: true,
    mustDifferVendorFrom: [], escalateQuestionsToParent: false, toolPolicy: "read_only",
  };
}

function makeQuotaAcct(
  id: string, shortName: string,
  fiveHour: readonly [number, number | null], sevenDay: readonly [number, number | null],
): ListQuotaOutput["providers"][number]["accounts"][number] {
  const mk = (pair: readonly [number, number | null]) => ({ status: "measured" as const, usedPct: pair[0], resetsAt: pair[1] === null ? null : isoAt(pair[1]) });
  return {
    accountId: id, slotNumber: Number.parseInt(id, 10), shortName, active: false, disabled: false, planLabel: "Max",
    fiveHour: mk(fiveHour), sevenDay: mk(sevenDay), extraPools: [],
    status: "ok", unavailableReason: null, dataUpdatedAt: isoAt(-0.02), lastKnownAt: isoAt(-0.02), retryAt: null,
  };
}

function makeRelaunchRoster(): WorkGroupRosterDoc {
  return {
    groupId: GROUP_ID, projectId: "repo:0123456789abcdef", issueNumber: 1148, issueQueue: [], completedIssues: [],
    leadTerminalId: "t-lead", configVersion: "c".repeat(64), createdAt: isoAt(-1),
    members: [], worktrees: [], scratchDirs: [], pendingCleanupDirs: [], isolatedSessions: [],
  };
}

async function runRelaunchScenario(aliases: readonly string[], accounts: ListQuotaOutput["providers"][number]["accounts"]) {
  const core = new FakeWorkGroupCore(WORKTREE);
  const roster = makeRelaunchRoster();
  core.writeDocDirect(workGroupRosterDocName(GROUP_ID), roster);
  const labels: Record<string, string> = { group: GROUP_ID, "orca.role": "lead", "orca.name": "lead-1148", "orca.ticket": "1148", "orca.model": "claude-opus-5-5", "orca.account": "claude-cur" };
  await core.addTerminal("t-lead", labels);
  const leadTerminal: HerdrTerminal = {
    address: "t-lead", name: "t-lead", parent: null, labels, argv: ["claude"], cwd: WORKTREE,
    state: "live", created_ms: T0 - HOUR_MS, title: "", turn: 3, reported: true,
    status: { state: "error", msg: "Claude usage limit reached" }, status_ms: T0 - 60_000,
  };
  const runs: HerdrRunParams[] = [];
  const dispatch: HerdrDispatchPort = {
    ...core.dispatch,
    runTerminal: async (params) => {
      runs.push(params);
      const addr = `t-relaunch-${String(runs.length)}`;
      await core.addTerminal(addr, params.labels ?? {});
      return { ...leadTerminal, address: addr, name: addr, argv: [...params.argv], status: { state: "idle" } };
    },
  };
  const bindings: AccountBindingEntry[] = aliases.map((alias, idx) => ({ machineId: "m1", accountAlias: alias, adapter: "cswap", accountRef: String(idx + 1) }));
  const quotaOutput: ListQuotaOutput = {
    providers: [{ provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: isoAt(-0.02), accounts }],
    fetchedAt: isoAt(-0.02), cacheTtlSeconds: 180, nextManualRefreshAt: null,
  };
  const throttle = new relaunchMod.QuotaRelaunchThrottle({ gapMinutes: 10 });
  const outcome = await relaunchMod.relaunchQuotaExhaustedLead({
    roster, inbox: [], leadTerminal, leadRole: makeLeadRole(aliases), aiProgram: CLAUDE_PROG,
    machineId: "m1", accountBindings: bindings, terminals: [leadTerminal], quotaOutput,
    throttle, herdrClient: core.client, herdrDispatch: dispatch, reason: "quota exhausted", nowMs: T0,
  });
  const saved = WorkGroupRosterDocSchema.parse(core.readDoc(workGroupRosterDocName(GROUP_ID)).value);
  return { outcome, runs, saved };
}

it("#1148 标准 3 ⑧ work-group-supervisor-relaunch.ts 已删除旧导出 selectAlternateLeadAccount", () => {
  expect(Reflect.get(relaunchMod, "selectAlternateLeadAccount")).toBeUndefined();
});

it("#1148 标准 3 ⑧ relaunchQuotaExhaustedLead 按 burnRateScore 挑中快清零号而非旧逻辑的低用量长周期号", async () => {
  const { outcome, runs } = await runRelaunchScenario(
    ["claude-cur", "claude-low-used", "claude-fast-reset"],
    [makeQuotaAcct("1", "claude-cur", [100, 2], [80, 30]), makeQuotaAcct("2", "claude-low-used", [10, 2], [20, 150]), makeQuotaAcct("3", "claude-fast-reset", [10, 2], [60, 10])],
  );
  expect(outcome).toMatchObject({ ok: true, newAccountAlias: "claude-fast-reset" });
  expect(runs[0]?.labels?.["orca.account"]).toBe("claude-fast-reset");
});

it("#1148 标准 3 ⑧ relaunchQuotaExhaustedLead 按 fiveHourQuotaCapPct(90) 跳过 5h 快满候选号", async () => {
  const { outcome } = await runRelaunchScenario(
    ["claude-cur", "claude-5h-high", "claude-healthy"],
    [makeQuotaAcct("1", "claude-cur", [100, 2], [70, 30]), makeQuotaAcct("2", "claude-5h-high", [92, 2], [10, 8]), makeQuotaAcct("3", "claude-healthy", [30, 2], [95, 80])],
  );
  expect(outcome).toMatchObject({ ok: true, newAccountAlias: "claude-healthy" });
});
