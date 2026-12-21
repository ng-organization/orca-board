import type { AccountBindingEntry, QuotaProvider } from "@orca-board/contract";
import { resolveAccountNumberByShortName, type AccountsConfigMap } from "../adapters/config-schema.ts";
import { collectDescendantProcessNodes, type ProcessNodeInfo } from "../adapters/process-tree.ts";
import type { QuotaRunningInstance } from "../adapters/quota-parsers.ts";

export interface ResolveAgentQuotaAccountInput {
  readonly provider: QuotaProvider;
  readonly accountLabel: string | null;
  readonly terminalPid: number | null;
  readonly processTree: readonly ProcessNodeInfo[];
}

export interface ResolveAgentQuotaAccountContext {
  readonly accounts: AccountsConfigMap;
  readonly accountBindings?: readonly AccountBindingEntry[] | undefined;
  readonly localCoreId?: string | null | undefined;
  readonly machineId: string;
  readonly runningInstances: readonly QuotaRunningInstance[];
}

/**
 * Three-tier account attribution for an AI terminal (never guesses from global `active`):
 * 1. Terminal label `orca.account` short name resolved via `[accounts.<machineId>.<provider>]`
 * 2. First BFS descendant PID of `terminalPid` matching a reported `runningInstances[].pid`
 * 3. `null` when neither tier identifies an account
 */
export function resolveAgentQuotaAccount(
  input: ResolveAgentQuotaAccountInput,
  context: ResolveAgentQuotaAccountContext,
): string | null {
  const label = input.accountLabel?.trim() ?? "";
  if (label.length > 0) {
    const mapped = resolveAccountNumberByShortName(
      context.accounts,
      context.machineId,
      input.provider,
      label,
      {
        accountBindings: context.accountBindings,
        localCoreId: context.localCoreId,
      },
    );
    if (mapped !== null) {
      return mapped;
    }
  }

  if (
    input.terminalPid !== null &&
    input.terminalPid > 0 &&
    input.processTree.length > 0 &&
    context.runningInstances.length > 0
  ) {
    const byPid = new Map<number, number>();
    for (const instance of context.runningInstances) {
      byPid.set(instance.pid, instance.accountNumber);
    }
    const descendants = collectDescendantProcessNodes(input.processTree, input.terminalPid, null);
    for (const node of descendants) {
      const accountNumber = byPid.get(node.pid);
      if (accountNumber !== undefined) {
        return String(accountNumber);
      }
    }
  }

  return null;
}

/** Number of running processes the quota tool reported per account id. */
export function countRunningInstancesByAccount(instances: readonly QuotaRunningInstance[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const instance of instances) {
    const accountId = String(instance.accountNumber);
    counts.set(accountId, (counts.get(accountId) ?? 0) + 1);
  }
  return counts;
}
