import { expect, it } from "vitest";
import {
  ListQuotaInputSchema,
  ListQuotaOutputSchema,
  QUOTA_CONTRACT_VERSION,
  QUOTA_PLAN_LABELS,
  QuotaAccountSchema,
  QuotaExtraPoolSchema,
  classifyQuotaUsageLevel,
  scrubEmailFromQuotaOutput,
  selectAccountQuotaWindowsForModel,
  type ListQuotaOutput,
  type QuotaAccount,
  type QuotaWindow,
} from "../index.ts";

const TS = "2026-12-18T08:00:00Z";
const RESET_TS = "2026-12-18T12:00:00Z";

function makeAccount(overrides: Partial<QuotaAccount> = {}): QuotaAccount {
  return {
    accountId: "default",
    slotNumber: null,
    shortName: null,
    active: true,
    disabled: false,
    planLabel: null,
    fiveHour: { status: "measured", usedPct: 25, resetsAt: RESET_TS },
    sevenDay: { status: "unlimited" },
    extraPools: [],
    status: "ok",
    unavailableReason: null,
    dataUpdatedAt: TS,
    lastKnownAt: null,
    retryAt: null,
    ...overrides,
  };
}

it("computes a stable QUOTA_CONTRACT_VERSION and accepts optional refresh input", () => {
  expect(QUOTA_CONTRACT_VERSION.length).toBeGreaterThan(0);
  expect(ListQuotaInputSchema.safeParse({}).success).toBe(true);
  expect(ListQuotaInputSchema.safeParse({ refresh: true }).success).toBe(true);
  expect(ListQuotaInputSchema.safeParse({ refresh: "yes" }).success).toBe(false);
  expect(ListQuotaInputSchema.safeParse({ extra: true }).success).toBe(false);
});

it("accepts all whitelisted plan labels and default accountId while rejecting unknown plan labels or non-positive ids", () => {
  for (const label of [...QUOTA_PLAN_LABELS, null]) {
    expect(QuotaAccountSchema.safeParse(makeAccount({ planLabel: label })).success).toBe(true);
  }
  expect(QuotaAccountSchema.safeParse({ ...makeAccount(), planLabel: "Enterprise" }).success).toBe(
    false,
  );
  expect(QuotaAccountSchema.safeParse({ ...makeAccount(), accountId: "0" }).success).toBe(false);
  expect(
    QuotaAccountSchema.safeParse({ ...makeAccount(), shortName: "sample@example.test" }).success,
  ).toBe(false);
});

it("classifies non-measured quota windows as normal", () => {
  const nonMeasured: readonly QuotaWindow[] = [
    { status: "unlimited" },
    { status: "not_reported" },
    { status: "unavailable", reason: "no_data" },
  ];
  for (const win of nonMeasured) {
    expect(classifyQuotaUsageLevel(win)).toBe("normal");
  }
});

it("matches direct poolKey or falls back on empty model name in selectAccountQuotaWindowsForModel", () => {
  const pool = QuotaExtraPoolSchema.parse({
    poolKey: "custom-model",
    label: "Custom Pool",
    fiveHour: { status: "measured", usedPct: 91, resetsAt: RESET_TS },
    sevenDay: { status: "measured", usedPct: 55, resetsAt: RESET_TS },
  });
  const account = makeAccount({ extraPools: [pool] });
  expect(selectAccountQuotaWindowsForModel(account, "custom-model")).toEqual({
    poolKey: "custom-model",
    fiveHour: pool.fiveHour,
    sevenDay: pool.sevenDay,
  });
  expect(selectAccountQuotaWindowsForModel(account, null)).toEqual({
    poolKey: null,
    fiveHour: account.fiveHour,
    sevenDay: account.sevenDay,
  });
});

it("scrubs emails inside extraPools and never includes raw email addresses in scrubbedPaths", () => {
  const cleanOutput: ListQuotaOutput = {
    providers: [
      {
        provider: "claude_code",
        status: "ok",
        unavailableReason: null,
        dataUpdatedAt: TS,
        accounts: [
          makeAccount({
            accountId: "1",
            slotNumber: 1,
            extraPools: [
              {
                poolKey: "third_party",
                label: "Third-Party",
                fiveHour: { status: "unlimited" },
                sevenDay: { status: "not_reported" },
              },
            ],
          }),
        ],
      },
    ],
    fetchedAt: TS,
    cacheTtlSeconds: 180,
    nextManualRefreshAt: null,
  };
  expect(ListQuotaOutputSchema.safeParse(cleanOutput).success).toBe(true);

  const dirtyPool: QuotaAccount["extraPools"][number] = {
    poolKey: "third_party",
    label: "leak sample@example.test label",
    fiveHour: { status: "unlimited" },
    sevenDay: { status: "not_reported" },
  };
  const dirtyOutput: ListQuotaOutput = {
    ...cleanOutput,
    providers: [
      {
        provider: "claude_code",
        status: "ok",
        unavailableReason: null,
        dataUpdatedAt: TS,
        accounts: [makeAccount({ accountId: "1", slotNumber: 1, extraPools: [dirtyPool] })],
      },
    ],
  };
  const res = scrubEmailFromQuotaOutput(dirtyOutput);
  expect(res.scrubbed).toBe(true);
  expect(res.hitCount).toBe(1);
  expect(res.scrubbedPaths).toEqual(["providers[0].accounts[0].extraPools[0].label"]);
  expect(JSON.stringify(res)).not.toContain("sample@example.test");
  expect(ListQuotaOutputSchema.safeParse(res.output).success).toBe(true);
});
