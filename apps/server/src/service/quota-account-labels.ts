import type { AccountBindingEntry, QuotaProviderGroup } from "@orca-board/contract";
import { resolveAccountShortNameByNumber, type AccountsConfigMap } from "../adapters/config-schema.ts";

type AccountBindings = readonly AccountBindingEntry[] | undefined;

/** 一家的额度，连同里面的账号短名是按哪份账号表算出来的。 */
export interface LabelledQuotaGroup {
  readonly group: QuotaProviderGroup;
  readonly labelledWith: AccountBindings;
}

export interface QuotaAccountLabelContext {
  readonly accounts: AccountsConfigMap;
  readonly accountBindings: AccountBindings;
  readonly localCoreId: string | null | undefined;
  readonly machineId: string;
}

/** 账号表换过就按现在这份重算短名，额度数字照用缓存；没换过原样返回。 */
export function relabelQuotaGroup({ group, labelledWith }: LabelledQuotaGroup, context: QuotaAccountLabelContext): QuotaProviderGroup {
  if (labelledWith === context.accountBindings) return group;
  const { accountBindings, localCoreId } = context;
  return {
    ...group,
    accounts: group.accounts.map((account) => ({
      ...account,
      shortName: resolveAccountShortNameByNumber(context.accounts, context.machineId, group.provider, account.accountId, { accountBindings, localCoreId }),
    })),
  };
}
