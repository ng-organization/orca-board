import { expect, it } from "vitest";
import {
  CONTRACT_VERSION,
  ListQuotaInputSchema,
  ListQuotaOutputSchema,
  QUOTA_PLAN_LABELS,
  QuotaAccountSchema,
  QuotaExtraPoolSchema,
  QuotaProviderGroupSchema,
  classifyQuotaUsageLevel,
  containsEmailLikeText,
  contract,
  listQuotaProcedure,
  replaceEmailLikeSubstrings,
  scrubEmailFromQuotaOutput,
  selectAccountQuotaWindowsForModel,
  type ListQuotaOutput,
  type QuotaAccount,
  type QuotaProviderGroup,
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

it("mounts listQuotaProcedure on contract.quota.list without declaring HTTP 429 RATE_LIMITED", () => {
  expect(contract.quota.list).toBe(listQuotaProcedure);
  expect(CONTRACT_VERSION.length).toBeGreaterThan(0);
  expect("RATE_LIMITED" in listQuotaProcedure["~orpc"].errorMap).toBe(false);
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

it("handles 40000-character adversarial email inputs in linear time (< 50ms) without ReDoS", () => {
  const longLocalWithTrailingAt = `${"a".repeat(40_000)}@`;
  const longDomainWithoutDot = `a@${"b".repeat(40_000)}`;
  const longBrokenDoubleDot = `a@b..${"c".repeat(40_000)}`;
  const start = performance.now();
  expect(containsEmailLikeText(longLocalWithTrailingAt)).toBe(false);
  expect(containsEmailLikeText(longDomainWithoutDot)).toBe(false);
  expect(containsEmailLikeText(longBrokenDoubleDot)).toBe(false);
  expect(replaceEmailLikeSubstrings(longLocalWithTrailingAt, "<redacted>")).toBe(
    longLocalWithTrailingAt,
  );
  expect(
    QuotaAccountSchema.safeParse({ ...makeAccount(), shortName: longLocalWithTrailingAt }).success,
  ).toBe(false);
  const elapsedMs = performance.now() - start;
  expect(elapsedMs).toBeLessThan(50);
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

it("selects exact poolKey or third_party pool only for explicit third-party model families", () => {
  const customPool = QuotaExtraPoolSchema.parse({
    poolKey: "custom-model",
    label: "Custom Pool",
    fiveHour: { status: "measured", usedPct: 91, resetsAt: RESET_TS },
    sevenDay: { status: "measured", usedPct: 55, resetsAt: RESET_TS },
  });
  const thirdPartyPool = QuotaExtraPoolSchema.parse({
    poolKey: "third_party",
    label: "Third-Party",
    fiveHour: { status: "measured", usedPct: 64, resetsAt: RESET_TS },
    sevenDay: { status: "measured", usedPct: 88, resetsAt: RESET_TS },
  });
  const account = makeAccount({ extraPools: [customPool, thirdPartyPool] });

  expect(selectAccountQuotaWindowsForModel(account, "custom-model")).toEqual({
    poolKey: "custom-model",
    fiveHour: customPool.fiveHour,
    sevenDay: customPool.sevenDay,
  });

  const explicitThirdPartyModels = [
    "claude-sonnet-4-5",
    "Claude Opus 4.6 (Thinking)",
    "anthropic/claude-haiku-4-5",
    "opus-4",
    "sonnet-4.5",
    "haiku-3.5",
    "gpt-oss-120b",
    "GPT-4o",
    "gpt4o",
    "chatgpt-4o-latest",
    "openai/gpt-4.1",
    "o1",
    "o1-pro",
    "o3-mini",
    "o4-mini",
  ];
  for (const modelName of explicitThirdPartyModels) {
    expect(selectAccountQuotaWindowsForModel(account, modelName), modelName).toEqual({
      poolKey: "third_party",
      fiveHour: thirdPartyPool.fiveHour,
      sevenDay: thirdPartyPool.sevenDay,
    });
  }
});

it("falls back to primary windows for Gemini variants, auto, empty, or unknown model names", () => {
  const thirdPartyPool = QuotaExtraPoolSchema.parse({
    poolKey: "third_party",
    fiveHour: { status: "measured", usedPct: 64, resetsAt: RESET_TS },
    sevenDay: { status: "measured", usedPct: 88, resetsAt: RESET_TS },
  });
  const account = makeAccount({ extraPools: [thirdPartyPool] });
  const fallbackModels: readonly (string | null | undefined)[] = [
    "Gemini 3 Pro (High)",
    "models/gemini-3-pro",
    "gemini-3-pro-high",
    "google/gemma-3-27b",
    "auto",
    "default",
    "unknown-experimental-v2",
    "",
    null,
    undefined,
  ];
  for (const modelName of fallbackModels) {
    expect(selectAccountQuotaWindowsForModel(account, modelName), String(modelName)).toEqual({
      poolKey: null,
      fiveHour: account.fiveHour,
      sevenDay: account.sevenDay,
    });
  }
});

it("supports optional stale and refreshErrorReason on QuotaProviderGroupSchema", () => {
  const staleGroup = {
    provider: "agy" as const,
    status: "ok" as const,
    unavailableReason: null,
    stale: true,
    refreshErrorReason: "timeout" as const,
    dataUpdatedAt: TS,
    lastKnownAt: TS,
    retryAt: RESET_TS,
    accounts: [makeAccount({ accountId: "1", slotNumber: 1 })],
  };
  expect(QuotaProviderGroupSchema.safeParse(staleGroup).success).toBe(true);
  const cleanOutput: ListQuotaOutput = {
    providers: [staleGroup],
    fetchedAt: TS,
    cacheTtlSeconds: 180,
    nextManualRefreshAt: null,
  };
  expect(ListQuotaOutputSchema.safeParse(cleanOutput).success).toBe(true);
  expect(scrubEmailFromQuotaOutput(cleanOutput)).toEqual({
    output: cleanOutput,
    scrubbed: false,
    hitCount: 0,
    scrubbedPaths: [],
  });
});

it("scrubs emails inside extraPools and never includes raw email addresses in scrubbedPaths", () => {
  const dirtyPool: QuotaAccount["extraPools"][number] = {
    poolKey: "third_party",
    label: "leak sample@example.test label",
    fiveHour: { status: "unlimited" },
    sevenDay: { status: "not_reported" },
  };
  const dirtyOutput: ListQuotaOutput = {
    providers: [
      {
        provider: "claude_code",
        status: "ok",
        unavailableReason: null,
        stale: true,
        refreshErrorReason: "command_failed",
        dataUpdatedAt: TS,
        accounts: [makeAccount({ accountId: "1", slotNumber: 1, extraPools: [dirtyPool] })],
      },
    ],
    fetchedAt: TS,
    cacheTtlSeconds: 180,
    nextManualRefreshAt: null,
  };
  const res = scrubEmailFromQuotaOutput(dirtyOutput);
  expect(res.scrubbed).toBe(true);
  expect(res.hitCount).toBe(1);
  expect(res.scrubbedPaths).toEqual(["providers[0].accounts[0].extraPools[0].label"]);
  expect(JSON.stringify(res)).not.toContain("sample@example.test");
  expect(ListQuotaOutputSchema.safeParse(res.output).success).toBe(true);
});

// 验收打回（#769 标准 4「任意字符串字段」）：provider / status 这类枚举型字符串字段在运行时同样要兜底；
// 预写验收测试已要求白名单字段 planLabel 里混入的邮箱被清除并报告，这里补上同类的 provider 与各层 status。
const LEAKED_EMAIL = "leak.sample@example.test";

function outputWithLeak(
  mutate: (target: { readonly group: QuotaProviderGroup; readonly account: QuotaAccount }) => void,
): ListQuotaOutput {
  const account = makeAccount({ accountId: "1", slotNumber: 1 });
  const group: QuotaProviderGroup = {
    provider: "agy",
    status: "ok",
    unavailableReason: null,
    dataUpdatedAt: TS,
    accounts: [account],
  };
  mutate({ group, account });
  return { providers: [group], fetchedAt: TS, cacheTtlSeconds: 180, nextManualRefreshAt: null };
}

it.each([
  {
    field: "providers[0].provider",
    input: outputWithLeak(({ group }) => {
      Reflect.set(group, "provider", LEAKED_EMAIL);
    }),
  },
  {
    field: "providers[0].status",
    input: outputWithLeak(({ group }) => {
      Reflect.set(group, "status", LEAKED_EMAIL);
    }),
  },
  {
    field: "providers[0].accounts[0].status",
    input: outputWithLeak(({ account }) => {
      Reflect.set(account, "status", LEAKED_EMAIL);
    }),
  },
  {
    field: "providers[0].accounts[0].fiveHour.status",
    input: outputWithLeak(({ account }) => {
      Reflect.set(account.fiveHour, "status", LEAKED_EMAIL);
    }),
  },
])("#769 标准 4：scrubEmailFromQuotaOutput 清除 $field 里的邮箱形态并报告命中", ({ input }) => {
  const res = scrubEmailFromQuotaOutput(input);
  expect(JSON.stringify(res)).not.toContain("example.test");
  expect(res.scrubbed).toBe(true);
  expect(res.hitCount).toBeGreaterThan(0);
});
