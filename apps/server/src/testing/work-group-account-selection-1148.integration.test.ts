// #1148 验收测试（标准 3 服务端运行时闭环集成测试，覆盖标准 3 ①–⑦）。
// 使用现有 FakeWorkGroupCore + WiringCore + 内存 SQLite + 假 QuotaService + createHttpApp，不连外网、不起真实子进程。
//
// 预期行为与公开契约：
// - WorkGroupServiceOptions 已注入可选 quotaService?: QuotaService 与 supervisorLimits?: OrchestrationLimits；
// - spawnWorkGroupRole 通过 withGroupSpawnLock(groupId, fn) 串行化同组操作，调用 selectAccountForRole：
//   - 现读终端快照（记录 snapshotCapturedAtMs，<= 30s 复用、超龄重取）+ 内存保留句柄（bind 后按快照过滤、
//     绝不因第三组新快照提前物理删除，180s 或终端结束才回收）防并发扎堆；
//   - 接入 createTargetModelChecker 逐号核对，返回值与服务端日志一律剥离原始 stderr/stdout 防邮箱泄露；
//   - 无百分比 AccountSelectionRecord 写入 SpawnWorkGroupOutput.accountSelection、WorkGroupMemberRecord.accountSelection
//     及全失败时的 WorkGroupRosterDoc.recentSelectionFailures（环形最多 5 条）；
//   - AI 身份经 HTTP 调 POST /work-groups/{id}/spawn 与 GET /work-groups* 零出现 usedPct / resetsInHours / burnRateScore。
import {
  API_PREFIX, CONTRACT_VERSION, CONTRACT_VERSION_HEADER, LOCAL_MACHINE_CODE, ProjectIdSchema, RoleIdSchema,
  TerminalIdSchema, WorkGroupRosterDocSchema, parseJson, workGroupRosterDocName,
  type Identity, type ListQuotaOutput, type QuotaAccount,
} from "@orca-board/contract";
import { loadOrchestrationConfig } from "@orca-board/host-runtime";
import { afterEach, expect, it } from "vitest";
import { z } from "zod";
import { fakeHcExecResult } from "../adapters/herdr-exec-test-fixture.ts";
import type { HerdrClientPort, HerdrListResult, RemoteExecParams } from "../adapters/herdr-types.ts";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import { createSqliteStore } from "../adapters/sqlite-store.ts";
import { createHttpApp } from "../api/http-app.ts";
import { createAuthService } from "../service/auth-service.ts";
import { createBoardService } from "../service/board-service.ts";
import { createBoardEventBus } from "../service/event-bus.ts";
import { createQuestionService } from "../service/question-service.ts";
import type { QuotaService } from "../service/quota-service.ts";
import { createWorkGroupService } from "../service/work-group-service.ts";
import { FakeWorkGroupCore } from "./work-groups-805-core-test-fixture.ts";
import { WiringCore } from "./work-groups-910-core-test-fixture.ts";

const OWNER: Identity = { kind: "owner" };
const PROJECT_ID = ProjectIdSchema.parse("repo:0123456789abcdef");
const WORKER = RoleIdSchema.parse("worker");
const LEAD_TID = TerminalIdSchema.parse("m1:t1");
const API_BASE = ["http", "://", "127.0.0.1:47821", API_PREFIX].join("");
const T0 = Date.UTC(2026, 11, 21, 10, 0, 0);
const HOUR_MS = 3_600_000;
const FAKE_EMAIL = "leak-guard-test@secret-corp.invalid";
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const isoAt = (hours: number): string => new Date(T0 + hours * HOUR_MS).toISOString();

function prop(obj: unknown, key: string): unknown {
  if (typeof obj !== "object" || obj === null) return undefined;
  const value: unknown = Reflect.get(obj, key);
  return value;
}

function makeAccount(id: string, shortName: string, five: readonly [number, number | null], seven: readonly [number, number | null], extra: Partial<QuotaAccount> = {}): QuotaAccount {
  const mk = (pair: readonly [number, number | null]) => ({ status: "measured" as const, usedPct: pair[0], resetsAt: pair[1] === null ? null : isoAt(pair[1]) });
  return {
    accountId: id, slotNumber: Number.parseInt(id, 10), shortName, active: false, disabled: false, planLabel: "Ultra",
    fiveHour: mk(five), sevenDay: mk(seven), extraPools: [], status: "ok", unavailableReason: null,
    dataUpdatedAt: isoAt(-0.02), lastKnownAt: isoAt(-0.02), retryAt: null, ...extra,
  };
}

function makeQuotaService(accounts: readonly QuotaAccount[]): QuotaService {
  const output: ListQuotaOutput = {
    providers: [{ provider: "agy", status: "ok", unavailableReason: null, dataUpdatedAt: isoAt(-0.02), accounts: [...accounts] }],
    fetchedAt: isoAt(-0.02), cacheTtlSeconds: 180, nextManualRefreshAt: null,
  };
  return { listQuota: () => Promise.resolve(output), resolveAgentQuotaAccount: () => null, dispose: () => undefined };
}

function createGate() {
  let openFn = () => undefined;
  const promise = new Promise<undefined>((resolve) => { openFn = () => { resolve(undefined); return undefined; }; });
  return { promise, open: () => { openFn(); } };
}

function bindingToml(alias: string, ref: string, extra: readonly string[] = []): string {
  return ["[[account_bindings]]", 'machine_id = "m1"', `account_alias = "${alias}"`, 'adapter = "agy_swap"', `account_ref = "${ref}"`, ...extra].join("\n");
}

interface EnvOptions {
  readonly toml: string;
  readonly accounts: readonly QuotaAccount[];
  readonly swapExec?: (ref: string, params: RemoteExecParams) => ReturnType<typeof fakeHcExecResult>;
  readonly wrapList?: (inner: (all?: boolean) => Promise<HerdrListResult>) => (all?: boolean) => Promise<HerdrListResult>;
  readonly onRunTerminal?: () => Promise<void>;
}

function buildWrappedPorts(wiring: WiringCore, opts: EnvOptions) {
  const innerList = (all?: boolean) => wiring.client.listTerminals(all);
  const herdrClient: HerdrClientPort = {
    ...wiring.client,
    execOnMachine: (params) =>
      params.argv[0] === "agy-swap" && params.argv[1] === "run"
        ? Promise.resolve(opts.swapExec !== undefined ? opts.swapExec(params.argv[2] ?? "", params) : fakeHcExecResult({ code: 0, stdout: "gemini-helium-high\ngemini-4-neon-high\n" }))
        : wiring.client.execOnMachine(params),
    listTerminals: opts.wrapList !== undefined ? opts.wrapList(innerList) : innerList,
  };
  const herdrDispatch = {
    ...wiring.dispatch,
    runTerminal: async (params: Parameters<typeof wiring.dispatch.runTerminal>[0]) => {
      if (opts.onRunTerminal !== undefined) await opts.onRunTerminal();
      return wiring.dispatch.runTerminal(params);
    },
  };
  return { herdrClient, herdrDispatch };
}

async function setupEnv(opts: EnvOptions) {
  const logs: string[] = [];
  const rec = (level: string) => (event: string, fields?: Record<string, unknown>) => { logs.push(JSON.stringify({ level, event, fields })); };
  const logger: ServerLogger = { ...createNoopLogger(), info: rec("info"), warn: rec("warn"), error: rec("error"), debug: rec("debug") };
  let nowMs = T0;
  const core = new FakeWorkGroupCore("/tmp/orca-1148-work");
  await core.addTerminal("m1:t1");
  const wiring = new WiringCore(core);
  const { herdrClient, herdrDispatch } = buildWrappedPorts(wiring, opts);
  const store = createSqliteStore({ dbFile: ":memory:", backupsDir: "" });
  const authService = createAuthService({ store, logger, credentialFileStore: null, ownerTokenOverride: null });
  authService.ensureOwnerToken();
  const eventBus = createBoardEventBus({ store, retentionMaxEvents: 200, retentionMaxHours: 1 });
  const boardService = createBoardService({
    herdrClient,
    projectResolver: { resolveProject: () => Promise.resolve({ kind: "other", id: "other", machineCode: null, name: "Other" }), lookupRemoteRepo: () => Promise.resolve(null), clearCache: () => undefined },
    store, eventBus, logger, activityThrottleMs: 10, crashedAgentRetentionHours: 1, machinePollIntervalMs: 60_000,
  });
  const orchestration = await loadOrchestrationConfig({ localOverrideToml: `[ai_programs.agy]\nmodel_check_command = ["agy", "models", "--plain"]\n${opts.toml}\n` });
  const workGroupService = createWorkGroupService({
    herdrClient, herdrDispatch, boardService, store, configVersion: orchestration.version,
    roles: orchestration.roles, aiPrograms: orchestration.aiPrograms, workflow: orchestration.workflow,
    accountBindings: orchestration.accountBindings, quotaService: makeQuotaService(opts.accounts),
    supervisorLimits: orchestration.limits, authService, getApiBaseUrl: () => API_BASE,
    allowInsecureRemoteSpawnUrl: true, logger, now: () => new Date(nowMs),
  });
  const questionService = createQuestionService({ boardService, herdrDispatch, store, logger, roles: orchestration.roles });
  await boardService.start();
  const app = createHttpApp({ authService, boardService, questionService, workGroupService, logger, sseHeartbeatSeconds: 30 });
  cleanups.push(async () => { workGroupService.close(); questionService.close(); await boardService.stop(); core.detach(); store.close(); });
  const startGroup = async (issueNumber: number, leadTid = LEAD_TID) => {
    const res = await workGroupService.startWorkGroup(OWNER, { projectId: PROJECT_ID, issueNumber, leadTerminalId: leadTid });
    if (!res.ok) throw new Error(`startWorkGroup failed: ${JSON.stringify(res)}`);
    return res.output.groupId;
  };
  return { core, wiring, authService, workGroupService, app, logs, startGroup, advanceMs: (delta: number) => { nowMs += delta; } };
}

it("#1148 标准 3 ① 两假号一高(未满)一空连起三个分散落号，落盘 accountSelection 且更新标签与命令", async () => {
  const toml = ['[roles.worker]', 'account_alias = ["agy-high", "agy-empty"]', "", bindingToml("agy-high", "1"), "", bindingToml("agy-empty", "2")].join("\n");
  const env = await setupEnv({ toml, accounts: [makeAccount("1", "agy-high", [20, 2], [60, 100]), makeAccount("2", "agy-empty", [0, null], [0, null])] });
  const gid = await env.startGroup(11481);
  const picked: unknown[] = [];
  for (let i = 1; i <= 3; i += 1) {
    const res = await env.workGroupService.spawnWorkGroup(OWNER, { groupId: gid, role: WORKER, name: `wk-${String(i)}` });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const sel = res.ok ? prop(res.output, "accountSelection") : undefined;
    expect(sel).toMatchObject({ quotaDataStatus: "ok", borrowedExpiring: false });
    picked.push(prop(sel, "selectedAlias"));
  }
  expect(picked).toEqual(["agy-empty", "agy-high", "agy-empty"]);
  expect(env.wiring.roleRuns().map((r) => r.params.labels?.["orca.account"])).toEqual(["agy-empty", "agy-high", "agy-empty"]);
  const roster = WorkGroupRosterDocSchema.parse(env.core.readDoc(workGroupRosterDocName(gid)).value);
  expect(roster.members.map((m) => prop(m, "accountSelection"))).toEqual([
    expect.objectContaining({ selectedAlias: "agy-empty" }),
    expect.objectContaining({ selectedAlias: "agy-high" }),
    expect.objectContaining({ selectedAlias: "agy-empty" }),
  ]);
});

it("#1148 标准 3 ② 一满一空跳过满号、5h 快满跳过，全不可挑时写入花名册 recentSelectionFailures", async () => {
  const toml = ['[roles.worker]', 'account_alias = ["agy-full", "agy-5h-high", "agy-ok"]', "", bindingToml("agy-full", "1"), "", bindingToml("agy-5h-high", "2"), "", bindingToml("agy-ok", "3")].join("\n");
  const env = await setupEnv({
    toml,
    accounts: [makeAccount("1", "agy-full", [10, 2], [100, 40]), makeAccount("2", "agy-5h-high", [92, 2], [10, 40]), makeAccount("3", "agy-ok", [10, 2], [20, 40])],
  });
  const gid = await env.startGroup(11482);
  const res = await env.workGroupService.spawnWorkGroup(OWNER, { groupId: gid, role: WORKER, name: "wk-skip" });
  expect(res.ok, JSON.stringify(res)).toBe(true);
  expect(res.ok ? prop(res.output, "accountSelection") : undefined).toMatchObject({ selectedAlias: "agy-ok", skippedByReason: { quota_exhausted: 1, five_hour_quota_high: 1 } });

  const failEnv = await setupEnv({
    toml: ['[roles.worker]', 'account_alias = ["agy-full"]', "", bindingToml("agy-full", "1")].join("\n"),
    accounts: [makeAccount("1", "agy-full", [10, 2], [100, 40])],
  });
  const failGid = await failEnv.startGroup(114820);
  expect((await failEnv.workGroupService.spawnWorkGroup(OWNER, { groupId: failGid, role: WORKER, name: "wk-fail" })).ok).toBe(false);
  const failures = prop(failEnv.core.readDoc(workGroupRosterDocName(failGid)).value, "recentSelectionFailures");
  expect(Array.isArray(failures) && failures.length > 0).toBe(true);
});

it("#1148 标准 3 ③ 1 个快重置借用号 + 1 个池内空号连起三个不扎堆，且不借在跑对接终端的号", async () => {
  const toml = [
    '[roles.worker]', 'account_alias = ["agy-pool"]', "allow_borrow_expiring = true", "",
    bindingToml("agy-pool", "1"), "", bindingToml("agy-lend", "2", ["lendable = true"]), "", bindingToml("agy-liaison-live", "3", ["lendable = true"]),
  ].join("\n");
  const env = await setupEnv({
    toml,
    accounts: [makeAccount("1", "agy-pool", [0, null], [0, null]), makeAccount("2", "agy-lend", [10, 2], [20, 4]), makeAccount("3", "agy-liaison-live", [5, 2], [10, 2])],
  });
  await env.core.addTerminal("m1:t-liaison", { "orca.role": "liaison", "orca.account": "agy-liaison-live" });
  const gid = await env.startGroup(11483);
  const picks: { readonly alias: unknown; readonly borrowed: unknown }[] = [];
  for (let i = 1; i <= 3; i += 1) {
    const res = await env.workGroupService.spawnWorkGroup(OWNER, { groupId: gid, role: WORKER, name: `wk-b-${String(i)}` });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const sel = res.ok ? prop(res.output, "accountSelection") : undefined;
    picks.push({ alias: prop(sel, "selectedAlias"), borrowed: prop(sel, "borrowedExpiring") });
  }
  expect(picks).toEqual([{ alias: "agy-lend", borrowed: true }, { alias: "agy-pool", borrowed: false }, { alias: "agy-lend", borrowed: true }]);
});

it("#1148 标准 3 ④ 显式 --require-session 跳过本机默认登录号", async () => {
  const toml = ['[roles.worker]', 'account_alias = ["agy-default", "agy-alt"]', "", bindingToml("agy-default", "1", ['extra_args = ["--require-session"]']), "", bindingToml("agy-alt", "2")].join("\n");
  const env = await setupEnv({ toml, accounts: [makeAccount("1", "agy-default", [0, null], [0, null], { active: true }), makeAccount("2", "agy-alt", [10, 2], [20, 50])] });
  const gid = await env.startGroup(11484);
  const res = await env.workGroupService.spawnWorkGroup(OWNER, { groupId: gid, role: WORKER, name: "wk-req" });
  expect(res.ok, JSON.stringify(res)).toBe(true);
  expect(res.ok ? prop(res.output, "accountSelection") : undefined).toMatchObject({ selectedAlias: "agy-alt", skippedByReason: { account_is_default_login: 1 } });
});

it("#1148 标准 3 ⑤ 假换号工具在 stderr 打印假邮箱时，返回值、花名册与服务端日志零邮箱泄露", async () => {
  const toml = ['[roles.worker]', 'account_alias = ["agy-leak", "agy-good"]', "", bindingToml("agy-leak", "1"), "", bindingToml("agy-good", "2")].join("\n");
  const env = await setupEnv({
    toml,
    accounts: [makeAccount("1", "agy-leak", [0, null], [0, null]), makeAccount("2", "agy-good", [10, 2], [30, 80])],
    swapExec: (ref) => ref === "1" ? fakeHcExecResult({ code: 1, stderr: `ERROR: auth rejected for ${FAKE_EMAIL}\n` }) : fakeHcExecResult({ code: 0, stdout: "gemini-helium-high\n" }),
  });
  const gid = await env.startGroup(11485);
  const res = await env.workGroupService.spawnWorkGroup(OWNER, { groupId: gid, role: WORKER, name: "wk-leak" });
  expect(res.ok, JSON.stringify(res)).toBe(true);
  expect(res.ok ? prop(res.output, "accountSelection") : undefined).toMatchObject({ selectedAlias: "agy-good" });
  const combined = `${JSON.stringify(res)}\n${JSON.stringify(env.core.readDoc(workGroupRosterDocName(gid)).value)}\n${env.logs.join("\n")}`;
  expect(combined).not.toContain(FAKE_EMAIL);
});

it("#1148 标准 3 ⑥ AI 身份调 GET /work-groups* 与 spawn 零出现 usedPct/resetsInHours/burnRateScore", async () => {
  const toml = ['[roles.worker]', 'account_alias = ["agy-full", "agy-ok"]', "", bindingToml("agy-full", "1"), "", bindingToml("agy-ok", "2")].join("\n");
  const env = await setupEnv({ toml, accounts: [makeAccount("1", "agy-full", [10, 2], [100, 30]), makeAccount("2", "agy-ok", [25, 3], [40, 50])] });
  const gid = await env.startGroup(11486);
  const token = env.authService.issueCredential({ kind: "role", role: "lead", machineCode: LOCAL_MACHINE_CODE, projectId: PROJECT_ID, workGroupId: `m1:${gid}`, issueNumber: 11486 }).token;
  const req = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const response = await env.app.request(`${API_PREFIX}${path}`, {
      method,
      headers: { host: "127.0.0.1", [CONTRACT_VERSION_HEADER]: CONTRACT_VERSION, authorization: `Bearer ${token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, text: await response.text() };
  };
  const [spawnRes, listRes, getRes] = [await req("POST", `/work-groups/${gid}/spawn`, { role: "worker", name: "wk-ai" }), await req("GET", "/work-groups"), await req("GET", `/work-groups/${gid}`)];
  expect([spawnRes.status, listRes.status, getRes.status]).toEqual([200, 200, 200]);
  for (const text of [spawnRes.text, listRes.text, getRes.text]) expect(text).not.toMatch(/usedPct|resetsInHours|burnRateScore/u);
  expect(parseJson(spawnRes.text, z.object({ accountSelection: z.object({ selectedAlias: z.string() }) })).accountSelection.selectedAlias).toBe("agy-ok");
});

it("#1148 标准 3 ⑦ A/B/C 三组并发：C 新快照含 A 时不提前删 A 保留，B 持旧快照仍计入 A 与 C（埋错：去保留句柄必红）", async () => {
  const toml = ['[roles.worker]', 'account_alias = ["agy-1", "agy-2", "agy-3"]', "", bindingToml("agy-1", "1"), "", bindingToml("agy-2", "2"), "", bindingToml("agy-3", "3")].join("\n");
  const bCaptured = createGate();
  const releaseB = createGate();
  let interceptNext = false;
  const env = await setupEnv({
    toml,
    accounts: [makeAccount("1", "agy-1", [0, null], [0, null]), makeAccount("2", "agy-2", [0, null], [0, null]), makeAccount("3", "agy-3", [0, null], [0, null])],
    wrapList: (inner) => async (all) => {
      const snapshot = await inner(all);
      if (interceptNext) { interceptNext = false; bCaptured.open(); await releaseB.promise; }
      return snapshot;
    },
  });
  await env.core.addTerminal("m1:t2");
  await env.core.addTerminal("m1:t3");
  const [gA, gB, gC] = [await env.startGroup(114871, TerminalIdSchema.parse("m1:t1")), await env.startGroup(114872, TerminalIdSchema.parse("m1:t2")), await env.startGroup(114873, TerminalIdSchema.parse("m1:t3"))];
  interceptNext = true;
  const promiseB = env.workGroupService.spawnWorkGroup(OWNER, { groupId: gB, role: WORKER, name: "wk-b" });
  await bCaptured.promise;
  env.advanceMs(500);
  const resA = await env.workGroupService.spawnWorkGroup(OWNER, { groupId: gA, role: WORKER, name: "wk-a" });
  env.advanceMs(500);
  const resC = await env.workGroupService.spawnWorkGroup(OWNER, { groupId: gC, role: WORKER, name: "wk-c" });
  env.advanceMs(500);
  releaseB.open();
  const resB = await promiseB;
  expect([resA.ok, resC.ok, resB.ok]).toEqual([true, true, true]);
  expect([resA, resC, resB].map((r) => (r.ok ? prop(prop(r.output, "accountSelection"), "selectedAlias") : null))).toEqual(["agy-1", "agy-2", "agy-3"]);
});

it("#1148 标准 3 ⑦ 两工作组在未绑定 runTerminal 飞行期并发起角色时，靠未绑定保留句柄分散落号（埋错：去保留句柄必红）", async () => {
  const toml = ['[roles.worker]', 'account_alias = ["agy-1", "agy-2"]', "", bindingToml("agy-1", "1"), "", bindingToml("agy-2", "2")].join("\n");
  const firstEntered = createGate();
  const allowFinish = createGate();
  let runCount = 0;
  const env = await setupEnv({
    toml,
    accounts: [makeAccount("1", "agy-1", [0, null], [0, null]), makeAccount("2", "agy-2", [0, null], [0, null])],
    onRunTerminal: async () => { runCount += 1; if (runCount === 1) { firstEntered.open(); await allowFinish.promise; } },
  });
  await env.core.addTerminal("m1:t2");
  const [gA, gB] = [await env.startGroup(114881, TerminalIdSchema.parse("m1:t1")), await env.startGroup(114882, TerminalIdSchema.parse("m1:t2"))];
  const pA = env.workGroupService.spawnWorkGroup(OWNER, { groupId: gA, role: WORKER, name: "wk-flight-a" });
  await firstEntered.promise;
  const resB = await env.workGroupService.spawnWorkGroup(OWNER, { groupId: gB, role: WORKER, name: "wk-flight-b" });
  allowFinish.open();
  const resA = await pA;
  expect([resA.ok, resB.ok]).toEqual([true, true]);
  expect([resA.ok ? prop(prop(resA.output, "accountSelection"), "selectedAlias") : null, resB.ok ? prop(prop(resB.output, "accountSelection"), "selectedAlias") : null]).toEqual(["agy-1", "agy-2"]);
});
