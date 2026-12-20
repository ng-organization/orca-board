// 验收测试：#979（#972 对话额度 3/4）第 1、2 条的接口层——GET /quota/agents/{agentId} 的第 3 级对话自报归属、防泄露，
// 以及窗口级重置与记录级年龄过期分开判。只看外面看得到的：真后台 + 假 herdr-core（header-telemetry-940-test-fixture.ts），只经 HTTP。
// - 转存文件与 by-pid 索引由 session-quota-979-test-fixture.ts 按契约格式手工放进 <stateDir>/claude-session-quota/（不依赖小单 2a 的包装脚本）。
// - by-pid：终端 pid 是真起的两层进程树的根，索引按子进程 pid 写；回落：终端有对话记录时假会话定位给 sess-940-<地址>，
//   放好文件后先 GET 一次对话让对话服务定位当前对话，再查额度。回落用的终端 pid 一律指向一个没有子进程、也没有索引的进程，免得误中别人的索引。
// - 查额度命令（quota_command）用临时目录里的假命令：没配、退出码 1、全部账号被限流、正常但没有 runningInstances 四种。
// - 默认过期秒数 900（不在 config.toml 里改）：staleAt = receivedAt + 900 秒。
// 页面上的「—」「已重置 · 待刷新」「已过期 · 截至 …」见 board-header-quota-979*.e2e.test.ts。
// 第 4 条（pnpm run check:i18n 与 pnpm run check 全绿）判单时直接跑命令，不另写测试。
import { GetAgentQuotaOutputSchema, LOCAL_MACHINE_CODE, findQuotaLeakViolations, type GetAgentQuotaOutput } from "@orca-board/contract";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  apiGet, cleanupTelemetry, ownerLine, replyLine, spawnProcessTree, startTelemetryServer,
  type FakeTerminal, type LiveProcessTree, type TelemetryServer,
} from "./header-telemetry-940-test-fixture.ts";
import { cleanupQuotaApi, writeFakeQuotaCommand, type FakeQuotaCommand } from "./quota-api-test-fixture.ts";
import { LEAK, PRIVATE_TOKENS, cswapFleetStdout } from "./quota-tool-output-test-fixture.ts";
import { buildReport, placePidIndex, placeReport, placeTamperedReport, type ReportSpec } from "./session-quota-979-test-fixture.ts";

const EMAIL_LIKE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/u;
const STALE_AFTER_MS = 900_000;
const DAYS_3 = 3 * 24 * 60;
const RECORDS = [ownerLine(1, "how much quota is left?"), replyLine(2, "claude-opus-5-5", { input: 1_000, cacheCreation: 9_000, cacheRead: 90_000 })];

const AGY_STEPS = [{ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>how much quota is left?</USER_REQUEST>" }];

const DUAL: ReportSpec = { ageMinutes: 2, fiveHour: { usedPct: 23.5, resetInMinutes: 120 }, sevenDay: { usedPct: 41.2, resetInMinutes: DAYS_3 } };

/** 一份放好的转存：会话号与当初写进去的记录（断言 dataUpdatedAt / staleAt 用）。 */
interface Placed { readonly sessionId: string; readonly receivedAt: string }

interface Case {
  readonly started: TelemetryServer;
  readonly placed: Map<string, Placed>;
  /** 按后台现在的钟放一份转存；by 给了进程树就同时写 by-pid 索引（子进程 pid → 会话号）。 */
  readonly report: (address: string, spec: ReportSpec, by?: LiveProcessTree) => void;
}

const fallbackSession = (address: string): string => `sess-940-${address}`;
const bypidSession = (address: string): string => `sess-979-${address}-bypid`;

async function startCase(terminals: readonly FakeTerminal[], configToml?: string): Promise<Case> {
  const started = await startTelemetryServer({ terminals, ...(configToml !== undefined ? { configToml } : {}) });
  const stateDir = started.server.config.paths.stateDir;
  const placed = new Map<string, Placed>();
  return {
    started, placed,
    report: (address, spec, by) => {
      const nowMs = Date.now();
      const sessionId = by !== undefined ? bypidSession(address) : fallbackSession(address);
      const record = buildReport(sessionId, spec, nowMs);
      placeReport(stateDir, record);
      if (by !== undefined) placePidIndex(stateDir, by.leafPid, sessionId, nowMs);
      placed.set(address, { sessionId, receivedAt: record.receivedAt });
    },
  };
}

/** 让对话服务定位一下这些 AI 的当前对话（回落用）。 */
async function locateConversations(c: Case, addresses: readonly string[]): Promise<void> {
  for (const address of addresses) {
    const reply = await apiGet(c.started.server, `/agents/${encodeURIComponent(`${LOCAL_MACHINE_CODE}:${address}`)}/conversation`);
    expect(reply.status, `GET conversation of ${address}: ${reply.text.slice(0, 200)}`).toBe(200);
  }
}

/** 交办人调 GET /quota/agents/m1:<地址>：200、过契约、不含邮箱 / 家目录路径 / 隐私串；返回解析后的响应。 */
async function quotaOf(c: Case, address: string): Promise<GetAgentQuotaOutput> {
  const reply = await apiGet(c.started.server, `/quota/agents/${encodeURIComponent(`${LOCAL_MACHINE_CODE}:${address}`)}`);
  expect(reply.status, reply.text.slice(0, 400)).toBe(200);
  expect(reply.text, "响应里不许出现邮箱").not.toMatch(EMAIL_LIKE);
  expect(findQuotaLeakViolations(reply.text).map((v) => v.kind), "响应里不许出现邮箱或家目录路径").toEqual([]);
  expect(PRIVATE_TOKENS.filter((token) => reply.text.includes(token)), "响应里不许出现隐私串").toEqual([]);
  return GetAgentQuotaOutputSchema.parse(reply.body);
}

/** 命中合法自报记录时的固定形状：来源是对话自报、不带账号身份、dataUpdatedAt = receivedAt、staleAt = receivedAt + 900 秒。 */
function expectSelfReported(c: Case, address: string, body: GetAgentQuotaOutput): void {
  const placed = c.placed.get(address);
  expect(body).toMatchObject({
    agentId: `${LOCAL_MACHINE_CODE}:${address}`, provider: "claude_code", status: "matched", unavailableReason: null,
    source: "session_self_reported", accountId: null, slotNumber: null, shortName: null, poolKey: null,
  });
  expect(Date.parse(body.dataUpdatedAt ?? ""), "dataUpdatedAt 等于记录的 receivedAt").toBe(Date.parse(placed?.receivedAt ?? "missing"));
  expect(Date.parse(body.staleAt ?? ""), "staleAt 等于 receivedAt + 900 秒").toBe(Date.parse(placed?.receivedAt ?? "missing") + STALE_AFTER_MS);
}

const measured = (usedPct: number): Readonly<Record<string, unknown>> => ({ status: "measured", usedPct });

async function cleanupAll(): Promise<void> {
  await cleanupTelemetry();
  await cleanupQuotaApi();
}

function claudeQuotaToml(command: FakeQuotaCommand): string {
  return ["[providers.claude_code]", `quota_command = ${JSON.stringify(command.argv)}`, `[accounts.${LOCAL_MACHINE_CODE}.claude_code]`, 'claude-calm = "1"', ""].join("\n");
}

/** cswap：唯一的 1 号账号被限流（http-429，没有可用额度）。 */
function rateLimitedStdout(): string {
  const account = {
    number: 1, email: LEAK.email, alias: LEAK.alias, active: true, usageStatus: "unavailable", usage: null,
    usageError: "http-429", usageRetryAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  };
  return JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, accounts: [account] });
}

// ───────── 没配 quota_command ─────────
let main: Case | null = null;
const mainCase = (): Case => {
  if (main === null) throw new Error("#979 case server was not started");
  return main;
};

beforeAll(async () => {
  const [byPid, bare, empty, leakPid, agyTree] = await Promise.all([spawnProcessTree(), spawnProcessTree(), spawnProcessTree(), spawnProcessTree(), spawnProcessTree()]);
  const viaFallback = (address: string): FakeTerminal => ({ address, app: "claude-code", argv: ["claude"], pid: bare.leafPid, records: RECORDS });
  const c = await startCase([
    { address: "a1", app: "claude-code", argv: ["claude"], pid: byPid.rootPid },
    viaFallback("a2"), { address: "a3", app: "claude-code", argv: ["claude"], pid: empty.rootPid }, viaFallback("a4"), viaFallback("a5"),
    viaFallback("a6"), viaFallback("a7"), viaFallback("a8"), viaFallback("a10"), viaFallback("l1"), viaFallback("l2"),
    { address: "l3", app: "claude-code", argv: ["claude"], pid: leakPid.rootPid },
    { address: "a9", app: "agy", argv: ["agy", "--model", "claude-opus-5-5-high"], pid: agyTree.rootPid, records: AGY_STEPS },
  ]);
  main = c;
  const stateDir = c.started.server.config.paths.stateDir;
  c.report("a1", DUAL, byPid);
  c.report("a2", DUAL);
  c.report("a4", { ...DUAL, sevenDay: "not_reported" });
  c.report("a5", { ...DUAL, fiveHour: "not_reported" });
  c.report("a6", { ageMinutes: 5, fiveHour: { usedPct: 96, resetInMinutes: -1 }, sevenDay: { usedPct: 85, resetInMinutes: DAYS_3 } });
  c.report("a7", { ageMinutes: 5, fiveHour: { usedPct: 96, resetInMinutes: -1 }, sevenDay: { usedPct: 30, resetInMinutes: DAYS_3 } });
  c.report("a8", { ageMinutes: 20, fiveHour: { usedPct: 30, resetInMinutes: 120 }, sevenDay: { usedPct: 85, resetInMinutes: DAYS_3 } });
  c.report("a9", DUAL, agyTree);
  placeReport(stateDir, buildReport(fallbackSession("a9"), DUAL, Date.now()));
  placeTamperedReport(stateDir, buildReport(fallbackSession("l1"), DUAL, Date.now()), { top: { account: LEAK.email } });
  placeTamperedReport(stateDir, buildReport(fallbackSession("l2"), DUAL, Date.now()), { fiveHour: { cwd: LEAK.cwd } });
  placeReport(stateDir, buildReport(bypidSession("l3"), DUAL, Date.now()));
  placePidIndex(stateDir, leakPid.leafPid, bypidSession("l3"), Date.now(), { account: LEAK.instanceAccount, cwd: LEAK.cwd });
  await locateConversations(c, ["a2", "a4", "a5", "a6", "a7", "a8", "a9", "a10", "l1", "l2"]);
});
afterAll(cleanupAll);

it.each(["a1", "a2"])("#979 第 1 条 没配 quota_command、有合法转存（a1 经 by-pid 索引、a2 回落对话服务当前对话 sessionId）：m1:%s 返回 matched + session_self_reported + 5 小时 / 7 天窗口 + dataUpdatedAt / staleAt", async (address) => {
  const body = await quotaOf(mainCase(), address);
  expectSelfReported(mainCase(), address, body);
  expect(body).toMatchObject({ fiveHour: measured(23.5), sevenDay: measured(41.2), stale: false, hasHighUsage: false });
});

it.each(["a3", "a10"])("#979 第 1 条 没有对应转存文件（a3 无索引无对话、a10 有当前对话但没转存）：m1:%s 返回 unidentified、source / staleAt 为 null", async (address) => {
  expect(await quotaOf(mainCase(), address)).toMatchObject({
    status: "unidentified", source: null, staleAt: null, accountId: null, fiveHour: null, sevenDay: null, hasHighUsage: false,
  });
});

it.each([
  { address: "l1", what: "额度文件顶层塞了邮箱" },
  { address: "l2", what: "5 小时窗口里塞了家目录路径" },
  { address: "l3", what: "by-pid 索引里塞了邮箱与家目录路径" },
])("#979 第 1 条 转存被篡改（$what）：后台拒绝采用或清洗，接口绝不返回邮箱 / 家目录路径（m1:$address）", async ({ address }) => {
  const body = await quotaOf(mainCase(), address);
  expect(JSON.stringify(body)).not.toContain(LEAK.cwd);
});

it("#979 第 1 条 agy 终端即使有同会话号的转存与 by-pid 索引也不读对话自报", async () => {
  const body = await quotaOf(mainCase(), "a9");
  expect(body.provider).toBe("agy");
  expect(body.source ?? null, "agy 不走对话自报").not.toBe("session_self_reported");
  expect(body.status, "agy 没配额度命令，不会被认成 matched").not.toBe("matched");
});

it.each([
  { address: "a4", what: "只报 5 小时", fiveHour: measured(23.5), sevenDay: { status: "not_reported" } },
  { address: "a5", what: "只报 7 天", fiveHour: { status: "not_reported" }, sevenDay: measured(41.2) },
])("#979 第 2 条 $what：缺的那条窗口是 not_reported", async ({ address, fiveHour, sevenDay }) => {
  const body = await quotaOf(mainCase(), address);
  expectSelfReported(mainCase(), address, body);
  expect(body).toMatchObject({ fiveHour, sevenDay, stale: false });
});

it.each([
  { address: "a6", what: "5 小时 96% 已过重置时间、7 天 85% 未重置", hasHighUsage: true },
  { address: "a7", what: "5 小时 96% 已过重置时间、7 天 30%", hasHighUsage: false },
])("#979 第 2 条 记录 5 分钟前收到（未超 staleAt）、$what：stale=false，hasHighUsage=$hasHighUsage（只看未重置的窗口）", async ({ address, hasHighUsage }) => {
  const body = await quotaOf(mainCase(), address);
  expectSelfReported(mainCase(), address, body);
  expect(body).toMatchObject({ stale: false, hasHighUsage });
});

it("#979 第 2 条 记录 20 分钟前收到（超过 staleAt）：stale=true、hasHighUsage=false（7 天 85% 也不亮），旧百分比与重置时间照样返回", async () => {
  const body = await quotaOf(mainCase(), "a8");
  expectSelfReported(mainCase(), "a8", body);
  expect(body).toMatchObject({ stale: true, hasHighUsage: false, fiveHour: measured(30), sevenDay: measured(85) });
  expect(Date.parse(body.staleAt ?? ""), "staleAt 已经过去").toBeLessThan(Date.now());
  expect(body.fiveHour?.status === "measured" ? body.fiveHour.resetsAt : null, "5 小时窗口仍带重置时间").not.toBeNull();
});

// ───────── 配了 quota_command，但失败 / 限流 / 找不到账号 ─────────
const QUOTA_COMMANDS = [
  { what: "quota_command 退出码 1", plan: { stdout: "", exitCode: 1 }, accountPool: "unavailable" },
  { what: "quota_command 全部账号被限流（http-429）", plan: { stdout: rateLimitedStdout() }, accountPool: "unavailable" },
  { what: "quota_command 正常但没有 runningInstances（找不到账号）", plan: { stdout: cswapFleetStdout() }, accountPool: "matched" },
] as const;

describe.each(QUOTA_COMMANDS)("#979 $what", ({ plan, accountPool }) => {
  let c: Case | null = null;
  const ready = (): Case => {
    if (c === null) throw new Error("#979 case server was not started");
    return c;
  };

  beforeAll(async () => {
    const [byPid, bare] = await Promise.all([spawnProcessTree(), spawnProcessTree()]);
    const command = writeFakeQuotaCommand("claude-quota-fake-979", plan);
    c = await startCase([
      { address: "b1", app: "claude-code", argv: ["claude"], pid: byPid.rootPid },
      { address: "b2", app: "claude-code", argv: ["claude"], pid: bare.leafPid, records: RECORDS },
      { address: "b3", app: "claude-code", argv: ["claude"], pid: bare.leafPid, records: RECORDS, labels: { "orca.account": "claude-calm" } },
    ], claudeQuotaToml(command));
    c.report("b1", DUAL, byPid);
    c.report("b2", DUAL);
    c.report("b3", { ...DUAL, sevenDay: { usedPct: 99, resetInMinutes: DAYS_3 } });
    await locateConversations(c, ["b2", "b3"]);
  });
  afterAll(cleanupAll);

  it.each(["b1", "b2"])("#979 第 1 条 未打 orca.account 的手工对话 m1:%s（b1 by-pid、b2 回落当前对话）照样读到对话自报", async (address) => {
    const body = await quotaOf(ready(), address);
    expectSelfReported(ready(), address, body);
    expect(body).toMatchObject({ fiveHour: measured(23.5), sevenDay: measured(41.2), stale: false });
  });

  it(`#979 第 1 条 带 orca.account 的编排角色照旧只走账号池（这里是 ${accountPool}），不退回对话自报`, async () => {
    const body = await quotaOf(ready(), "b3");
    expect(body.source ?? "account_pool", "来源不是对话自报").toBe("account_pool");
    expect(body.staleAt ?? null).toBeNull();
    expect(body.status).toBe(accountPool);
    expect(JSON.stringify(body.sevenDay), "没有拿转存里的 7 天 99%").not.toContain("99");
  });
});
