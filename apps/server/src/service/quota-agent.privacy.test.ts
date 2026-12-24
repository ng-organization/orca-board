import {
  AgentIdSchema,
  GetAgentQuotaOutputSchema,
  LOCAL_MACHINE_CODE,
  findQuotaLeakViolations,
  type GetAgentQuotaOutput,
  type ListQuotaOutput,
} from "@orca-board/contract";
import { expect, it } from "vitest";
import { createNoopLogger } from "../adapters/logger.ts";
import { listPosixSubtreeProcesses } from "../adapters/process-subtree.ts";
import { TREE, fakeRunner, type PgrepMode } from "../adapters/ps-table-1171-test-fixture.ts";
import { parseQuotaCommandOutput } from "../adapters/quota-parsers.ts";
import { FETCHED_AT, stubBoard, stubQuotaService } from "./quota-agent-test-fixture.ts";
import { resolveAgentQuota } from "./quota-agent.ts";
import { resolveAgentQuotaAccount } from "./quota-resolve-account.ts";
import type { QuotaService } from "./quota-service.ts";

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

it("leaves an agy terminal outside every reported process tree unavailable instead of guessing the active account", async () => {
  expect(await unlabelledAgyQuota("gemini-4-neon-high", "exit1", 5_100)).toMatchObject({
    status: "unavailable", unavailableReason: "account_not_identified", accountId: null, fiveHour: null, sevenDay: null, hasHighUsage: false,
  });
});
