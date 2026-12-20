import {
  AgentIdSchema,
  LOCAL_MACHINE_CODE,
  MachineCodeSchema,
  type AgentProvider,
  type ListQuotaOutput,
  type MachineCode,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { resolveAgentQuota, type AgentQuotaRuntimeView } from "./quota-agent.ts";
import type { QuotaService } from "./quota-service.ts";

const FETCHED_AT = "2026-12-19T12:00:00Z";

function stubBoard(params: {
  readonly agentId: string;
  readonly provider: AgentProvider;
  readonly machineCode?: MachineCode;
  readonly labels?: Readonly<Record<string, string>>;
  readonly argv?: readonly string[];
}): { getAgentRuntime(agentId: string): AgentQuotaRuntimeView | null } {
  return {
    getAgentRuntime: (id) =>
      id === params.agentId
        ? {
            summary: { provider: params.provider, machineCode: params.machineCode ?? LOCAL_MACHINE_CODE },
            terminal: { labels: { ...params.labels }, argv: [...(params.argv ?? [])], pid: 100, foreground: null },
          }
        : null,
  };
}

function stubQuotaService(output: ListQuotaOutput, accountId: string | null): QuotaService {
  return {
    listQuota: () => Promise.resolve(output),
    resolveAgentQuotaAccount: () => accountId,
    dispose: () => undefined,
  };
}

it("returns unidentified for remote agents and unsupported providers without calling listQuota", async () => {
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
    status: "unidentified",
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
    status: "unidentified",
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
