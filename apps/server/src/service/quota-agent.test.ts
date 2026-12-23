import {
  AgentIdSchema,
  GetAgentQuotaOutputSchema,
  LOCAL_MACHINE_CODE,
  MachineCodeSchema,
  findQuotaLeakViolations,
  type AgentProvider,
  type GetAgentQuotaOutput,
  type ListQuotaOutput,
  type MachineCode,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { listPosixSubtreeProcesses } from "../adapters/process-subtree.ts";
import { TREE, fakeRunner, type PgrepMode } from "../adapters/ps-table-1171-test-fixture.ts";
import { parseQuotaCommandOutput } from "../adapters/quota-parsers.ts";
import { resolveAgentQuota, type AgentQuotaRuntimeView } from "./quota-agent.ts";
import { resolveAgentQuotaAccount } from "./quota-resolve-account.ts";
import type { QuotaService } from "./quota-service.ts";

const FETCHED_AT = "2026-12-19T12:00:00Z";

function stubBoard(params: {
  readonly agentId: string;
  readonly provider: AgentProvider;
  readonly machineCode?: MachineCode;
  readonly labels?: Readonly<Record<string, string>>;
  readonly argv?: readonly string[];
  readonly pid?: number;
}): { getAgentRuntime(agentId: string): AgentQuotaRuntimeView | null } {
  return {
    getAgentRuntime: (id) =>
      id === params.agentId
        ? {
            summary: { provider: params.provider, machineCode: params.machineCode ?? LOCAL_MACHINE_CODE },
            terminal: { labels: { ...params.labels }, argv: [...(params.argv ?? [])], pid: params.pid ?? 100, foreground: null, created_ms: 0 },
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

it("scrubs an email-shaped account name from the resolved quota and logs the hit without the address", async () => {
  const quotaOutput: ListQuotaOutput = {
    fetchedAt: FETCHED_AT, cacheTtlSeconds: 180, nextManualRefreshAt: null,
    providers: [{
      provider: "claude_code", status: "ok", unavailableReason: null, dataUpdatedAt: FETCHED_AT,
      accounts: [{
        accountId: "4", slotNumber: 4, shortName: "pool-owner@example.test", active: false, disabled: false, planLabel: "Max",
        fiveHour: { status: "measured", usedPct: 12, resetsAt: FETCHED_AT }, sevenDay: { status: "not_reported" },
        extraPools: [], status: "ok", unavailableReason: null, dataUpdatedAt: FETCHED_AT, lastKnownAt: null, retryAt: null,
      }],
    }],
  };
  const warnings: unknown[] = [];
  const res = await resolveAgentQuota({
    quotaService: stubQuotaService(quotaOutput, "4"),
    boardService: stubBoard({ agentId: "m1:t4", provider: "claude_code" }),
    logger: { warn: (...args: readonly unknown[]) => { warnings.push(args); } },
    input: { agentId: AgentIdSchema.parse("m1:t4") },
  });
  expect(res.ok && res.output).toMatchObject({ status: "matched", accountId: "4", shortName: null, fiveHour: { usedPct: 12 } });
  expect(JSON.stringify(res)).not.toContain("example.test");
  expect(warnings).toEqual([["agent_quota_output_email_scrubbed", { hitCount: 1, paths: ["shortName"] }]]);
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

const LEAK_EMAIL = "agy-owner@example.test";

/** `agy-swap list --json`: account 1 is globally active and nearly full (must never be guessed); the agy process belongs to account 7. */
function agySwapStdout(): string {
  const bucket = (usedPct: number) => ({ usedPct, resetsAt: "2026-12-22T18:00:00Z" });
  const account = (number: number, usage: Readonly<Record<string, unknown>>) => ({
    number, email: LEAK_EMAIL, alias: "Leak Person", active: number === 1, usageStatus: "ok", usage, usageAgeSeconds: 60, models: ["gemini-4-neon-high"],
  });
  return JSON.stringify({
    schemaVersion: 1, activeAccountNumber: 1, backend: "file",
    accounts: [
      account(1, { "gemini-5h": bucket(90), "gemini-weekly": bucket(95) }),
      account(7, { "gemini-5h": bucket(5), "gemini-weekly": bucket(30), "3p-5h": bucket(10), "3p-weekly": bucket(85) }),
    ],
    runningInstances: [{ pid: TREE.agy, mode: "cli", cwd: "/Users/leak-owner/secret-repo", accountNumber: 7, account: `${LEAK_EMAIL} (Leak Person)`, startedAt: "2026-12-22T11:00:00Z" }],
  });
}

/** In-memory quota service: real output parsing, real process tree collection (fake ps / pgrep) and real account attribution. */
function agyPoolService(mode: PgrepMode): QuotaService {
  const parsed = parseQuotaCommandOutput({
    stdout: agySwapStdout(), provider: "agy", machineId: LOCAL_MACHINE_CODE, accountsConfig: {}, completedAtMs: Date.parse(FETCHED_AT),
  });
  if (!parsed.ok) throw new Error(`quota output was not parsed: ${parsed.reason}`);
  return {
    listQuota: () => Promise.resolve({
      fetchedAt: FETCHED_AT, cacheTtlSeconds: 180, nextManualRefreshAt: null,
      providers: [{ provider: "agy", status: "ok", unavailableReason: null, dataUpdatedAt: FETCHED_AT, accounts: [...parsed.accounts] }],
    }),
    resolveAgentQuotaAccount: (input) => resolveAgentQuotaAccount(input, { accounts: {}, machineId: LOCAL_MACHINE_CODE, runningInstances: parsed.runningInstances }),
    listLocalProcesses: (options) => listPosixSubtreeProcesses([options?.rootPid ?? 0], { runCommand: fakeRunner(mode).runCommand, nowMs: () => 0 }),
    dispose: () => undefined,
  };
}

async function unlabelledAgyQuota(model: string, mode: PgrepMode, pid: number): Promise<GetAgentQuotaOutput> {
  const res = await resolveAgentQuota({
    quotaService: agyPoolService(mode),
    boardService: stubBoard({ agentId: "m1:agy", provider: "agy", argv: ["agy", "--model", model, "--mode", "auto"], pid }),
    logger: createNoopLogger(),
    input: { agentId: AgentIdSchema.parse("m1:agy") },
  });
  if (!res.ok) throw new Error(`resolveAgentQuota failed: ${res.code}`);
  const text = JSON.stringify(res.output);
  expect(findQuotaLeakViolations(text)).toEqual([]);
  expect(text).not.toMatch(/agy-owner|leak-owner|secret-repo|Leak Person/u);
  expect(GetAgentQuotaOutputSchema.safeParse(res.output).error?.issues ?? []).toEqual([]);
  return res.output;
}

const measured = (usedPct: number) => ({ status: "measured", usedPct });

it.each<{ model: string; mode: PgrepMode; expected: Readonly<Record<string, unknown>> }>([
  { model: "claude-opus-5-5-high", mode: "exit1", expected: { poolKey: "third_party", fiveHour: measured(10), sevenDay: measured(85), hasHighUsage: true } },
  { model: "claude-opus-5-5-high", mode: "exit3", expected: { poolKey: "third_party", fiveHour: measured(10), sevenDay: measured(85), hasHighUsage: true } },
  { model: "gemini-4-neon-high", mode: "exit1", expected: { poolKey: null, fiveHour: measured(5), sevenDay: measured(30), hasHighUsage: false } },
  { model: "gemini-4-neon-high", mode: "spawn_error", expected: { poolKey: null, fiveHour: measured(5), sevenDay: measured(30), hasHighUsage: false } },
])("attributes an unlabelled agy process running $model through its process tree when pgrep fails ($mode)", async ({ model, mode, expected }) => {
  expect(await unlabelledAgyQuota(model, mode, TREE.root)).toMatchObject({ provider: "agy", status: "matched", accountId: "7", ...expected });
});

it("leaves an agy terminal outside every reported process tree unidentified instead of guessing the active account", async () => {
  expect(await unlabelledAgyQuota("gemini-4-neon-high", "exit1", 5_100)).toMatchObject({
    status: "unidentified", accountId: null, fiveHour: null, sevenDay: null, hasHighUsage: false,
  });
});
