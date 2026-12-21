import { QuotaAccountSchema, type AccountBindingEntry } from "@orca-board/contract";
import { expect, it } from "vitest";
import { parseQuotaCommandOutput, type QuotaParseResult } from "./quota-parsers.ts";

const COMPLETED_AT_MS = Date.parse("2026-12-20T12:00:00.000Z");
const UNTIL_3P = "2026-12-20T16:00:00.000Z";
const UNTIL_STD = "2026-12-20T17:00:00.000Z";

function requireOk(result: QuotaParseResult): Extract<QuotaParseResult, { readonly ok: true }> {
  if (!result.ok) throw new Error(`unexpected parse failure: ${JSON.stringify(result)}`);
  return result;
}

it("preserves third_party rateLimited flags even when agy account usage query failed", () => {
  const stdout = JSON.stringify({
    schemaVersion: 1,
    backend: "agy",
    accounts: [{
      number: 4,
      usageStatus: "error",
      usageError: "temporary timeout",
      usage: null,
      limitedPools: {
        "3p": { until: UNTIL_3P, reason: "3p burst for secret.user@example.com", firm: true },
      },
      quarantined: true,
      quarantineReason: "flagged secret.admin@example.org",
    }],
  });
  const result = requireOk(parseQuotaCommandOutput({
    stdout,
    provider: "agy",
    machineId: "m1",
    accountsConfig: {},
    completedAtMs: COMPLETED_AT_MS,
  }));
  const acc = result.accounts[0];
  expect(acc).toBeDefined();
  expect(QuotaAccountSchema.safeParse(acc).success).toBe(true);
  expect(acc?.status).toBe("unavailable");
  expect(acc?.quarantined).toBe(true);
  expect(acc?.extraPools).toEqual([
    expect.objectContaining({
      poolKey: "third_party",
      rateLimited: true,
      rateLimitedUntil: UNTIL_3P,
    }),
  ]);
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain("secret.user@example.com");
  expect(serialized).not.toContain("secret.admin@example.org");
  expect(serialized).not.toContain("3p burst");
  expect(serialized).not.toContain("flagged");
  expect(serialized).not.toMatch(/"(?:quarantineReason|firm)"/u);
});

it("parses rateLimited, rateLimitedUntil, and quarantined in public standard quota format", () => {
  const stdout = JSON.stringify({
    orcaQuotaSchemaVersion: 1,
    accounts: [
      { accountId: "1", rateLimited: true, rateLimitedUntil: UNTIL_STD, quarantined: true },
      { accountId: "2", rateLimited: true, rateLimitedUntil: "bad.email@example.com" },
    ],
  });
  const result = requireOk(parseQuotaCommandOutput({
    stdout,
    provider: "claude_code",
    machineId: "m1",
    accountsConfig: {},
    completedAtMs: COMPLETED_AT_MS,
  }));
  expect(result.accounts[0]).toEqual(expect.objectContaining({
    accountId: "1",
    rateLimited: true,
    rateLimitedUntil: UNTIL_STD,
    quarantined: true,
  }));
  expect(result.accounts[1]).toEqual(expect.objectContaining({
    accountId: "2",
    rateLimited: true,
    rateLimitedUntil: null,
  }));
  expect(JSON.stringify(result)).not.toContain("bad.email@example.com");
});

it("resolves short names when accountBindings use localCoreId instead of m1", () => {
  const bindings: readonly AccountBindingEntry[] = [
    { machineId: "core-live-9", accountAlias: "agy-local", adapter: "agy_swap", accountRef: "7" },
  ];
  const parsed = requireOk(parseQuotaCommandOutput({
    stdout: JSON.stringify({ orcaQuotaSchemaVersion: 1, accounts: [{ accountId: "7" }] }),
    provider: "agy",
    machineId: "m1",
    accountsConfig: {},
    accountBindings: bindings,
    localCoreId: "core-live-9",
    completedAtMs: COMPLETED_AT_MS,
  }));
  expect(parsed.accounts[0]?.shortName).toBe("agy-local");
});
