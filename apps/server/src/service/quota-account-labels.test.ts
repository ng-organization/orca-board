// 账号表换过以后，缓存里的额度按现在的表重算短名。整条链（真跑查额度命令）见 quota-service.live-config.integration.test.ts。
import type { AccountBindingEntry, QuotaAccount, QuotaProviderGroup } from "@orca-board/contract";
import { describe, expect, it } from "vitest";
import { relabelQuotaGroup } from "./quota-account-labels.ts";

function binding(accountAlias: string, accountRef: string): AccountBindingEntry {
  return { machineId: "m1", accountAlias, adapter: "agy_swap", accountRef };
}

function account(accountId: string, shortName: string | null): QuotaAccount {
  return {
    accountId, slotNumber: Number(accountId), shortName, active: false, disabled: false, planLabel: null,
    fiveHour: { status: "measured", usedPct: 40, resetsAt: null }, sevenDay: { status: "not_reported" }, extraPools: [],
    status: "ok", unavailableReason: null, dataUpdatedAt: null, lastKnownAt: null, retryAt: null,
  };
}

const OLD_BINDINGS = [binding("alpha", "1"), binding("bravo", "2")];
const NEW_BINDINGS = [binding("bravo", "1")];
const GROUP: QuotaProviderGroup = {
  provider: "agy", status: "ok", unavailableReason: null, dataUpdatedAt: null, recommendedTool: null,
  accounts: [account("1", "alpha"), account("2", "bravo")],
};
const CONTEXT = { accounts: {}, localCoreId: null, machineId: "m1" };

describe("relabelQuotaGroup", () => {
  it("账号表没换过：原样返回，不重算", () => {
    expect(relabelQuotaGroup({ group: GROUP, labelledWith: OLD_BINDINGS }, { ...CONTEXT, accountBindings: OLD_BINDINGS })).toBe(GROUP);
  });

  it("账号表换过：短名全按新表，新表里没有的号清空，额度数字不变", () => {
    const relabelled = relabelQuotaGroup({ group: GROUP, labelledWith: OLD_BINDINGS }, { ...CONTEXT, accountBindings: NEW_BINDINGS });
    expect(relabelled).toEqual({ ...GROUP, accounts: [account("1", "bravo"), account("2", null)] });
  });
});
