// 本机 Claude 的额度命令失败时，quota.forAgent（resolveAgentQuota）要不要带上失败原因。
// 必红：没带 orca.account 标签、又没有对话自报的，回 unavailable 加那个原因，source 照旧是 null
//（页面靠 source 决定打开详情时要不要重新取，改成 account_pool 以后报上来的用量就不会自己出现）。
// 照旧：有自报的用自报；没配额度命令的回 unavailable 加 not_configured；命令正常只是认不出账号的，回 unavailable 加 session_quota_missing；带标签的回 unavailable 加 account_pool。
import {
  AgentIdSchema, GetAgentQuotaOutputSchema, LOCAL_MACHINE_CODE, QUOTA_UNAVAILABLE_REASONS, findQuotaLeakViolations,
  type GetAgentQuotaOutput, type ListQuotaOutput, type QuotaProviderGroup, type QuotaUnavailableReason,
} from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { buildReport } from "../session-self-reported-quota-test-fixture.ts";
import { resolveAgentQuota } from "./quota-agent.ts";

const NOW = "2026-12-22T12:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const AGENT_ID = AgentIdSchema.parse(`${LOCAL_MACHINE_CODE}:t-pool-failure`);
const SESSION_ID = "sess-pool-failure";
const TERMINAL_PID = 4_100;

const SECRET_LABEL = "secret-account";
const SECRET_PATH = "/Users/secret-owner/secret-repo";
const SECRET_COMMAND = "secret-quota-tool";

/** 命令真的跑了却失败的那些原因；not_configured 是没配命令，不算。 */
const FAILURE_REASONS = QUOTA_UNAVAILABLE_REASONS.filter((reason) => reason !== "not_configured");

function failedGroup(reason: QuotaUnavailableReason): QuotaProviderGroup {
  return {
    provider: "claude_code", status: "unavailable", unavailableReason: reason, dataUpdatedAt: null, accounts: [],
    recommendedTool: { toolName: SECRET_COMMAND, installCommand: `${SECRET_COMMAND} install ${SECRET_PATH}` },
  };
}

/** 额度命令正常，但唯一的账号跟这个终端对不上；它是全局 active 且用得很满，绝不能拿来猜。 */
const healthyGroup: QuotaProviderGroup = {
  provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: NOW,
  accounts: [{
    accountId: "1", slotNumber: 1, shortName: SECRET_LABEL, active: true, disabled: false, planLabel: "Max",
    fiveHour: { status: "measured", usedPct: 96, resetsAt: null }, sevenDay: { status: "measured", usedPct: 97, resetsAt: null },
    extraPools: [], status: "ok", unavailableReason: null, dataUpdatedAt: NOW, lastKnownAt: null, retryAt: null,
  }],
};

interface Scenario {
  readonly claude: QuotaProviderGroup;
  readonly selfReported?: boolean;
  readonly labels?: Readonly<Record<string, string>>;
}

async function quotaFor({ claude, selfReported = false, labels = {} }: Scenario): Promise<GetAgentQuotaOutput> {
  // agy 排在前面且没配命令：拿错了别家的原因也会被看出来。
  const pool: ListQuotaOutput = {
    fetchedAt: NOW, cacheTtlSeconds: 180, nextManualRefreshAt: null,
    providers: [{ provider: "agy", status: "unavailable", unavailableReason: "not_configured", dataUpdatedAt: null, accounts: [] }, claude],
  };
  const report = buildReport(SESSION_ID, {
    ageMinutes: 1, fiveHour: { usedPct: 42, resetInMinutes: 60 }, sevenDay: { usedPct: 17, resetInMinutes: 600 },
  }, NOW_MS);
  const res = await resolveAgentQuota({
    quotaService: {
      listQuota: () => Promise.resolve(pool),
      resolveAgentQuotaAccount: () => null,
      listLocalProcesses: () => Promise.resolve([{ pid: TERMINAL_PID, ppid: 1, startTimeTicks: null, comm: "claude" }]),
      dispose: () => undefined,
    },
    boardService: {
      getAgentRuntime: () => ({
        summary: { provider: "claude_code", machineCode: LOCAL_MACHINE_CODE },
        terminal: { labels: { ...labels }, argv: ["claude", "--add-dir", SECRET_PATH], pid: TERMINAL_PID, foreground: null, created_ms: 0 },
      }),
    },
    sessionQuotaStore: {
      findSessionIdByProcessNodes: () => Promise.resolve(selfReported ? SESSION_ID : null),
      readBySessionId: (sessionId) => Promise.resolve(selfReported && sessionId === SESSION_ID ? report : null),
    },
    logger: createNoopLogger(),
    input: { agentId: AGENT_ID },
    now: () => new Date(NOW_MS),
  });
  if (!res.ok) throw new Error(`resolveAgentQuota failed: ${res.code}`);
  expect(GetAgentQuotaOutputSchema.safeParse(res.output).error?.issues ?? [], "回包须过契约").toEqual([]);
  return res.output;
}

const NO_ACCOUNT = { accountId: null, slotNumber: null, shortName: null, poolKey: null, fiveHour: null, sevenDay: null, hasHighUsage: false };

describe("没带标签的本机 Claude，额度命令失败、又没有自报", () => {
  it.each(FAILURE_REASONS)("必红：%s → unavailable 带这个原因", async (reason) => {
    const output = await quotaFor({ claude: failedGroup(reason) });
    expect(output, "失败原因不能丢").toMatchObject({ ...NO_ACCOUNT, status: "unavailable", unavailableReason: reason });
  });

  it.each(FAILURE_REASONS)("必红：%s → 带了原因，source 仍是 null", async (reason) => {
    const { status, source, staleAt } = await quotaFor({ claude: failedGroup(reason) });
    expect({ status, source, staleAt }, "source 不能改成 account_pool").toEqual({ status: "unavailable", source: null, staleAt: null });
  });

  it("必红：回包只带原因，不出现路径、账号名、命令原文", async () => {
    const output = await quotaFor({ claude: failedGroup("command_failed") });
    expect(output.unavailableReason).toBe("command_failed");
    const text = JSON.stringify(output);
    expect(findQuotaLeakViolations(text)).toEqual([]);
    expect(text).not.toContain("secret-");
  });
});

describe("照旧不变的几条路", () => {
  it.each(QUOTA_UNAVAILABLE_REASONS)("照旧：%s 但有自报 → 用自报", async (reason) => {
    expect(await quotaFor({ claude: failedGroup(reason), selfReported: true })).toMatchObject({
      status: "matched", unavailableReason: null, source: "session_self_reported", accountId: null,
      fiveHour: { status: "measured", usedPct: 42 }, sevenDay: { status: "measured", usedPct: 17 },
    });
  });

  it("照旧：没配额度命令（not_configured）、没有自报 → unavailable 加 not_configured", async () => {
    expect(await quotaFor({ claude: failedGroup("not_configured") })).toMatchObject({
      ...NO_ACCOUNT, status: "unavailable", unavailableReason: "not_configured", source: null,
    });
  });

  it("照旧：额度命令正常、只是认不出账号 → unavailable 加 session_quota_missing，不拿 active 账号猜", async () => {
    expect(await quotaFor({ claude: healthyGroup })).toMatchObject({
      ...NO_ACCOUNT, status: "unavailable", unavailableReason: "session_quota_missing", source: null,
    });
  });

  it.each(QUOTA_UNAVAILABLE_REASONS)("照旧：带账号标签、%s → unavailable 带原因、source 是 account_pool，有自报也不用", async (reason) => {
    const output = await quotaFor({ claude: failedGroup(reason), selfReported: true, labels: { "orca.account": SECRET_LABEL } });
    expect(output).toMatchObject({ ...NO_ACCOUNT, status: "unavailable", unavailableReason: reason, source: "account_pool" });
    expect(JSON.stringify(output)).not.toContain("secret-");
  });
});
