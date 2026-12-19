import { expect, it } from "vitest";
import {
  ListQuotaOutputSchema,
  scrubEmailFromQuotaOutput,
  type ListQuotaOutput,
  type QuotaAccount,
  type QuotaProviderGroup,
} from "../index.ts";

const TS = "2026-12-18T08:00:00Z";
const RESET_TS = "2026-12-18T12:00:00Z";
const LEAKED_EMAIL = "edge.leak@example.test";

function makeAccount(overrides: Partial<QuotaAccount> = {}): QuotaAccount {
  return {
    accountId: "1",
    slotNumber: 1,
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

function makeOutput(
  mutate: (target: {
    readonly output: ListQuotaOutput;
    readonly group: QuotaProviderGroup;
    readonly account: QuotaAccount;
  }) => void,
): ListQuotaOutput {
  const account = makeAccount();
  const group: QuotaProviderGroup = {
    provider: "agy",
    status: "ok",
    unavailableReason: null,
    dataUpdatedAt: TS,
    accounts: [account],
  };
  const output: ListQuotaOutput = {
    providers: [group],
    fetchedAt: TS,
    cacheTtlSeconds: 180,
    nextManualRefreshAt: null,
  };
  mutate({ output, group, account });
  return output;
}

it.each([
  {
    field: "usedPct",
    expectedPath: "providers[0].accounts[0].fiveHour.usedPct",
    mutate: ({ account }: { readonly account: QuotaAccount }) => {
      Reflect.set(account.fiveHour, "usedPct", LEAKED_EMAIL);
    },
    assertFallback: (res: ReturnType<typeof scrubEmailFromQuotaOutput>) => {
      expect(res.output.providers[0]?.accounts[0]?.fiveHour).toEqual({
        status: "measured",
        usedPct: 0,
        resetsAt: RESET_TS,
      });
    },
  },
  {
    field: "slotNumber",
    expectedPath: "providers[0].accounts[0].slotNumber",
    mutate: ({ account }: { readonly account: QuotaAccount }) => {
      Reflect.set(account, "slotNumber", LEAKED_EMAIL);
    },
    assertFallback: (res: ReturnType<typeof scrubEmailFromQuotaOutput>) => {
      expect(res.output.providers[0]?.accounts[0]?.slotNumber).toBeNull();
    },
  },
  {
    field: "active",
    expectedPath: "providers[0].accounts[0].active",
    mutate: ({ account }: { readonly account: QuotaAccount }) => {
      Reflect.set(account, "active", LEAKED_EMAIL);
    },
    assertFallback: (res: ReturnType<typeof scrubEmailFromQuotaOutput>) => {
      expect(res.output.providers[0]?.accounts[0]?.active).toBe(false);
    },
  },
  {
    field: "disabled",
    expectedPath: "providers[0].accounts[0].disabled",
    mutate: ({ account }: { readonly account: QuotaAccount }) => {
      Reflect.set(account, "disabled", LEAKED_EMAIL);
    },
    assertFallback: (res: ReturnType<typeof scrubEmailFromQuotaOutput>) => {
      expect(res.output.providers[0]?.accounts[0]?.disabled).toBe(false);
    },
  },
  {
    field: "stale",
    expectedPath: "providers[0].stale",
    mutate: ({ group }: { readonly group: QuotaProviderGroup }) => {
      Reflect.set(group, "stale", LEAKED_EMAIL);
    },
    assertFallback: (res: ReturnType<typeof scrubEmailFromQuotaOutput>) => {
      expect(res.output.providers[0]?.stale).toBe(false);
    },
  },
  {
    field: "cacheTtlSeconds",
    expectedPath: "cacheTtlSeconds",
    mutate: ({ output }: { readonly output: ListQuotaOutput }) => {
      Reflect.set(output, "cacheTtlSeconds", LEAKED_EMAIL);
    },
    assertFallback: (res: ReturnType<typeof scrubEmailFromQuotaOutput>) => {
      expect(res.output.cacheTtlSeconds).toBe(180);
    },
  },
])(
  "scrubs email strings injected into non-string field $field and falls back safely",
  ({ expectedPath, mutate, assertFallback }) => {
    const res = scrubEmailFromQuotaOutput(makeOutput(mutate));
    expect(JSON.stringify(res)).not.toContain("example.test");
    expect(res.scrubbed).toBe(true);
    expect(res.hitCount).toBe(1);
    expect(res.scrubbedPaths).toEqual([expectedPath]);
    assertFallback(res);
    expect(ListQuotaOutputSchema.safeParse(res.output).success).toBe(true);
  },
);

it("keeps optional stale omitted when it is undefined", () => {
  const res = scrubEmailFromQuotaOutput(makeOutput(() => {}));
  expect(res.scrubbed).toBe(false);
  expect(res.hitCount).toBe(0);
  expect("stale" in (res.output.providers[0] ?? {})).toBe(false);
});

it.each([
  {
    label: "window is an email string",
    value: LEAKED_EMAIL,
    expectedScrubbed: true,
    expectedPaths: ["providers[0].accounts[0].fiveHour"],
  },
  {
    label: "window is an array containing an email",
    value: [LEAKED_EMAIL],
    expectedScrubbed: true,
    expectedPaths: ["providers[0].accounts[0].fiveHour[0]"],
  },
  {
    label: "window is null",
    value: null,
    expectedScrubbed: false,
    expectedPaths: [],
  },
  {
    label: "window status is an object containing an email",
    value: { status: { nested: LEAKED_EMAIL } },
    expectedScrubbed: true,
    expectedPaths: ["providers[0].accounts[0].fiveHour.status.nested"],
  },
  {
    label: "window status is an array containing an email",
    value: { status: [LEAKED_EMAIL] },
    expectedScrubbed: true,
    expectedPaths: ["providers[0].accounts[0].fiveHour.status[0]"],
  },
])(
  "handles malformed window when $label without throwing or leaking",
  ({ value, expectedScrubbed, expectedPaths }) => {
    const input = makeOutput(({ account }) => {
      Reflect.set(account, "fiveHour", value);
    });
    const res = scrubEmailFromQuotaOutput(input);
    expect(JSON.stringify(res)).not.toContain("example.test");
    expect(res.scrubbed).toBe(expectedScrubbed);
    expect(res.hitCount).toBe(expectedPaths.length);
    expect(res.scrubbedPaths).toEqual(expectedPaths);
    expect(res.output.providers[0]?.accounts[0]?.fiveHour).toEqual({
      status: "unavailable",
      reason: "parse_error",
    });
    expect(ListQuotaOutputSchema.safeParse(res.output).success).toBe(true);
  },
);

it("deep-scans nested objects and arrays in schema-validated, numeric, boolean, and string fields", () => {
  const input = makeOutput(({ output, group, account }) => {
    Reflect.set(group, "provider", { bad: [LEAKED_EMAIL] });
    Reflect.set(group, "status", [LEAKED_EMAIL]);
    Reflect.set(account, "planLabel", { tier: LEAKED_EMAIL });
    Reflect.set(account, "slotNumber", { nested: LEAKED_EMAIL });
    Reflect.set(account, "active", [LEAKED_EMAIL]);
    Reflect.set(account, "shortName", { nested: LEAKED_EMAIL });
    Reflect.set(output, "fetchedAt", { raw: LEAKED_EMAIL });
    Reflect.set(output, "cacheTtlSeconds", [LEAKED_EMAIL]);
  });
  const res = scrubEmailFromQuotaOutput(input);
  expect(JSON.stringify(res)).not.toContain("example.test");
  expect(res.scrubbed).toBe(true);
  expect(res.hitCount).toBe(8);
  expect(res.scrubbedPaths).toEqual(
    expect.arrayContaining([
      "providers[0].provider.bad[0]",
      "providers[0].status[0]",
      "providers[0].accounts[0].planLabel.tier",
      "providers[0].accounts[0].slotNumber.nested",
      "providers[0].accounts[0].active[0]",
      "providers[0].accounts[0].shortName.nested",
      "fetchedAt.raw",
      "cacheTtlSeconds[0]",
    ]),
  );
  expect(ListQuotaOutputSchema.safeParse(res.output).success).toBe(true);
});

it("falls back safely on non-finite numbers without falsely reporting email hits", () => {
  const input = makeOutput(({ output, account }) => {
    Reflect.set(account.fiveHour, "usedPct", Number.NaN);
    Reflect.set(account, "slotNumber", Number.POSITIVE_INFINITY);
    Reflect.set(output, "cacheTtlSeconds", Number.NEGATIVE_INFINITY);
  });
  const res = scrubEmailFromQuotaOutput(input);
  expect(res.scrubbed).toBe(false);
  expect(res.hitCount).toBe(0);
  expect(res.output.providers[0]?.accounts[0]?.fiveHour).toEqual({
    status: "measured",
    usedPct: 0,
    resetsAt: RESET_TS,
  });
  expect(res.output.providers[0]?.accounts[0]?.slotNumber).toBeNull();
  expect(res.output.cacheTtlSeconds).toBe(180);
});
