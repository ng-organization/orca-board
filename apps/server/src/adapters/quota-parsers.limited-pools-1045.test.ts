// #1045 验收测试（标准 3：agy-swap JSON 的 limitedPools / quarantined 白名单解析与零泄露）。
// 约定：limitedPools.gemini 落到主账号的 rateLimited / rateLimitedUntil，limitedPools["3p"] 落到 poolKey = "third_party"
// 额外池的同名字段；quarantined 落到 QuotaAccount.quarantined；reason / quarantineReason 原文一律丢弃。
// 没带这些字段的账号，rateLimited / quarantined 缺省或为 false 都算对。解析结果须能过严格的 QuotaAccountSchema。
import { QuotaAccountSchema } from "@orca-board/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseQuotaCommandOutput, type QuotaParseResult } from "./quota-parsers.ts";

const COMPLETED_AT_MS = Date.parse("2026-12-20T12:00:00.000Z");
const GEMINI_UNTIL = "2026-12-20T13:30:00.000Z";
const THIRD_PARTY_UNTIL = "2026-12-20T15:00:00.000Z";
const SECRET_TEXTS = [
  "alice.pool@example.com", "bob.3p@example.org", "carol.quarantine@example.net", "dave.until@example.com",
  "Daily quota exceeded", "suspicious login", "429 burst",
] as const;

function usage(): Record<string, unknown> {
  return {
    "gemini-5h": { usedPct: 40, resetsAt: "2026-12-20T14:00:00.000Z" },
    "gemini-weekly": { usedPct: 30, resetsAt: "2026-12-24T00:00:00.000Z" },
    "3p-5h": { usedPct: 20, resetsAt: "2026-12-20T15:00:00.000Z" },
    "3p-weekly": { usedPct: 10, resetsAt: "2026-12-25T00:00:00.000Z" },
  };
}

const AGY_STDOUT = JSON.stringify({
  schemaVersion: 1,
  backend: "agy",
  activeAccountNumber: 1,
  accounts: [
    {
      number: 1, usageStatus: "ok", usage: usage(), usageFetchedAt: "2026-12-20T11:59:00.000Z",
      limitedPools: {
        gemini: { until: GEMINI_UNTIL, reason: "Daily quota exceeded for alice.pool@example.com", firm: true },
        "3p": { until: THIRD_PARTY_UNTIL, reason: "429 burst on bob.3p@example.org" },
      },
      quarantined: true,
      quarantineReason: "suspicious login for carol.quarantine@example.net",
    },
    {
      number: 2, usageStatus: "ok", usage: usage(), usageFetchedAt: "2026-12-20T11:59:00.000Z",
      limitedPools: { gemini: { until: "dave.until@example.com", reason: "Daily quota exceeded" } },
    },
    { number: 3, usageStatus: "ok", usage: usage(), usageFetchedAt: "2026-12-20T11:59:00.000Z" },
  ],
});

function parseAgy(): Extract<QuotaParseResult, { readonly ok: true }> {
  const result = parseQuotaCommandOutput({ stdout: AGY_STDOUT, provider: "agy", machineId: "m1", accountsConfig: {}, completedAtMs: COMPLETED_AT_MS });
  if (!result.ok) throw new Error(`解析失败：${JSON.stringify(result)}`);
  return result;
}

function accountFields(result: Extract<QuotaParseResult, { readonly ok: true }>, accountId: string): Record<string, unknown> {
  const account = result.accounts.find((item) => item.accountId === accountId);
  if (account === undefined) throw new Error(`没有账号 ${accountId}`);
  return { ...account };
}

function thirdPartyPool(account: Record<string, unknown>): unknown {
  const pools: unknown = account["extraPools"];
  return Array.isArray(pools) ? pools.find((pool: unknown) => typeof pool === "object" && pool !== null && Reflect.get(pool, "poolKey") === "third_party") : undefined;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("标准 3：limitedPools 与 quarantined 防泄露解析", () => {
  it("标准 3 limitedPools.gemini → 主账号 rateLimited + rateLimitedUntil，quarantined → quarantined", () => {
    expect(accountFields(parseAgy(), "1")).toEqual(expect.objectContaining({ rateLimited: true, rateLimitedUntil: GEMINI_UNTIL, quarantined: true }));
  });

  it("标准 3 limitedPools[\"3p\"] → third_party 额外池 rateLimited + rateLimitedUntil", () => {
    expect(thirdPartyPool(accountFields(parseAgy(), "1"))).toEqual(expect.objectContaining({ rateLimited: true, rateLimitedUntil: THIRD_PARTY_UNTIL }));
  });

  it("标准 3 until 不是合法时间（夹带邮箱）时只留 rateLimited = true，rateLimitedUntil 为 null", () => {
    expect(accountFields(parseAgy(), "2")).toEqual(expect.objectContaining({ rateLimited: true, rateLimitedUntil: null }));
  });

  it("标准 3 没带 limitedPools / quarantined 的账号不被标记", () => {
    const plain = accountFields(parseAgy(), "3");
    expect(plain["rateLimited"] ?? false).toBe(false);
    expect(plain["quarantined"] ?? false).toBe(false);
    const pool = thirdPartyPool(plain);
    const poolLimited: unknown = typeof pool === "object" && pool !== null ? Reflect.get(pool, "rateLimited") : undefined;
    expect(poolLimited ?? false).toBe(false);
  });

  it("标准 3 解析结果每个账号都能过严格的 QuotaAccountSchema", () => {
    for (const account of parseAgy().accounts) {
      expect(QuotaAccountSchema.safeParse(account).success, account.accountId).toBe(true);
    }
  });

  it("标准 3 返回值与日志零邮箱、零 reason 原文泄露", () => {
    const writes: string[] = [];
    const capture = (...args: readonly unknown[]): void => {
      writes.push(args.map(String).join(" "));
    };
    for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation(capture);
    const captureWrite = (chunk: unknown): boolean => {
      capture(chunk);
      return true;
    };
    vi.spyOn(process.stdout, "write").mockImplementation(captureWrite);
    vi.spyOn(process.stderr, "write").mockImplementation(captureWrite);
    const serialized = JSON.stringify(parseAgy());
    vi.restoreAllMocks();
    const leakText = `${serialized}\n${writes.join("\n")}`;
    for (const secret of SECRET_TEXTS) expect(leakText, secret).not.toContain(secret);
    expect(leakText).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.-]+/u);
    expect(serialized).not.toMatch(/"(?:reason|quarantineReason|firm)"/u);
  });
});
