import type {
  ListQuotaOutput,
  QuotaAccount,
  QuotaProvider,
  QuotaWindow,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";
import { sameTerminalRef, type MachineLookupContext } from "./work-group-terminal-address.ts";

export function normalizeLeadRef(ref: string): string {
  return ref.startsWith("m1:") ? ref.slice(3) : ref;
}

export function findLeadTerminal(
  terminals: readonly HerdrTerminal[],
  leadTerminalId: string,
  machineCtx?: MachineLookupContext,
): HerdrTerminal | undefined {
  if (machineCtx !== undefined) {
    return terminals.find((terminal) => sameTerminalRef(terminal.address, leadTerminalId, machineCtx));
  }
  const normalized = normalizeLeadRef(leadTerminalId);
  return terminals.find(
    (terminal) => terminal.address === leadTerminalId || terminal.address === normalized,
  );
}

/** A live, working terminal under the lead, or of its group: members hired by a previous lead stay under that one. */
export function hasWorkingChild(
  terminals: readonly HerdrTerminal[],
  leadAddress: string,
): boolean {
  const group = terminals.find((terminal) => terminal.address === leadAddress)?.labels["group"];
  return terminals.some(
    (terminal) =>
      terminal.address !== leadAddress &&
      (terminal.parent === leadAddress || (group !== undefined && terminal.labels["group"] === group)) &&
      terminal.state === "live" &&
      terminal.status?.state === "working",
  );
}

export function findQuotaAccountByAlias(
  quotaOutput: ListQuotaOutput | undefined,
  accountAlias: string | undefined,
  provider?: QuotaProvider | null,
): QuotaAccount | null {
  if (quotaOutput === undefined || accountAlias === undefined || accountAlias.length === 0) {
    return null;
  }
  for (const group of quotaOutput.providers) {
    if (provider !== undefined && provider !== null && group.provider !== provider) {
      continue;
    }
    const matched = group.accounts.find(
      (account) => account.shortName === accountAlias || account.accountId === accountAlias,
    );
    if (matched !== undefined) {
      return matched;
    }
  }
  return null;
}

function windowUsedPct(window: QuotaWindow): number | null {
  return window.status === "measured" ? window.usedPct : null;
}

export function isAccountQuotaExhausted(account: QuotaAccount): boolean {
  const fiveHour = windowUsedPct(account.fiveHour);
  const sevenDay = windowUsedPct(account.sevenDay);
  return (fiveHour !== null && fiveHour >= 100) || (sevenDay !== null && sevenDay >= 100);
}

export function accountExhaustedWindowDetail(account: QuotaAccount): string | null {
  const fiveHour = windowUsedPct(account.fiveHour);
  if (fiveHour !== null && fiveHour >= 100) {
    return `5-hour quota at ${String(fiveHour)}%`;
  }
  const sevenDay = windowUsedPct(account.sevenDay);
  if (sevenDay !== null && sevenDay >= 100) {
    return `7-day quota at ${String(sevenDay)}%`;
  }
  return null;
}
