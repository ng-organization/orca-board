// GET /quota/agents/{agentId} 的对话自报归属：没打 orca.account 标签的 Claude Code，账号池认不出时读它自己转存的额度。
// 只看外面看得到的：真后台 + 假 herdr-core（conversation-header-test-fixture.ts），只经 HTTP。
// - 转存与 by-pid 索引由 session-self-reported-quota-test-fixture.ts 按契约格式放进 <stateDir>/claude-session-quota/。
// - 两条来源：by-pid 索引（索引写在进程树最里层的 pid 上）；当前对话（先 GET 一次对话让后台定位，再查额度）。
// - 三棵真进程树整份共用、只读：indexed 有索引；tampered 的索引被塞了隐私串；bare 没有索引，回落到当前对话的终端都指着它。
// 过期时刻 = 收到时刻 + 默认 900 秒。单报哪一条窗口、高用量线两侧等纯计算分支在内存单测里，这里每类只留一条证明接到了接口上。
// 账号池归属见 agent-quota-account-pool.integration.test.ts。
import { GetAgentQuotaOutputSchema, LOCAL_MACHINE_CODE, findQuotaLeakViolations, type GetAgentQuotaOutput } from "@orca-board/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  apiGet, cleanupTelemetry, locatedSessionId, ownerLine, replyLine, spawnProcessTree, startTelemetryServer,
  type FakeTerminal, type JsonRecord, type LiveProcessTree, type TelemetryServer,
} from "./conversation-header-test-fixture.ts";
import { cleanupQuotaApi, writeFakeQuotaCommand, type FakePlan } from "./quota-api-test-fixture.ts";
import { LEAK, PRIVATE_TOKENS, cswapFleetStdout } from "./quota-tool-output-test-fixture.ts";
import { buildReport, placePidIndex, placeReport, placeTamperedReport, type ReportSpec } from "./session-self-reported-quota-test-fixture.ts";

/** 自己写一份，不借业务代码的邮箱判定：那边判错了这里照样要抓到。 */
const EMAIL_LIKE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/u;
const STALE_AFTER_MS = 900_000;
const DAYS_3 = 3 * 24 * 60;
const RECORDS = [ownerLine(1, "how much quota is left?"), replyLine(2, "claude-opus-5-5", { input: 1_000, cacheCreation: 9_000, cacheRead: 90_000 })];
const AGY_STEPS = [{ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>how much quota is left?</USER_REQUEST>" }];
const DUAL: ReportSpec = { ageMinutes: 2, fiveHour: { usedPct: 23.5, resetInMinutes: 120 }, sevenDay: { usedPct: 41.2, resetInMinutes: DAYS_3 } };

const measured = (usedPct: number): JsonRecord => ({ status: "measured", usedPct });

interface Trees { readonly indexed: LiveProcessTree; readonly tampered: LiveProcessTree; readonly bare: LiveProcessTree }

let trees: Trees | null = null;
let unconfigured: Case | null = null;

function started<T>(value: T | null): T {
  if (value === null) throw new Error("beforeAll did not finish");
  return value;
}

interface Case {
  readonly server: TelemetryServer["server"];
  /** 每个地址放进去的转存的 receivedAt。 */
  readonly receivedAt: Map<string, string>;
  /** 放一份转存；给了进程树就按 by-pid 索引认，否则按当前对话认。 */
  readonly report: (address: string, spec: ReportSpec, tree?: LiveProcessTree) => void;
}

async function startCase(terminals: readonly FakeTerminal[], configToml?: string): Promise<Case> {
  const { server } = await startTelemetryServer({ terminals, ...(configToml !== undefined ? { configToml } : {}) });
  const { stateDir } = server.config.paths;
  const receivedAt = new Map<string, string>();
  return {
    server, receivedAt,
    report: (address, spec, tree) => {
      const nowMs = Date.now();
      const sessionId = tree !== undefined ? `sess-by-pid-${address}` : locatedSessionId(address);
      const record = buildReport(sessionId, spec, nowMs);
      placeReport(stateDir, record);
      if (tree !== undefined) placePidIndex(stateDir, tree.leafPid, sessionId, nowMs);
      receivedAt.set(address, record.receivedAt);
    },
  };
}

const agentPath = (address: string): string => encodeURIComponent(`${LOCAL_MACHINE_CODE}:${address}`);

/** 让后台定位这些 AI 的当前对话（回落到当前对话用）。 */
async function locateConversations(c: Case, addresses: readonly string[]): Promise<void> {
  for (const address of addresses) {
    const reply = await apiGet(c.server, `/agents/${agentPath(address)}/conversation`);
    expect(reply.status, `GET conversation of ${address}: ${reply.text.slice(0, 200)}`).toBe(200);
  }
}

/** 交办人调：200、过契约、不含邮箱 / 家目录路径 / 隐私串；返回解析后的响应。 */
async function quotaOf(c: Case, address: string): Promise<GetAgentQuotaOutput> {
  const reply = await apiGet(c.server, `/quota/agents/${agentPath(address)}`);
  expect(reply.status, reply.text.slice(0, 400)).toBe(200);
  expect(reply.text, "响应里不许出现邮箱").not.toMatch(EMAIL_LIKE);
  expect(findQuotaLeakViolations(reply.text).map((v) => v.kind), "响应里不许出现邮箱或家目录路径").toEqual([]);
  expect(PRIVATE_TOKENS.filter((token) => reply.text.includes(token)), "响应里不许出现隐私串").toEqual([]);
  return GetAgentQuotaOutputSchema.parse(reply.body);
}

/** 命中自报记录时该有的响应：来源是对话自报、不带账号身份、dataUpdatedAt = receivedAt、staleAt = receivedAt + 900 秒，其余照 expected。 */
function selfReported(c: Case, address: string, expected: JsonRecord): JsonRecord {
  const receivedAt = c.receivedAt.get(address);
  if (receivedAt === undefined) throw new Error(`no report was placed for ${address}`);
  return {
    agentId: `${LOCAL_MACHINE_CODE}:${address}`, provider: "claude_code", status: "matched", unavailableReason: null,
    source: "session_self_reported", accountId: null, slotNumber: null, shortName: null, poolKey: null,
    dataUpdatedAt: receivedAt, staleAt: new Date(Date.parse(receivedAt) + STALE_AFTER_MS).toISOString(), ...expected,
  };
}

const claudeOn = (address: string, pid: number, extra: Partial<FakeTerminal> = {}): FakeTerminal => ({ address, app: "claude-code", argv: ["claude"], pid, ...extra });

/** 没配查额度命令的后台：两条来源、各种转存与被篡改的转存都放在这一个里。 */
async function startUnconfigured({ indexed, tampered, bare }: Trees): Promise<Case> {
  const located = ["current-chat", "no-report", "single-window", "window-reset", "expired", "email-in-report", "home-in-window"];
  const c = await startCase([
    claudeOn("by-pid", indexed.rootPid), claudeOn("no-chat", bare.rootPid), claudeOn("leaky-index", tampered.rootPid),
    ...located.map((address) => claudeOn(address, bare.rootPid, { records: RECORDS })),
    { address: "agy", app: "agy", argv: ["agy", "--model", "claude-opus-5-5-high"], pid: indexed.rootPid, records: AGY_STEPS },
  ]);
  const { stateDir } = c.server.config.paths;
  c.report("by-pid", DUAL, indexed);
  c.report("current-chat", DUAL);
  c.report("agy", DUAL);
  c.report("single-window", { ...DUAL, fiveHour: { usedPct: 80, resetInMinutes: 120 }, sevenDay: "not_reported" });
  c.report("window-reset", { ageMinutes: 5, fiveHour: { usedPct: 96, resetInMinutes: -1 }, sevenDay: { usedPct: 30, resetInMinutes: DAYS_3 } });
  c.report("expired", { ageMinutes: 20, fiveHour: { usedPct: 30, resetInMinutes: 120 }, sevenDay: { usedPct: 85, resetInMinutes: DAYS_3 } });
  const fresh = (sessionId: string): ReturnType<typeof buildReport> => buildReport(sessionId, DUAL, Date.now());
  placeTamperedReport(stateDir, fresh(locatedSessionId("email-in-report")), { top: { account: LEAK.email } });
  placeTamperedReport(stateDir, fresh(locatedSessionId("home-in-window")), { fiveHour: { cwd: LEAK.cwd } });
  placeReport(stateDir, fresh("sess-leaky-index"));
  placePidIndex(stateDir, tampered.leafPid, "sess-leaky-index", Date.now(), { account: LEAK.instanceAccount, cwd: LEAK.cwd });
  await locateConversations(c, [...located, "agy"]);
  return c;
}

/** 配了查额度命令的后台：两条来源的手工对话各一个，外加带标签的编排角色（自己也有 7 天 99% 的转存）。 */
async function startConfigured(plan: FakePlan): Promise<Case> {
  const { indexed, bare } = started(trees);
  const command = writeFakeQuotaCommand("claude-quota-fake", plan);
  const labeled = (address: string, account: string): FakeTerminal => claudeOn(address, bare.rootPid, { records: RECORDS, labels: { "orca.account": account } });
  const c = await startCase([
    claudeOn("by-pid", indexed.rootPid), claudeOn("current-chat", bare.rootPid, { records: RECORDS }),
    labeled("labeled-ok", "claude-ok"), labeled("labeled-limited", "claude-limited"),
  ], [
    "[providers.claude_code]", `quota_command = ${JSON.stringify(command.argv)}`,
    `[accounts.${LOCAL_MACHINE_CODE}.claude_code]`, 'claude-ok = "1"', 'claude-limited = "4"', "",
  ].join("\n"));
  c.report("by-pid", DUAL, indexed);
  c.report("current-chat", DUAL);
  for (const address of ["labeled-ok", "labeled-limited"]) c.report(address, { ...DUAL, sevenDay: { usedPct: 99, resetInMinutes: DAYS_3 } });
  await locateConversations(c, ["current-chat", "labeled-ok", "labeled-limited"]);
  return c;
}

beforeAll(async () => {
  const [indexed, tampered, bare] = await Promise.all([spawnProcessTree(), spawnProcessTree(), spawnProcessTree()]);
  trees = { indexed, tampered, bare };
  unconfigured = await startUnconfigured(trees);
});

afterAll(async () => {
  await cleanupTelemetry();
  await cleanupQuotaApi();
});

const DUAL_OUTPUT = { fiveHour: measured(23.5), sevenDay: measured(41.2), stale: false, hasHighUsage: false };

it.each([
  { address: "by-pid", how: "by-pid 索引" },
  { address: "current-chat", how: "当前对话的会话号" },
])("没配查额度命令时，经 $how 读到对话自报的两条窗口", async ({ address }) => {
  const c = started(unconfigured);
  expect(await quotaOf(c, address)).toMatchObject(selfReported(c, address, DUAL_OUTPUT));
});

it.each([
  { address: "no-chat", what: "没有索引也没有对话" },
  { address: "no-report", what: "有当前对话但没有转存" },
])("$what：返回 unavailable 加 not_configured，source 与 staleAt 为 null", async ({ address }) => {
  expect(await quotaOf(started(unconfigured), address)).toMatchObject({
    status: "unavailable", unavailableReason: "not_configured", source: null, staleAt: null, accountId: null, fiveHour: null, sevenDay: null, hasHighUsage: false,
  });
});

it.each([
  { address: "email-in-report", what: "额度文件顶层塞了邮箱" },
  { address: "home-in-window", what: "5 小时窗口里塞了家目录路径" },
  { address: "leaky-index", what: "by-pid 索引里塞了邮箱与家目录路径" },
])("转存被篡改（$what）：整份不采用，接口不外泄", async ({ address }) => {
  expect(await quotaOf(started(unconfigured), address)).toMatchObject({ status: "unavailable", unavailableReason: "session_quota_blocked", source: null, fiveHour: null, sevenDay: null });
});

it("agy 终端即使进程树上有 by-pid 索引、当前对话也有转存，也不读对话自报", async () => {
  expect(await quotaOf(started(unconfigured), "agy")).toMatchObject({ provider: "agy", status: "unavailable", source: null, fiveHour: null, sevenDay: null });
});

it("只报了 5 小时（正好 80%）：7 天是 not_reported，算高用量", async () => {
  const c = started(unconfigured);
  expect(await quotaOf(c, "single-window")).toMatchObject(selfReported(c, "single-window", { fiveHour: measured(80), sevenDay: { status: "not_reported" }, stale: false, hasHighUsage: true }));
});

it("5 小时 96% 但已过重置时间：记录没过期，也不算高用量", async () => {
  const c = started(unconfigured);
  expect(await quotaOf(c, "window-reset")).toMatchObject(selfReported(c, "window-reset", { fiveHour: measured(96), sevenDay: measured(30), stale: false, hasHighUsage: false }));
});

it("记录 20 分钟前收到（超过 staleAt）：stale=true、7 天 85% 也不算高用量，旧百分比与重置时间照样返回", async () => {
  const withReset = (usedPct: number): JsonRecord => ({ ...measured(usedPct), resetsAt: expect.any(String) });
  const c = started(unconfigured);
  expect(await quotaOf(c, "expired")).toMatchObject(selfReported(c, "expired", { stale: true, hasHighUsage: false, fiveHour: withReset(30), sevenDay: withReset(85) }));
});

it("查额度命令失败（退出码 1）：手工对话照样读到自报；带标签的只走账号池，返回 unavailable", async () => {
  const c = await startConfigured({ stdout: "", exitCode: 1 });
  for (const address of ["by-pid", "current-chat"]) expect(await quotaOf(c, address)).toMatchObject(selfReported(c, address, DUAL_OUTPUT));
  expect(await quotaOf(c, "labeled-ok")).toMatchObject({ status: "unavailable", source: "account_pool", staleAt: null, sevenDay: null });
});

it("查额度命令正常但认不出手工对话的账号：照样读自报；带标签的只走账号池，账号被限流也不退回自报", async () => {
  const c = await startConfigured({ stdout: cswapFleetStdout() });
  for (const address of ["by-pid", "current-chat"]) expect(await quotaOf(c, address)).toMatchObject(selfReported(c, address, DUAL_OUTPUT));
  expect(await quotaOf(c, "labeled-ok")).toMatchObject({ status: "matched", source: "account_pool", accountId: "1", staleAt: null, sevenDay: measured(60) });
  expect(await quotaOf(c, "labeled-limited")).toMatchObject({
    status: "unavailable", unavailableReason: "rate_limited", source: "account_pool", accountId: "4", staleAt: null, sevenDay: null,
  });
});
