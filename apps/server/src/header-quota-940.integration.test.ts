// 验收测试：#940（#737 对话页头 1/2）第 5 条——账号额度归属端点 GET /quota/agents/{agentId}。
// 只看外面看得到的：真后台 + 假 herdr-core（终端标签 / argv / pid 由测试给），config.toml 里 quota_command 指向临时目录的假命令
// （按 cswap / agy-swap 的 JSON 吐数，命令执行次数看假命令自己记的次数）；进程树归属用真起的两层进程（终端 pid → 子进程 pid 出现在
// agy-swap 的 runningInstances 里）。造数里的邮箱、别名、路径都是假隐私串，响应里一个都不能有。
// 夹具见 header-telemetry-940-test-fixture.ts、quota-api-test-fixture.ts、quota-tool-output-test-fixture.ts。
import { LOCAL_MACHINE_CODE, RemoteRepoProjectIdSchema } from "@orca-board/contract";
import * as contractNamespace from "@orca-board/contract";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  apiGet,
  cleanupTelemetry,
  spawnProcessTree,
  startTelemetryServer,
  type ApiReply,
  type FakeTerminal,
  type JsonRecord,
  type LiveProcessTree,
  type TelemetryServer,
} from "./header-telemetry-940-test-fixture.ts";
import { cleanupQuotaApi, writeFakeQuotaCommand, type FakeQuotaCommand } from "./quota-api-test-fixture.ts";
import { LEAK, PRIVATE_TOKENS, QUOTA_START_MS } from "./quota-tool-output-test-fixture.ts";

const RESETS_AT = "2026-12-19T12:00:00Z";
const FETCHED_AT = "2026-12-15T08:55:00Z";
const EMAIL_LIKE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/u;

const cswapWindow = (pct: number): JsonRecord => ({ pct, resetsAt: RESETS_AT });
const agyBucket = (usedPct: number): JsonRecord => ({ usedPct, resetsAt: RESETS_AT });

function cswapAccount(number: number, usage: JsonRecord, active = false): JsonRecord {
  return {
    number, email: LEAK.email, organizationName: LEAK.organizationName, alias: LEAK.alias, active,
    usageStatus: "ok", usage, plan: { label: "Max 5x", tier: "default_claude_max_5x", expired: false }, usageFetchedAt: FETCHED_AT,
  };
}

/** cswap：1 号 5h 79.9%；2 号 5h 80%；3 号 7d 80%；4 号没有 5h 限制；5 号是全局 active 且用得很满（认不出账号时绝不能拿它猜）。 */
function cswapStdout(): string {
  const accounts = [
    cswapAccount(1, { fiveHour: cswapWindow(79.9), sevenDay: cswapWindow(40) }),
    cswapAccount(2, { fiveHour: cswapWindow(80), sevenDay: cswapWindow(10) }),
    cswapAccount(3, { fiveHour: cswapWindow(5), sevenDay: cswapWindow(80) }),
    cswapAccount(4, { sevenDay: cswapWindow(30) }),
    cswapAccount(5, { fiveHour: cswapWindow(95), sevenDay: cswapWindow(97) }, true),
  ];
  return JSON.stringify({ schemaVersion: 1, activeAccountNumber: 5, accounts });
}

/** agy-swap：1 号是全局 active 且用得很满；7 号 gemini 池 5% / 30%、第三方池 10% / 85%；两个 runningInstances 都归 7 号。 */
function agyStdout(instancePids: readonly number[]): string {
  const account = (number: number, usage: JsonRecord): JsonRecord => ({
    number, email: LEAK.email, alias: LEAK.alias, active: number === 1, usageStatus: "ok", usage, usageAgeSeconds: 60, models: ["gemini-4-neon-high"],
  });
  const accounts = [
    account(1, { "gemini-5h": agyBucket(90), "gemini-weekly": agyBucket(95) }),
    account(7, { "gemini-5h": agyBucket(5), "gemini-weekly": agyBucket(30), "3p-5h": agyBucket(10), "3p-weekly": agyBucket(85) }),
  ];
  const runningInstances = instancePids.map((pid) => ({ pid, mode: "cli", cwd: LEAK.cwd, accountNumber: 7, account: LEAK.instanceAccount, startedAt: FETCHED_AT }));
  return JSON.stringify({ schemaVersion: 1, activeAccountNumber: 1, backend: "file", accounts, runningInstances });
}

function configToml(commands: { readonly claude: FakeQuotaCommand; readonly agy: FakeQuotaCommand }): string {
  return [
    "[providers.claude_code]", `quota_command = ${JSON.stringify(commands.claude.argv)}`,
    "[providers.agy]", `quota_command = ${JSON.stringify(commands.agy.argv)}`,
    `[accounts.${LOCAL_MACHINE_CODE}.claude_code]`, 'claude-calm = "1"', 'claude-hot = "2"', 'claude-weekly = "3"', 'claude-max = "4"',
    `[accounts.${LOCAL_MACHINE_CODE}.codex]`, 'codex-solo = "1"', "",
  ].join("\n");
}

interface Fleet {
  readonly started: TelemetryServer;
  readonly claude: FakeQuotaCommand;
  readonly agy: FakeQuotaCommand;
  readonly clock: { readonly now: () => Date; readonly advanceSeconds: (seconds: number) => void };
}

/** 起后台：claude_code 与 agy 都配了假查额度命令（codex 没配），终端见下面每个测试的说明。 */
async function startFleet(options: { readonly delayMs?: number } = {}): Promise<Fleet> {
  const claudeOnAgy: LiveProcessTree = await spawnProcessTree();
  const geminiOnAgy: LiveProcessTree = await spawnProcessTree();
  const unknownAgy: LiveProcessTree = await spawnProcessTree();
  const delay = options.delayMs ?? 0;
  const claude = writeFakeQuotaCommand("claude-quota-fake-940", { stdout: cswapStdout(), delayMs: delay });
  const agy = writeFakeQuotaCommand("agy-quota-fake-940", { stdout: agyStdout([claudeOnAgy.leafPid, geminiOnAgy.leafPid]), delayMs: delay });
  let nowMs = QUOTA_START_MS;
  const clock = { now: () => new Date(nowMs), advanceSeconds: (seconds: number) => { nowMs += seconds * 1_000; } };
  const terminals: readonly FakeTerminal[] = [
    { address: "q1", app: "claude-code", argv: ["claude"], labels: { "orca.account": "claude-calm" } },
    { address: "q2", app: "claude-code", argv: ["claude"], labels: { "orca.account": "claude-hot" } },
    { address: "q3", app: "claude-code", argv: ["claude"], labels: { "orca.account": "claude-weekly" } },
    { address: "q4", app: "claude-code", argv: ["claude"], labels: { "orca.account": "claude-max" } },
    { address: "q5", app: "claude-code", argv: ["claude"], pid: unknownAgy.leafPid },
    { address: "q6", app: "agy", argv: ["agy", "--model", "claude-opus-5-5-high"], pid: claudeOnAgy.rootPid },
    { address: "q7", app: "agy", argv: ["agy", "--model", "gemini-4-neon-high"], pid: geminiOnAgy.rootPid },
    { address: "q8", app: "agy", argv: ["agy", "--model", "gemini-4-neon-high"], pid: unknownAgy.rootPid },
    { address: "q9", app: "codex", argv: ["codex"], labels: { "orca.account": "codex-solo" } },
  ];
  const started = await startTelemetryServer({ terminals, configToml: configToml({ claude, agy }), now: clock.now });
  return { started, claude, agy, clock };
}

function agentQuota(fleet: Fleet, address: string, token?: string): Promise<ApiReply> {
  return apiGet(fleet.started.server, `/quota/agents/${encodeURIComponent(`${LOCAL_MACHINE_CODE}:${address}`)}`, token);
}

/** 交办人调：200、过契约 GetAgentQuotaOutputSchema、不含任何邮箱或隐私串；返回响应体。 */
async function ownerAgentQuota(fleet: Fleet, address: string): Promise<JsonRecord> {
  const reply = await agentQuota(fleet, address);
  expect(reply.status, reply.text.slice(0, 400)).toBe(200);
  const schema: unknown = Reflect.get(contractNamespace, "GetAgentQuotaOutputSchema");
  const issues = schema instanceof z.ZodType ? (schema.safeParse(reply.body).error?.issues ?? []) : ["@orca-board/contract 没有导出 GetAgentQuotaOutputSchema"];
  expect(issues, "响应须过契约 GetAgentQuotaOutputSchema").toEqual([]);
  expect(PRIVATE_TOKENS.filter((token) => reply.text.includes(token)), "响应里不许出现隐私串").toEqual([]);
  expect(reply.text, "响应里不许出现邮箱").not.toMatch(EMAIL_LIKE);
  const body = reply.body;
  return typeof body === "object" && body !== null && !Array.isArray(body) ? Object.fromEntries(Object.entries(body)) : {};
}

const measured = (usedPct: number): JsonRecord => ({ status: "measured", usedPct });

async function cleanupAll(): Promise<void> {
  await cleanupTelemetry();
  await cleanupQuotaApi();
}

describe("#940 第 5 条 GET /quota/agents/{agentId} 鉴权与认号", () => {
  let fleet: Fleet | null = null;
  const ready = (): Fleet => {
    if (fleet === null) throw new Error("fleet not started");
    return fleet;
  };
  beforeAll(async () => {
    fleet = await startFleet();
  });
  afterAll(cleanupAll);

  it("#940 第 5 条 role 凭证调返回 403；未知 agentId 返回 404 AGENT_NOT_FOUND", async () => {
    const f = ready();
    const roleToken = f.started.server.authService.issueCredential({
      kind: "role", role: "liaison", machineCode: LOCAL_MACHINE_CODE,
      projectId: RemoteRepoProjectIdSchema.parse("repo:0123456789abcdef01234567"), workGroupId: null, issueNumber: null,
    }).token;
    expect((await agentQuota(f, "q1", roleToken)).status).toBe(403);
    const unknown = await agentQuota(f, "no-such-ai-940");
    expect(unknown.status, unknown.text.slice(0, 300)).toBe(404);
    expect(Reflect.get(Object(unknown.body), "code")).toBe("AGENT_NOT_FOUND");
  });

  it.each([
    { address: "q1", accountId: "1", fiveHour: measured(79.9), sevenDay: measured(40), hasHighUsage: false },
    { address: "q2", accountId: "2", fiveHour: measured(80), sevenDay: measured(10), hasHighUsage: true },
    { address: "q3", accountId: "3", fiveHour: measured(5), sevenDay: measured(80), hasHighUsage: true },
    { address: "q4", accountId: "4", fiveHour: { status: "unlimited" }, sevenDay: measured(30), hasHighUsage: false },
  ])("#940 第 5 条 orca.account 映射命中（m1:$address → $accountId 号）：matched、5h / 7d 窗口，任一窗口 >= 80% 才 hasHighUsage=$hasHighUsage", async ({ address, ...expected }) => {
    const body = await ownerAgentQuota(ready(), address);
    expect(body).toMatchObject({ agentId: `m1:${address}`, provider: "claude_code", status: "matched", unavailableReason: null, ...expected });
  });

  it("#940 第 5 条 进程树 PID 归属命中：agy 跑 Claude 模型时自动选第三方池（third_party）并按该池算 hasHighUsage；跑 Gemini 时用主池", async () => {
    const f = ready();
    expect(await ownerAgentQuota(f, "q6")).toMatchObject({
      provider: "agy", status: "matched", accountId: "7", poolKey: "third_party", fiveHour: measured(10), sevenDay: measured(85), hasHighUsage: true,
    });
    const gemini = await ownerAgentQuota(f, "q7");
    expect(gemini).toMatchObject({ provider: "agy", status: "matched", accountId: "7", fiveHour: measured(5), sevenDay: measured(30), hasHighUsage: false });
    expect(gemini["poolKey"]).not.toBe("third_party");
  });

  it.each([
    { address: "q5", provider: "claude_code" },
    { address: "q8", provider: "agy" },
  ])("#940 第 5 条 认不出账号（无 orca.account、进程树无归属）不拿全局 active 猜：$provider 返回 unidentified、hasHighUsage=false", async ({ address, provider }) => {
    expect(await ownerAgentQuota(ready(), address)).toMatchObject({
      provider, status: "unidentified", accountId: null, fiveHour: null, sevenDay: null, hasHighUsage: false,
    });
  });

  it("#940 第 5 条 该程序没配额度命令（codex）：unavailable + not_configured、hasHighUsage=false", async () => {
    expect(await ownerAgentQuota(ready(), "q9")).toMatchObject({
      provider: "codex", status: "unavailable", unavailableReason: "not_configured", hasHighUsage: false,
    });
  });
});

describe("#940 第 5 条 与 GET /quota 共用缓存与单飞", () => {
  afterEach(cleanupAll);

  it("#940 第 5 条 先 GET /quota 再在 3 分钟内（拨钟到第 170 秒）多次查各 AI 的额度归属：外部命令各只执行一次", async () => {
    const f = await startFleet();
    expect((await apiGet(f.started.server, "/quota")).status).toBe(200);
    for (const address of ["q1", "q6"]) await ownerAgentQuota(f, address);
    f.clock.advanceSeconds(170);
    for (const address of ["q2", "q7"]) await ownerAgentQuota(f, address);
    expect([f.claude.calls(), f.agy.calls()]).toEqual([1, 1]);
  });

  it("#940 第 5 条 冷启动时同时来的额度归属查询与 GET /quota 共享同一次执行（命令故意慢 400 毫秒）", async () => {
    const f = await startFleet({ delayMs: 400 });
    const replies = await Promise.all([agentQuota(f, "q1"), agentQuota(f, "q6"), apiGet(f.started.server, "/quota"), agentQuota(f, "q2")]);
    expect(replies.map((reply) => reply.status)).toEqual([200, 200, 200, 200]);
    expect([f.claude.calls(), f.agy.calls()]).toEqual([1, 1]);
  });
});
