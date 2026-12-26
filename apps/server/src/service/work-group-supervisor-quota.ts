import type {
  ListQuotaOutput,
  QuotaAccount,
  QuotaProvider,
  QuotaWindow,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";

const MACHINE_CODE_SLASH_REF = /^(m\d+)\/(.+)$/u;

/** Normalizes `m1:t1` -> `t1` and `mN/t1` -> `mN:t1` so local and remote lead refs compare uniformly. */
export function normalizeLeadRef(ref: string): string {
  if (ref.startsWith("m1:")) return ref.slice(3);
  if (ref.startsWith("m1/")) return ref.slice(3);
  const slashMatch = MACHINE_CODE_SLASH_REF.exec(ref);
  if (slashMatch?.[1] !== undefined && slashMatch[2] !== undefined) {
    return `${slashMatch[1]}:${slashMatch[2]}`;
  }
  return ref;
}

export function findLeadTerminal(
  terminals: readonly HerdrTerminal[],
  leadTerminalId: string,
  matchesRef?: (address: string, leadTerminalId: string) => boolean,
): HerdrTerminal | undefined {
  if (matchesRef !== undefined) {
    return terminals.find((terminal) => matchesRef(terminal.address, leadTerminalId));
  }
  const normalized = normalizeLeadRef(leadTerminalId);
  return terminals.find(
    (terminal) => terminal.address === leadTerminalId || terminal.address === normalized,
  );
}

const MS_PER_MINUTE = 60_000;

/**
 * Checks whether a resting lead is still waiting on active background records within the
 * configured wait cap. Missing `records` returns `false` (never treated as busy).
 */
export function isLeadWaitingOnBackground(params: {
  readonly lead: HerdrTerminal;
  readonly waitingByTracker: boolean;
  readonly backgroundWaitMinutes: number;
  readonly nowMs: number;
}): boolean {
  if (params.lead.records === undefined || !params.waitingByTracker) return false;
  const statusMs = params.lead.status_ms;
  if (statusMs === null || statusMs === undefined) return false;
  return params.nowMs - statusMs < params.backgroundWaitMinutes * MS_PER_MINUTE;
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
