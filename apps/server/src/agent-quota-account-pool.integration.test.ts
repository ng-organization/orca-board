// GET /quota/agents/{agentId} 的账号池归属：先认 orca.account 标签，再按终端的进程树对 agy-swap 报的 runningInstances，都认不出就不猜。
// 只看外面看得到的：真后台 + 假 herdr-core（conversation-header-test-fixture.ts），只经 HTTP。整份共用一个后台与两棵真进程树：
// - inUse：最里层进程在 agy-swap 的 runningInstances 里，归 7 号；stray：不在任何账号名下。
// - agy 终端的前台进程是最里层的 agy，跟终端根进程不是同一个：收集进程树时漏传根 PID，就连不到终端、认不出账号。
// - PATH 最前面放一个什么都不吐的假 pgrep，macOS 上只能靠 ps 父子表往下认（本机 pgrep 收不到 agy-swap 下的子进程时就是这样）；
//   Linux 上后台按 /proc 收进程树、不调 pgrep。
// - 查额度命令故意慢 400 毫秒，beforeAll 里几个请求同时来，看冷启动时是不是只执行一次；之后都在 3 分钟缓存内，只有最后一条拨过缓存期再执行一次。
// 造数里的邮箱、别名、路径都是假隐私串，响应里一个都不能有。分档线两侧、选额度池、短名映射的全部分支在内存单测里。
// 对话自报归属见 agent-quota-self-reported.integration.test.ts。
import { GetAgentQuotaOutputSchema, LOCAL_MACHINE_CODE, ListQuotaOutputSchema, RemoteRepoProjectIdSchema, findQuotaLeakViolations, type GetAgentQuotaOutput } from "@orca-board/contract";
import { afterAll, beforeAll, expect, it } from "vitest";
import { apiGet, cleanupTelemetry, spawnProcessTree, startTelemetryServer, type ApiReply, type JsonRecord, type TelemetryServer } from "./conversation-header-test-fixture.ts";
import { cleanupQuotaApi, installPathTrap, writeFakeQuotaCommand, type FakeQuotaCommand } from "./quota-api-test-fixture.ts";
import { LEAK, PRIVATE_TOKENS, QUOTA_START_MS } from "./quota-tool-output-test-fixture.ts";

/** 自己写一份，不借业务代码的邮箱判定：那边判错了这里照样要抓到。 */
const EMAIL_LIKE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/u;
const RESETS_AT = "2026-12-19T12:00:00Z";
const FETCHED_AT = "2026-12-15T08:55:00Z";
const COMMAND_DELAY_MS = 400;
const AGY_USAGE_AGE_SECONDS = 60;

/** cswap：2 号 5 小时正好 80%；它的按模型周限里混进一条拿邮箱当名字的；5 号是全局 active 且用得很满（认不出账号时绝不能拿它猜）。 */
function cswapStdout(): string {
  const scoped = ["Fable", LEAK.email].map((name) => ({ name, pct: 55, resetsAt: RESETS_AT }));
  const account = (number: number, fiveHourPct: number, sevenDayPct: number): JsonRecord => ({
    number, email: LEAK.email, organizationName: LEAK.organizationName, alias: LEAK.alias, active: number === 5, usageStatus: "ok",
    usage: { fiveHour: { pct: fiveHourPct, resetsAt: RESETS_AT }, sevenDay: { pct: sevenDayPct, resetsAt: RESETS_AT }, scoped },
    plan: { label: "Max 5x", tier: "default_claude_max_5x", expired: false }, usageFetchedAt: FETCHED_AT,
  });
  return JSON.stringify({ schemaVersion: 1, activeAccountNumber: 5, accounts: [account(2, 80, 10), account(5, 95, 97)] });
}

/** cswap：唯一的 2 号被限流，没有一个账号报得出数据时间。 */
const RATE_LIMITED_CSWAP = JSON.stringify({
  schemaVersion: 1, activeAccountNumber: 2, accounts: [{ number: 2, email: LEAK.email, active: true, usageStatus: "unavailable", usage: null, usageError: "http-429" }],
});

/** agy-swap：1 号是全局 active 且用得很满；7 号主池 5% / 30%、第三方池 10% / 85%，正在跑的 agy 进程归它。 */
function agySwapStdout(agyPid: number): string {
  const bucket = (usedPct: number): JsonRecord => ({ usedPct, resetsAt: RESETS_AT });
  const account = (number: number, usage: JsonRecord): JsonRecord => ({
    number, email: LEAK.email, alias: LEAK.alias, active: number === 1, usageStatus: "ok", usage, usageAgeSeconds: AGY_USAGE_AGE_SECONDS, models: ["gemini-4-neon-high"],
  });
  return JSON.stringify({
    schemaVersion: 1, activeAccountNumber: 1, backend: "file",
    accounts: [
      account(1, { "gemini-5h": bucket(90), "gemini-weekly": bucket(95) }),
      account(7, { "gemini-5h": bucket(5), "gemini-weekly": bucket(30), "3p-5h": bucket(10), "3p-weekly": bucket(85) }),
    ],
    runningInstances: [{ pid: agyPid, mode: "cli", cwd: LEAK.cwd, accountNumber: 7, account: LEAK.instanceAccount, startedAt: FETCHED_AT }],
  });
}

interface Fleet {
  readonly started: TelemetryServer;
  readonly commands: readonly FakeQuotaCommand[];
  /** 拨后台的钟，返回拨完的时刻（毫秒）。 */
  readonly advanceSeconds: (seconds: number) => number;
}

async function startFleet(): Promise<Fleet> {
  installPathTrap(["pgrep"]);
  const [inUse, stray] = await Promise.all([spawnProcessTree(), spawnProcessTree()]);
  const claude = writeFakeQuotaCommand("claude-quota-fake", { stdout: cswapStdout(), delayMs: COMMAND_DELAY_MS });
  const agy = writeFakeQuotaCommand("agy-quota-fake", { stdout: agySwapStdout(inUse.leafPid), delayMs: COMMAND_DELAY_MS });
  let nowMs = QUOTA_START_MS;
  const started = await startTelemetryServer({
    now: () => new Date(nowMs),
    configToml: [
      "[providers.claude_code]", `quota_command = ${JSON.stringify(claude.argv)}`, "[providers.agy]", `quota_command = ${JSON.stringify(agy.argv)}`,
      `[accounts.${LOCAL_MACHINE_CODE}.claude_code]`, 'claude-hot = "2"', `[accounts.${LOCAL_MACHINE_CODE}.codex]`, 'codex-solo = "1"', "",
    ].join("\n"),
    terminals: [
      { address: "claude-labeled", app: "claude-code", argv: ["claude"], labels: { "orca.account": "claude-hot" } },
      { address: "claude-stray", app: "claude-code", argv: ["claude"], pid: stray.rootPid },
      { address: "agy-on-claude", app: "agy", argv: ["agy", "--model", "claude-opus-5-5-high"], pid: inUse.rootPid, foregroundPid: inUse.leafPid },
      { address: "agy-on-gemini", app: "agy", argv: ["agy", "--model", "gemini-4-neon-high"], pid: inUse.rootPid, foregroundPid: inUse.leafPid },
      { address: "agy-stray", app: "agy", argv: ["agy", "--model", "gemini-4-neon-high"], pid: stray.rootPid, foregroundPid: stray.leafPid },
      { address: "codex", app: "codex", argv: ["codex"], labels: { "orca.account": "codex-solo" } },
    ],
  });
  const advanceSeconds = (seconds: number): number => {
    nowMs += seconds * 1_000;
    return nowMs;
  };
  return { started, commands: [claude, agy], advanceSeconds };
}

let fleet: Fleet | null = null;
let coldReplies: readonly ApiReply[] = [];

function ready(): Fleet {
  if (fleet === null) throw new Error("quota server was not started");
  return fleet;
}

const agentQuota = (address: string, token?: string): Promise<ApiReply> =>
  apiGet(ready().started.server, `/quota/agents/${encodeURIComponent(`${LOCAL_MACHINE_CODE}:${address}`)}`, token);

beforeAll(async () => {
  fleet = await startFleet();
  coldReplies = await Promise.all([agentQuota("claude-labeled"), agentQuota("agy-on-claude"), apiGet(fleet.started.server, "/quota"), agentQuota("claude-stray")]);
});

afterAll(async () => {
  await cleanupTelemetry();
  await cleanupQuotaApi();
});

/** 交办人调：200、过契约、不含任何邮箱、家目录路径或隐私串；返回解析后的响应。 */
async function quotaOf(address: string): Promise<GetAgentQuotaOutput> {
  const reply = await agentQuota(address);
  expect(reply.status, reply.text.slice(0, 400)).toBe(200);
  expect(reply.text, "响应里不许出现邮箱").not.toMatch(EMAIL_LIKE);
  expect(findQuotaLeakViolations(reply.text).map((v) => v.kind), "响应里不许出现邮箱或家目录路径").toEqual([]);
  expect(PRIVATE_TOKENS.filter((token) => reply.text.includes(token)), "响应里不许出现隐私串").toEqual([]);
  return GetAgentQuotaOutputSchema.parse(reply.body);
}

const measured = (usedPct: number): JsonRecord => ({ status: "measured", usedPct });

it("角色凭证调返回 403；未知 agentId 返回 404 AGENT_NOT_FOUND", async () => {
  const roleToken = ready().started.server.authService.issueCredential({
    kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE,
    projectId: RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567"), workGroupId: null, issueNumber: null,
  }).token;
  expect((await agentQuota("claude-labeled", roleToken)).status).toBe(403);
  const unknown = await agentQuota("no-such-ai");
  expect(unknown.status, unknown.text.slice(0, 300)).toBe(404);
  expect(unknown.body).toMatchObject({ code: "AGENT_NOT_FOUND" });
});

it("带 orca.account 标签：按短名表认到 2 号，5 小时正好 80% 就算高用量", async () => {
  expect(await quotaOf("claude-labeled")).toMatchObject({
    agentId: "m1:claude-labeled", provider: "claude_code", status: "matched", unavailableReason: null, source: "account_pool",
    accountId: "2", shortName: "claude-hot", fiveHour: measured(80), sevenDay: measured(10), hasHighUsage: true,
  });
});

it("额度命令把邮箱当成按模型周限的名字报出来：GET /quota 不外泄，同一个号的其他周限照常返回", async () => {
  const reply = await apiGet(ready().started.server, "/quota");
  expect(reply.status, reply.text.slice(0, 400)).toBe(200);
  expect(reply.text, "响应里不许出现邮箱").not.toMatch(EMAIL_LIKE);
  expect(PRIVATE_TOKENS.filter((token) => reply.text.includes(token)), "响应里不许出现隐私串").toEqual([]);
  expect(reply.text).toContain("Fable");
});

it("没标签的 agy 按进程树（终端 → 包装 → agy）认到 7 号：跑 Claude 模型用第三方池，跑 Gemini 用主池", async () => {
  expect(await quotaOf("agy-on-claude")).toMatchObject({
    agentId: "m1:agy-on-claude", provider: "agy", status: "matched", accountId: "7", poolKey: "third_party",
    fiveHour: measured(10), sevenDay: measured(85), hasHighUsage: true,
  });
  const gemini = await quotaOf("agy-on-gemini");
  expect(gemini).toMatchObject({ provider: "agy", status: "matched", accountId: "7", fiveHour: measured(5), sevenDay: measured(30), hasHighUsage: false });
  expect(gemini.poolKey).not.toBe("third_party");
});

it.each([
  { address: "claude-stray", provider: "claude_code", reason: "session_quota_missing" },
  { address: "agy-stray", provider: "agy", reason: "account_not_identified" },
])("没标签、进程树也对不上任何账号（$provider）：返回 unavailable 加 $reason，不拿全局 active 或别的树猜", async ({ address, provider, reason }) => {
  expect(await quotaOf(address)).toMatchObject({
    provider, status: "unavailable", unavailableReason: reason, accountId: null, fiveHour: null, sevenDay: null, hasHighUsage: false,
  });
});

it("没配查额度命令的程序（codex）：unavailable + not_configured", async () => {
  expect(await quotaOf("codex")).toMatchObject({ provider: "codex", status: "unavailable", unavailableReason: "not_configured", hasHighUsage: false });
});

it("与 GET /quota 共用缓存：冷启动时同时来的请求、之后 3 分钟内（拨钟到第 170 秒）再查，外部命令各只执行一次", async () => {
  expect(coldReplies.map((reply) => reply.status)).toEqual([200, 200, 200, 200]);
  ready().advanceSeconds(170);
  for (const address of ["claude-labeled", "agy-on-gemini"]) await quotaOf(address);
  expect((await apiGet(ready().started.server, "/quota")).status).toBe(200);
  expect(ready().commands.map((command) => command.calls())).toEqual([1, 1]);
});

it("缓存过期后重查，Claude Code 的账号全被限流、报不出数据时间：这一组的 dataUpdatedAt 用命令跑完的时刻；agy 照旧用它自己报的", async () => {
  ready().commands[0]?.setPlan({ stdout: RATE_LIMITED_CSWAP });
  const ranAtMs = ready().advanceSeconds(200);
  const { providers } = ListQuotaOutputSchema.parse((await apiGet(ready().started.server, "/quota")).body);
  expect(providers.filter(({ status }) => status === "ok").map(({ provider, dataUpdatedAt }) => [provider, dataUpdatedAt])).toEqual([
    ["claude_code", new Date(ranAtMs).toISOString()],
    ["agy", new Date(ranAtMs - AGY_USAGE_AGE_SECONDS * 1_000).toISOString()],
  ]);
});
