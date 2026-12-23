// Shared scenario builder for the #1045 rankAccountCandidates acceptance tests.
// The input/output contract these tests pin down is documented in
// work-groups.account-ranking-1045.test.ts (header comment).
import { z } from "zod";
import * as contractNamespace from "../index.ts";

type Json = Record<string, unknown>;
type LoadPair = readonly [globalLoad: number, targetMachineLoad: number];

const NOW_MS = Date.parse("2026-12-20T12:00:00.000Z");
const LOCAL_CORE_ID = "core-local-1";
export const REMOTE_MACHINE_ID = "mach-remote-1";
const HOUR_MS = 3_600_000;

const DEFAULT_LIMITS = {
  accountQuotaCapPct: 95,
  fiveHourQuotaCapPct: 95,
  burnBeforeResetHours: 24,
  borrowMinRemainingPct: 10,
  quotaMaxStaleSeconds: 1800,
} as const;

const AGY_PROGRAM = {
  id: "agy",
  mode: "cli",
  defaultMachine: "m1",
  adapter: "builtin:agy",
  modelVendorRules: { claude: "anthropic", gemini: "google", gpt: "openai" },
  statusReporting: "osc7501",
} as const;

export function isoIn(hours: number): string {
  return new Date(NOW_MS + hours * HOUR_MS).toISOString();
}

export function measured(usedPct: number, resetsInHours: number | null): Json {
  return { status: "measured", usedPct, resetsAt: resetsInHours === null ? null : isoIn(resetsInHours) };
}

export function quotaAccount(accountId: string, overrides: Json = {}): Json {
  return {
    accountId,
    slotNumber: Number.parseInt(accountId, 10),
    shortName: null,
    active: false,
    disabled: false,
    planLabel: "Ultra",
    fiveHour: measured(10, 2),
    sevenDay: measured(30, 72),
    extraPools: [],
    status: "ok",
    unavailableReason: null,
    dataUpdatedAt: isoIn(-0.01),
    lastKnownAt: null,
    retryAt: null,
    ...overrides,
  };
}

export function unavailableQuotaAccount(accountId: string, reason: string): Json {
  const window = { status: "unavailable", reason };
  return quotaAccount(accountId, {
    fiveHour: window, sevenDay: window, status: "unavailable", unavailableReason: reason, dataUpdatedAt: null,
  });
}

export function agyBinding(accountAlias: string, accountRef: string, overrides: Json = {}): Json {
  return { machineId: "m1", accountAlias, adapter: "agy_swap", accountRef, ...overrides };
}

export interface RankScenario {
  readonly pool: readonly string[];
  readonly bindings: readonly Json[];
  readonly accounts?: readonly Json[];
  readonly quotaUnavailable?: boolean;
  readonly loads?: Readonly<Record<string, LoadPair>>;
  readonly strategy?: "quota_and_load" | "ordered_first_available";
  readonly allowBorrowExpiring?: boolean;
  readonly excludeAccountAliases?: readonly string[];
  readonly limits?: Partial<Record<keyof typeof DEFAULT_LIMITS, number>>;
  readonly model?: string;
  readonly targetMachineId?: string;
}

function buildQuotaGroup(scenario: RankScenario): Json {
  if (scenario.quotaUnavailable === true) {
    return { provider: "agy", status: "unavailable", unavailableReason: "timeout", dataUpdatedAt: null, accounts: [] };
  }
  return { provider: "agy", status: "ok", unavailableReason: null, dataUpdatedAt: isoIn(-0.01), accounts: scenario.accounts ?? [] };
}

function buildLoads(loads: Readonly<Record<string, LoadPair>>): Json {
  return Object.fromEntries(Object.entries(loads).map(([alias, [globalLoad, targetLoad]]) => [
    `agy\u0000${alias}`,
    { effectiveGlobalLoad: globalLoad, effectiveTargetMachineLoad: targetLoad },
  ]));
}

function buildRankInput(scenario: RankScenario): Json {
  return {
    strategy: scenario.strategy ?? "quota_and_load",
    accountAliases: [...scenario.pool],
    aiProgram: AGY_PROGRAM,
    model: scenario.model ?? "gemini-4-neon-high",
    targetMachineId: scenario.targetMachineId ?? "m1",
    localCoreId: LOCAL_CORE_ID,
    bindings: [...scenario.bindings],
    quota: buildQuotaGroup(scenario),
    nowMs: NOW_MS,
    loads: buildLoads(scenario.loads ?? {}),
    allowBorrowExpiring: scenario.allowBorrowExpiring ?? false,
    excludeAccountAliases: [...(scenario.excludeAccountAliases ?? [])],
    limits: { ...DEFAULT_LIMITS, ...scenario.limits },
  };
}

const RankResultSchema = z.object({
  ranked: z.array(z.object({ accountAlias: z.string(), borrowedExpiring: z.boolean() })),
  skipped: z.array(z.object({ accountAlias: z.string(), reason: z.string(), allReasons: z.array(z.string()) })),
  record: z.record(z.string(), z.unknown()),
});
type RankResult = z.infer<typeof RankResultSchema>;

export function readContractExport(name: string): unknown {
  const exported: Readonly<Record<string, unknown>> = contractNamespace;
  const value = exported[name];
  if (value === undefined) throw new Error(`@orca-board/contract does not export ${name}`);
  return value;
}

export function rank(scenario: RankScenario): RankResult {
  const fn = readContractExport("rankAccountCandidates");
  if (typeof fn !== "function") throw new Error("rankAccountCandidates must be a function");
  return RankResultSchema.parse(Reflect.apply(fn, undefined, [buildRankInput(scenario)]));
}

export function rankedAliases(scenario: RankScenario): readonly string[] {
  return rank(scenario).ranked.map((candidate) => candidate.accountAlias);
}
