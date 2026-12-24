import { AgentIdSchema, MachineCodeSchema, type GetAgentQuotaOutput, type ListQuotaOutput } from "@orca-board/contract";
import { expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { FETCHED_AT, stubBoard, stubQuotaService } from "./quota-agent-test-fixture.ts";
import { resolveAgentQuota } from "./quota-agent.ts";
import type { QuotaService } from "./quota-service.ts";

it("says why remote agents have no quota and that unsupported providers report none, without calling listQuota", async () => {
  let called = 0;
  const quotaService: QuotaService = {
    listQuota: () => { called += 1; throw new Error("should not call listQuota"); },
    resolveAgentQuotaAccount: () => "1",
    dispose: () => undefined,
  };
  const remoteRes = await resolveAgentQuota({
    quotaService,
    boardService: stubBoard({ agentId: "m2:t1", provider: "claude_code", machineCode: MachineCodeSchema.parse("m2") }),
    logger: createNoopLogger(),
    input: { agentId: AgentIdSchema.parse("m2:t1") },
  });
  expect(remoteRes.ok && remoteRes.output).toMatchObject({
    status: "unavailable",
    unavailableReason: "remote_quota_not_queried",
    accountId: null,
    hasHighUsage: false,
    source: null,
    staleAt: null,
  });

  const otherRes = await resolveAgentQuota({
    quotaService,
    boardService: stubBoard({ agentId: "m1:t2", provider: "other" }),
    logger: createNoopLogger(),
    input: { agentId: AgentIdSchema.parse("m1:t2") },
  });
  expect(otherRes.ok && otherRes.output).toMatchObject({
    status: "not_reported",
    unavailableReason: null,
    provider: "other",
    hasHighUsage: false,
    source: null,
    staleAt: null,
  });
  expect(called).toBe(0);
});

it("returns unavailable preserving account identity when the matched account itself is unavailable", async () => {
  const quotaOutput: ListQuotaOutput = {
    fetchedAt: FETCHED_AT, cacheTtlSeconds: 180, nextManualRefreshAt: null,
    providers: [{
      provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: FETCHED_AT,
      accounts: [{
        accountId: "3", slotNumber: 3, shortName: "claude-ltd", active: false, disabled: false, planLabel: "Max",
        fiveHour: { status: "unavailable", reason: "rate_limited" }, sevenDay: { status: "unavailable", reason: "rate_limited" },
        extraPools: [], status: "unavailable", unavailableReason: "rate_limited", dataUpdatedAt: null, lastKnownAt: null, retryAt: null,
      }],
    }],
  };
  const res = await resolveAgentQuota({
    quotaService: stubQuotaService(quotaOutput, "3"),
    boardService: stubBoard({ agentId: "m1:t3", provider: "claude_code" }),
    logger: createNoopLogger(),
    input: { agentId: AgentIdSchema.parse("m1:t3") },
  });
  expect(res.ok && res.output).toMatchObject({
    status: "unavailable", unavailableReason: "rate_limited", accountId: "3", slotNumber: 3, shortName: "claude-ltd",
    fiveHour: null, sevenDay: null, hasHighUsage: false, source: "account_pool", staleAt: null,
  });
});

it("honors explicit input.modelId override over terminal model when selecting third_party pool", async () => {
  const quotaOutput: ListQuotaOutput = {
    fetchedAt: FETCHED_AT, cacheTtlSeconds: 180, nextManualRefreshAt: null,
    providers: [{
      provider: "agy", status: "ok", unavailableReason: null, dataUpdatedAt: FETCHED_AT,
      accounts: [{
        accountId: "7", slotNumber: 7, shortName: "agy-w", active: false, disabled: false, planLabel: "Pro",
        fiveHour: { status: "measured", usedPct: 5, resetsAt: FETCHED_AT },
        sevenDay: { status: "measured", usedPct: 10, resetsAt: FETCHED_AT },
        extraPools: [{
          poolKey: "third_party", label: "Third-Party",
          fiveHour: { status: "measured", usedPct: 88, resetsAt: FETCHED_AT },
          sevenDay: { status: "measured", usedPct: 40, resetsAt: FETCHED_AT },
        }],
        status: "ok", unavailableReason: null, dataUpdatedAt: FETCHED_AT, lastKnownAt: null, retryAt: null,
      }],
    }],
  };
  const res = await resolveAgentQuota({
    quotaService: stubQuotaService(quotaOutput, "7"),
    boardService: stubBoard({ agentId: "m1:t7", provider: "agy", argv: ["agy", "--model", "gemini-4-neon-high"] }),
    logger: createNoopLogger(),
    input: { agentId: AgentIdSchema.parse("m1:t7"), modelId: "claude-opus-5-5-high" },
  });
  expect(res.ok && res.output).toMatchObject({
    status: "matched", poolKey: "third_party",
    fiveHour: { status: "measured", usedPct: 88, resetsAt: FETCHED_AT }, hasHighUsage: true,
    source: "account_pool", staleAt: null,
  });
});

it("shares one process tree scan across tier-2 and tier-3 lookups and never falls back for labeled orca.account", async () => {
  const unavailableOutput: ListQuotaOutput = {
    fetchedAt: FETCHED_AT, cacheTtlSeconds: 180, nextManualRefreshAt: null,
    providers: [{
      provider: "claude_code", status: "unavailable", unavailableReason: "not_configured", dataUpdatedAt: null, accounts: [],
    }],
  };
  let listProcessesCalls = 0;
  let storeReadCalls = 0;
  const sessionQuotaStore = {
    readBySessionId: (sessionId: string) => {
      storeReadCalls += 1;
      if (sessionId !== "sess-1") return Promise.resolve(null);
      return Promise.resolve({
        schemaVersion: 1 as const,
        sessionId: "sess-1",
        receivedAt: FETCHED_AT,
        fiveHour: { status: "measured" as const, usedPct: 95, resetsAt: "2026-12-19T11:59:00Z" },
        sevenDay: { status: "measured" as const, usedPct: 82, resetsAt: "2026-12-25T12:00:00Z" },
      });
    },
    findSessionIdByProcessNodes: () => Promise.resolve("sess-1"),
  };
  const quotaService: QuotaService = {
    listQuota: () => Promise.resolve(unavailableOutput),
    resolveAgentQuotaAccount: () => null,
    listLocalProcesses: () => {
      listProcessesCalls += 1;
      return Promise.resolve([{ pid: 100, ppid: 1, startTimeTicks: null, comm: "claude" }]);
    },
    dispose: () => undefined,
  };

  // Labeled agent must never fall back to self-reported store.
  const labeledRes = await resolveAgentQuota({
    quotaService,
    boardService: stubBoard({ agentId: "m1:labeled", provider: "claude_code", labels: { "orca.account": "claude-main" } }),
    logger: createNoopLogger(),
    input: { agentId: AgentIdSchema.parse("m1:labeled") },
    sessionQuotaStore,
    now: () => new Date(FETCHED_AT),
  });
  expect(labeledRes.ok && labeledRes.output).toMatchObject({ status: "unavailable", source: "account_pool", staleAt: null });
  expect(storeReadCalls).toBe(0);

  // Unlabeled agent falls back to tier-3 and scans processes only once.
  const unlabeledRes = await resolveAgentQuota({
    quotaService,
    boardService: stubBoard({ agentId: "m1:manual", provider: "claude_code" }),
    logger: createNoopLogger(),
    input: { agentId: AgentIdSchema.parse("m1:manual") },
    sessionQuotaStore,
    now: () => new Date(FETCHED_AT),
  });
  expect(unlabeledRes.ok && unlabeledRes.output).toMatchObject({
    status: "matched", source: "session_self_reported", stale: false, hasHighUsage: true,
    staleAt: "2026-12-19T12:15:00.000Z",
  });
  expect(listProcessesCalls).toBe(1);
});

const SELF_REPORTED_AT_MS = Date.parse(FETCHED_AT);

/** Unlabelled Claude terminal without a pool account: 5h window 95% (resets after 10 minutes), 7d window at `sevenDayPct`. */
async function selfReportedQuota(ageMs: number, sevenDayPct: number): Promise<GetAgentQuotaOutput> {
  const res = await resolveAgentQuota({
    quotaService: stubQuotaService({ fetchedAt: FETCHED_AT, cacheTtlSeconds: 180, nextManualRefreshAt: null, providers: [] }, null),
    boardService: stubBoard({ agentId: "m1:self", provider: "claude_code" }),
    logger: createNoopLogger(),
    input: { agentId: AgentIdSchema.parse("m1:self") },
    staleAfterSeconds: 900,
    getCurrentSessionId: () => "sess-self",
    sessionQuotaStore: {
      findSessionIdByProcessNodes: () => Promise.resolve(null),
      readBySessionId: (sessionId) => Promise.resolve({
        schemaVersion: 1, sessionId, receivedAt: FETCHED_AT,
        fiveHour: { status: "measured", usedPct: 95, resetsAt: "2026-12-19T12:10:00Z" },
        sevenDay: { status: "measured", usedPct: sevenDayPct, resetsAt: "2026-12-25T12:00:00Z" },
      }),
    },
    now: () => new Date(SELF_REPORTED_AT_MS + ageMs),
  });
  if (!res.ok) throw new Error(`resolveAgentQuota failed: ${res.code}`);
  return res.output;
}

it.each([
  { when: "before the 5h window resets", ageMs: 599_999, sevenDayPct: 10, stale: false, hasHighUsage: true },
  { when: "once the 5h window reset and 7d is below 80%", ageMs: 600_000, sevenDayPct: 79.9, stale: false, hasHighUsage: false },
  { when: "once the 5h window reset and 7d reached 80%", ageMs: 600_000, sevenDayPct: 80, stale: false, hasHighUsage: true },
  { when: "exactly at staleAt", ageMs: 900_000, sevenDayPct: 85, stale: false, hasHighUsage: true },
  { when: "one millisecond past staleAt", ageMs: 900_001, sevenDayPct: 85, stale: true, hasHighUsage: false },
])("judges self-reported quota $when: stale=$stale, high usage=$hasHighUsage", async ({ ageMs, sevenDayPct, stale, hasHighUsage }) => {
  expect(await selfReportedQuota(ageMs, sevenDayPct)).toMatchObject({
    status: "matched", source: "session_self_reported", staleAt: "2026-12-19T12:15:00.000Z",
    stale, hasHighUsage, sevenDay: { status: "measured", usedPct: sevenDayPct },
  });
});
