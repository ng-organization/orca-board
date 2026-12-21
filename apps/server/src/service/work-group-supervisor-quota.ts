import type {
  AccountBindingEntry,
  AiProgramEntry,
  ListQuotaOutput,
  QuotaAccount,
  QuotaProvider,
  QuotaWindow,
} from "@orca-board/contract";
import type { HerdrTerminal } from "../adapters/herdr-types.ts";

export function normalizeLeadRef(ref: string): string {
  return ref.startsWith("m1:") ? ref.slice(3) : ref;
}

export function findLeadTerminal(
  terminals: readonly HerdrTerminal[],
  leadTerminalId: string,
): HerdrTerminal | undefined {
  const normalized = normalizeLeadRef(leadTerminalId);
  return terminals.find(
    (terminal) => terminal.address === leadTerminalId || terminal.address === normalized,
  );
}

export function hasWorkingChild(
  terminals: readonly HerdrTerminal[],
  leadAddress: string,
): boolean {
  return terminals.some(
    (terminal) =>
      terminal.parent === leadAddress &&
      terminal.state === "live" &&
      terminal.status?.state === "working",
  );
}

export function aiProgramToQuotaProvider(aiProgram: AiProgramEntry): QuotaProvider | null {
  switch (aiProgram.adapter) {
    case "builtin:claude_code":
      return "claude_code";
    case "builtin:agy":
      return "agy";
    case "builtin:codex":
      return "codex";
    case "builtin:gemini_app":
    case "custom":
      return null;
  }
}

export function isCompatibleBindingAdapter(
  binding: AccountBindingEntry,
  aiProgram: AiProgramEntry,
): boolean {
  if (aiProgram.mode === "gemini_app") {
    return binding.adapter === "default";
  }
  if (binding.adapter === "cswap") {
    return aiProgram.adapter === "builtin:claude_code";
  }
  if (binding.adapter === "agy_swap") {
    return aiProgram.adapter === "builtin:agy";
  }
  return true;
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

export function isAccountQuotaUsable(account: QuotaAccount | null): boolean {
  if (account === null) {
    return true;
  }
  return !account.disabled && !isAccountQuotaExhausted(account);
}

function isKnownQuotaWindow(window: QuotaWindow): boolean {
  return window.status === "measured" || window.status === "unlimited";
}

export function hasUsableQuotaData(account: QuotaAccount | null): boolean {
  return account !== null && (isKnownQuotaWindow(account.fiveHour) || isKnownQuotaWindow(account.sevenDay));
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

export function accountMaxUsedPct(account: QuotaAccount | null): number {
  if (account === null) {
    return 0;
  }
  const fiveHour = windowUsedPct(account.fiveHour) ?? 0;
  const sevenDay = windowUsedPct(account.sevenDay) ?? 0;
  return Math.max(fiveHour, sevenDay);
}
