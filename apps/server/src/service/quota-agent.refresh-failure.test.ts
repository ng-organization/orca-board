// 额度命令先成功、后来失败：旧结果留着、整组仍是 ok，失败原因在 refreshErrorReason。
// 旧结果里找不到这个 AI 的账号时，原因是命令失败，不能说成没有自报、结果里没有账号或标签没配。
import { QUOTA_PROVIDERS, type QuotaProvider, type QuotaProviderGroup } from "@orca-board/contract";
import { afterEach, describe, expect, it } from "vitest";
import { createQuotaDesk, healthyPool, removeQuotaDesks } from "./quota-agent-unknown-reason-test-fixture.ts";

afterEach(removeQuotaDesks);

/** 结果里没有的账号编号。 */
const UNLISTED = "9";
const NOTHING = { accountId: null, fiveHour: null, sevenDay: null, hasHighUsage: false };
const BECAUSE_TIMEOUT = { ...NOTHING, status: "unavailable", unavailableReason: "timeout" };

/** 上一次查到过、这一次超时。 */
const stalePool = (provider: QuotaProvider): QuotaProviderGroup => ({ ...healthyPool(provider), stale: true, refreshErrorReason: "timeout" });

describe("刷新失败、旧结果里找不到账号", () => {
  it("没带标签的 Claude、认不出账号、没有自报：给命令的原因，source 是 null", async () => {
    const output = await createQuotaDesk().ask({ pool: stalePool("claude_code") });
    expect(output).toMatchObject({ ...BECAUSE_TIMEOUT, source: null });
  });

  it("没带标签的 Claude、认出的账号不在旧结果里：给命令的原因", async () => {
    const output = await createQuotaDesk().ask({ pool: stalePool("claude_code"), identifiedAs: UNLISTED });
    expect(output).toMatchObject(BECAUSE_TIMEOUT);
  });

  it.each(QUOTA_PROVIDERS)("%s 的标签指向旧结果里没有的号：给命令的原因，source 是 account_pool", async (provider) => {
    const output = await createQuotaDesk().ask({ provider, labeled: true, pool: stalePool(provider), identifiedAs: UNLISTED });
    expect(output).toMatchObject({ ...BECAUSE_TIMEOUT, source: "account_pool" });
  });

  it.each(QUOTA_PROVIDERS)("%s 的标签在配置里找不到：给命令的原因，source 是 account_pool", async (provider) => {
    const output = await createQuotaDesk().ask({ provider, labeled: true, pool: stalePool(provider) });
    expect(output).toMatchObject({ ...BECAUSE_TIMEOUT, source: "account_pool" });
  });
});

describe("刷新失败、别处照旧", () => {
  it.each(QUOTA_PROVIDERS)("[照旧] %s 旧结果里找得到账号：照旧显示旧数", async (provider) => {
    const output = await createQuotaDesk().ask({ provider, labeled: true, pool: stalePool(provider), identifiedAs: "1" });
    expect(output).toMatchObject({ status: "matched", unavailableReason: null, accountId: "1", stale: true, fiveHour: { usedPct: 96 } });
  });

  it("[照旧] 没带标签的 Claude 有合格的自报：用自报", async () => {
    const desk = createQuotaDesk();
    desk.report("sess-now");
    const output = await desk.ask({ pool: stalePool("claude_code"), currentSession: "sess-now" });
    expect(output).toMatchObject({ status: "matched", source: "session_self_reported", fiveHour: { usedPct: 42 } });
  });
});
