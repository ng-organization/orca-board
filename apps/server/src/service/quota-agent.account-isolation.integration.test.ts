// 对话用的是甲号，额度工具里 active 的是乙号，两个号的百分比和重置时刻都不一样：
// 从额度工具的输出开始，走真的命令执行、解析、缓存和 resolveAgentQuota，回包里只许有甲的，乙的时刻哪里都不许出现。
// 刷新失败、留着旧数据时也一样。
import { AgentIdSchema, LOCAL_MACHINE_CODE, type GetAgentQuotaOutput } from "@orca-board/contract";
import { afterEach, expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { cleanupQuotaApi, writeFakeQuotaCommand } from "../quota-api-test-fixture.ts";
import { resolveAgentQuota } from "./quota-agent.ts";
import { createQuotaService } from "./quota-service.ts";

const START_MS = Date.parse("2026-12-23T10:12:00.000Z");
const AGENT_ID = AgentIdSchema.parse(`${LOCAL_MACHINE_CODE}:t-account-a`);
const TERMINAL_PID = 4_100;
const CLAUDE_PID = 4_101;

/** 七天的重置时刻正好差 12 小时，跟出事那次一样。 */
const ACCOUNT_A = { number: 2, fiveHour: { pct: 34, resetsAt: "2026-12-23T16:00:00.000Z" }, sevenDay: { pct: 58, resetsAt: "2026-12-26T20:00:00.000Z" } };
const ACCOUNT_B = { number: 1, fiveHour: { pct: 71, resetsAt: "2026-12-23T13:30:00.000Z" }, sevenDay: { pct: 12, resetsAt: "2026-12-26T08:00:00.000Z" } };

/** cswap list --json 的样子：乙排在前面，又是 active。 */
function cswapStdout(): string {
  const accounts = [ACCOUNT_B, ACCOUNT_A].map(({ number, fiveHour, sevenDay }) => ({
    number, active: number === ACCOUNT_B.number, usageStatus: "ok", usage: { fiveHour, sevenDay },
  }));
  return JSON.stringify({
    schemaVersion: 1, activeAccountNumber: ACCOUNT_B.number, accounts,
    runningInstances: [{ pid: CLAUDE_PID, accountNumber: ACCOUNT_A.number }],
  });
}

afterEach(cleanupQuotaApi);

function expectOnlyAccountA(output: GetAgentQuotaOutput): void {
  expect(output).toMatchObject({ status: "matched", source: "account_pool", accountId: String(ACCOUNT_A.number), slotNumber: ACCOUNT_A.number });
  expect(output.fiveHour).toEqual({ status: "measured", usedPct: ACCOUNT_A.fiveHour.pct, resetsAt: ACCOUNT_A.fiveHour.resetsAt });
  expect(output.sevenDay).toEqual({ status: "measured", usedPct: ACCOUNT_A.sevenDay.pct, resetsAt: ACCOUNT_A.sevenDay.resetsAt });
  const text = JSON.stringify(output);
  expect(text).not.toContain(ACCOUNT_B.fiveHour.resetsAt);
  expect(text).not.toContain(ACCOUNT_B.sevenDay.resetsAt);
}

it.each([
  { by: "账号标签", labels: { "orca.account": "account-a" } },
  { by: "正在跑的进程", labels: {} },
])("靠 $by 认出甲号：百分比和重置时刻都是甲的，刷新失败留旧数据时也是", async ({ labels }) => {
  const command = writeFakeQuotaCommand("two-accounts", { stdout: cswapStdout() });
  let nowMs = START_MS;
  const now = (): Date => new Date(nowMs);
  const quotaService = createQuotaService({
    commands: { claude_code: command.argv },
    quotaConfig: { cache_ttl_seconds: 180, min_refresh_interval_seconds: 30, timeout_seconds: 5, session_self_reported_stale_seconds: 900 },
    accountsConfig: { [LOCAL_MACHINE_CODE]: { claude_code: { "account-a": String(ACCOUNT_A.number), "account-b": String(ACCOUNT_B.number) } } },
    logger: createNoopLogger(),
    now,
    listLocalProcesses: () => Promise.resolve([
      { pid: TERMINAL_PID, ppid: 1, startTimeTicks: null, comm: "zsh" },
      { pid: CLAUDE_PID, ppid: TERMINAL_PID, startTimeTicks: null, comm: "claude" },
    ]),
  });
  const read = async (refresh: boolean): Promise<GetAgentQuotaOutput> => {
    const result = await resolveAgentQuota({
      quotaService,
      boardService: {
        getAgentRuntime: () => ({
          summary: { provider: "claude_code", machineCode: LOCAL_MACHINE_CODE },
          terminal: { labels, argv: ["claude"], pid: TERMINAL_PID, foreground: null, created_ms: 0 },
        }),
      },
      logger: createNoopLogger(),
      input: { agentId: AGENT_ID, refresh },
      now,
    });
    if (!result.ok) throw new Error(`resolveAgentQuota failed: ${result.code}`);
    return result.output;
  };

  try {
    const fresh = await read(false);
    expect(fresh.stale).toBe(false);
    expectOnlyAccountA(fresh);

    command.setPlan({ stdout: "", exitCode: 1 });
    nowMs += 60_000;
    const kept = await read(true);
    expect(command.calls(), "前提：真的又跑了一次命令").toBe(2);
    expect(kept.stale, "前提：刷新失败，留着旧数据").toBe(true);
    expectOnlyAccountA(kept);
  } finally {
    quotaService.dispose();
  }
});
