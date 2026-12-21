import { expect, it } from "vitest";
import {
  AccountBindingEntrySchema,
  AccountSelectionQuotaUnknownReasonSchema,
  AccountSelectionSkipReasonSchema,
  rankAccountCandidates,
  type AccountBindingEntry,
  type QuotaAccount,
  type QuotaProviderGroup,
} from "../index.ts";

const NOW_MS = Date.parse("2026-12-20T12:00:00.000Z");
const HOUR_MS = 3_600_000;
const LOCAL_CORE_ID = "core-local-1";
const REMOTE_ID = "mach-remote-1";

const LIMITS = {
  accountQuotaCapPct: 95,
  fiveHourQuotaCapPct: 95,
  burnBeforeResetHours: 24,
  borrowMinRemainingPct: 10,
  quotaMaxStaleSeconds: 1800,
} as const;

const AGY_PROGRAM = {
  id: "agy",
  mode: "cli" as const,
  adapter: "builtin:agy" as const,
  modelVendorRules: { claude: "anthropic", gemini: "google", gpt: "openai" },
};

const CUSTOM_PROGRAM = {
  id: "my-custom",
  mode: "cli" as const,
  adapter: "custom" as const,
  modelVendorRules: { claude: "anthropic" },
};

function isoIn(hours: number): string {
  return new Date(NOW_MS + hours * HOUR_MS).toISOString();
}

function makeAccount(accountId: string, overrides: Partial<QuotaAccount> = {}): QuotaAccount {
  return {
    accountId,
    slotNumber: Number.parseInt(accountId, 10),
    shortName: null,
    active: false,
    disabled: false,
    planLabel: "Ultra",
    fiveHour: { status: "measured", usedPct: 10, resetsAt: isoIn(2) },
    sevenDay: { status: "measured", usedPct: 30, resetsAt: isoIn(72) },
    extraPools: [],
    status: "ok",
    unavailableReason: null,
    dataUpdatedAt: isoIn(-0.01),
    lastKnownAt: null,
    retryAt: null,
    ...overrides,
  };
}

function makeQuota(accounts: readonly QuotaAccount[]): QuotaProviderGroup {
  return {
    provider: "agy",
    status: "ok",
    unavailableReason: null,
    dataUpdatedAt: isoIn(-0.01),
    accounts: [...accounts],
  };
}

function agyBinding(accountAlias: string, accountRef: string, overrides: Partial<AccountBindingEntry> = {}): AccountBindingEntry {
  return { machineId: "m1", accountAlias, adapter: "agy_swap", accountRef, ...overrides };
}

it("does not fall back to gemini primary pool when running third-party model on agy without third_party extraPool", () => {
    const result = rankAccountCandidates({
      strategy: "quota_and_load",
      accountAliases: ["agy-no-3p", "agy-has-3p"],
      aiProgram: AGY_PROGRAM,
      model: "claude-opus-5-5",
      targetMachineId: "m1",
      localCoreId: LOCAL_CORE_ID,
      bindings: [agyBinding("agy-no-3p", "1"), agyBinding("agy-has-3p", "2")],
      quota: makeQuota([
        makeAccount("1", {
          fiveHour: { status: "measured", usedPct: 99, resetsAt: isoIn(2) },
          sevenDay: { status: "measured", usedPct: 99, resetsAt: isoIn(20) },
          rateLimited: true,
          rateLimitedUntil: isoIn(2),
          extraPools: [],
        }),
        makeAccount("2", {
          extraPools: [{
            poolKey: "third_party",
            label: "Third-Party",
            fiveHour: { status: "measured", usedPct: 20, resetsAt: isoIn(2) },
            sevenDay: { status: "measured", usedPct: 40, resetsAt: isoIn(48) },
          }],
        }),
      ]),
      nowMs: NOW_MS,
      loads: {},
      allowBorrowExpiring: false,
      limits: LIMITS,
    });
    expect(result.skipped).toEqual([]);
    expect(result.ranked).toEqual([
      { accountAlias: "agy-has-3p", borrowedExpiring: false },
      { accountAlias: "agy-no-3p", borrowedExpiring: false, unknownReason: "quota_unknown:window_not_reported" },
    ]);
  });

  it("includes all quota_unknown:* sub-reasons in AccountSelectionSkipReasonSchema and surfaces unknownReason on ranked candidates", () => {
    const expectedSubReasons = [
      "quota_unknown:remote_unmapped",
      "quota_unknown:missing_account",
      "quota_unknown:rate_limited",
      "quota_unknown:timeout",
      "quota_unknown:command_failed",
      "quota_unknown:parse_error",
      "quota_unknown:no_data",
      "quota_unknown:window_not_reported",
      "quota_unknown:stale_data",
    ] as const;
    for (const reason of expectedSubReasons) {
      expect(AccountSelectionQuotaUnknownReasonSchema.safeParse(reason).success, reason).toBe(true);
      expect(AccountSelectionSkipReasonSchema.safeParse(reason).success, reason).toBe(true);
    }

    const result = rankAccountCandidates({
      strategy: "quota_and_load",
      accountAliases: ["agy-known", "agy-missing", "agy-429", "agy-stale", "agy-unmapped"],
      aiProgram: AGY_PROGRAM,
      model: "gemini-4-neon-high",
      targetMachineId: REMOTE_ID,
      localCoreId: LOCAL_CORE_ID,
      bindings: [
        agyBinding("agy-known", "1"),
        agyBinding("agy-known", "1", { machineId: REMOTE_ID }),
        agyBinding("agy-missing", "9"),
        agyBinding("agy-missing", "9", { machineId: REMOTE_ID }),
        agyBinding("agy-429", "2"),
        agyBinding("agy-429", "2", { machineId: REMOTE_ID }),
        agyBinding("agy-stale", "3"),
        agyBinding("agy-stale", "3", { machineId: REMOTE_ID }),
        agyBinding("agy-unmapped", "4", { machineId: REMOTE_ID }),
      ],
      quota: makeQuota([
        makeAccount("1"),
        makeAccount("2", {
          status: "unavailable",
          unavailableReason: "rate_limited",
          fiveHour: { status: "unavailable", reason: "rate_limited" },
          sevenDay: { status: "unavailable", reason: "rate_limited" },
          dataUpdatedAt: null,
        }),
        makeAccount("3", { dataUpdatedAt: isoIn(-2) }),
      ]),
      nowMs: NOW_MS,
      loads: {},
      allowBorrowExpiring: false,
      limits: LIMITS,
    });

    const byAlias = new Map(result.ranked.map((item) => [item.accountAlias, item.unknownReason]));
    expect(byAlias.get("agy-known")).toBeUndefined();
    expect(byAlias.get("agy-missing")).toBe("quota_unknown:missing_account");
    expect(byAlias.get("agy-429")).toBe("quota_unknown:rate_limited");
    expect(byAlias.get("agy-stale")).toBe("quota_unknown:stale_data");
    expect(byAlias.get("agy-unmapped")).toBe("quota_unknown:remote_unmapped");
  });

  it("does not treat master-host active flag as account_is_default_login when targeting a remote machine", () => {
    const result = rankAccountCandidates({
      strategy: "quota_and_load",
      accountAliases: ["agy-a"],
      aiProgram: AGY_PROGRAM,
      model: "gemini-4-neon-high",
      targetMachineId: REMOTE_ID,
      localCoreId: LOCAL_CORE_ID,
      bindings: [
        agyBinding("agy-a", "1"),
        agyBinding("agy-a", "1", { machineId: REMOTE_ID, extraArgs: ["--require-session"] }),
      ],
      quota: makeQuota([makeAccount("1", { active: true })]),
      nowMs: NOW_MS,
      loads: {},
      allowBorrowExpiring: false,
      limits: LIMITS,
    });
    expect(result.skipped).toEqual([]);
    expect(result.ranked).toEqual([{ accountAlias: "agy-a", borrowedExpiring: false }]);
  });

  it("rejects agy_swap --strategy argparse prefix abbreviations without blocking --share-history", () => {
    const base = { machineId: "m1", accountAlias: "agy-a", adapter: "agy_swap", accountRef: "1" };
    for (const forbidden of ["--st", "--str", "--strat", "--st=best", "--strateg=rotate", "--strategy=best"]) {
      expect(AccountBindingEntrySchema.safeParse({ ...base, extraArgs: [forbidden] }).success, forbidden).toBe(false);
    }
    for (const allowed of ["--share-history", "--sh", "--require-session", "--no-share"]) {
      expect(AccountBindingEntrySchema.safeParse({ ...base, extraArgs: [allowed] }).success, allowed).toBe(true);
    }
  });

  it("populates quotaUnavailableReason = not_configured when program has no quota source or quota snapshot is absent", () => {
    const customResult = rankAccountCandidates({
      strategy: "quota_and_load",
      accountAliases: ["acct-a"],
      aiProgram: CUSTOM_PROGRAM,
      model: "claude-opus-5-5",
      targetMachineId: "m1",
      localCoreId: LOCAL_CORE_ID,
      bindings: [{ machineId: "m1", accountAlias: "acct-a", adapter: "custom", command: "acct-run" }],
      quota: null,
      nowMs: NOW_MS,
      loads: {},
      allowBorrowExpiring: false,
      limits: LIMITS,
    });
    expect(customResult.record.quotaDataStatus).toBe("unavailable");
    expect(customResult.record.quotaUnavailableReason).toBe("not_configured");
    expect(customResult.ranked[0]?.unknownReason).toBe("quota_unknown:no_data");
  });

  it("treats ok account whose fiveHour and sevenDay windows are both unavailable as quota unknown rather than known 0%", () => {
    const result = rankAccountCandidates({
      strategy: "quota_and_load",
      accountAliases: ["agy-unavail-windows", "agy-known"],
      aiProgram: AGY_PROGRAM,
      model: "gemini-4-neon-high",
      targetMachineId: "m1",
      localCoreId: LOCAL_CORE_ID,
      bindings: [agyBinding("agy-unavail-windows", "1"), agyBinding("agy-known", "2")],
      quota: makeQuota([
        makeAccount("1", {
          status: "ok",
          fiveHour: { status: "unavailable", reason: "timeout" },
          sevenDay: { status: "unavailable", reason: "timeout" },
        }),
        makeAccount("2", {
          fiveHour: { status: "measured", usedPct: 50, resetsAt: isoIn(2) },
          sevenDay: { status: "measured", usedPct: 50, resetsAt: isoIn(72) },
        }),
      ]),
      nowMs: NOW_MS,
      loads: {},
      allowBorrowExpiring: false,
      limits: LIMITS,
    });
    expect(result.skipped).toEqual([]);
    expect(result.ranked).toEqual([
      { accountAlias: "agy-known", borrowedExpiring: false },
      { accountAlias: "agy-unavail-windows", borrowedExpiring: false, unknownReason: "quota_unknown:timeout" },
    ]);
  });
