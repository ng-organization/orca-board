import {
  QUOTA_HIGH_USAGE_THRESHOLD_PCT,
  classifyContextUsageLevel,
  type AgentProvider,
  type ContextUsageLevel,
  type ConversationContextUsage,
  type GetAgentQuotaOutput,
  type QuotaMeasuredWindow,
  type QuotaWindow,
  type ReasoningEffort,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { formatProviderLabel } from "../../agents/state/labels.ts";
import { floorQuotaPct } from "../../quota/quota-labels.ts";

const MAX_SHORT_ROLE_VISUAL_UNITS = 10;
const THOUSAND_TOKENS = 1_000;
const TEN_K_ROUND_BOUNDARY = 9_950;
const MILLION_ROUND_BOUNDARY = 999_500;
const MILLION_TOKENS = 1_000_000;

export function formatReasoningEffortLabel(
  locale: Locale,
  effort: ReasoningEffort,
): LocalizedText {
  switch (effort) {
    case "low":
      return t(locale, "conversation.effort_low");
    case "medium":
      return t(locale, "conversation.effort_medium");
    case "high":
      return t(locale, "conversation.effort_high");
    case "xhigh":
      return t(locale, "conversation.effort_xhigh");
    case "max":
      return t(locale, "conversation.effort_max");
  }
}

export function isLongRoleLabel(roleText: string): boolean {
  let units = 0;
  for (const ch of roleText) {
    const code = ch.codePointAt(0) ?? 0;
    units += code > 0x7f ? 2 : 1;
  }
  return units > MAX_SHORT_ROLE_VISUAL_UNITS;
}

export function formatCompactTokens(tokens: number): string {
  const safe = Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : 0;
  if (safe < THOUSAND_TOKENS) {
    return String(safe);
  }
  if (safe >= MILLION_ROUND_BOUNDARY) {
    const millions = safe / MILLION_TOKENS;
    const rounded =
      millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1));
    return `${String(rounded)}M`;
  }
  if (safe >= TEN_K_ROUND_BOUNDARY) {
    return `${String(Math.round(safe / THOUSAND_TOKENS))}k`;
  }
  return `${String(Number((safe / THOUSAND_TOKENS).toFixed(1)))}k`;
}

export type ResolvedContextUsageDisplay =
  | { readonly kind: "unreported" }
  | {
      readonly kind: "reported";
      readonly displayPct: number;
      readonly level: ContextUsageLevel;
      readonly usedText: string;
      readonly limitText: string;
    };

export function resolveContextUsageDisplay(
  contextUsage: ConversationContextUsage | null | undefined,
): ResolvedContextUsageDisplay {
  if (contextUsage === null || contextUsage === undefined) {
    return { kind: "unreported" };
  }
  const displayPct = Math.min(100, Math.max(0, Math.round(contextUsage.usedPct)));
  return {
    kind: "reported",
    displayPct,
    level: classifyContextUsageLevel(displayPct),
    usedText: formatCompactTokens(contextUsage.usedTokens),
    limitText: formatCompactTokens(contextUsage.maxTokens),
  };
}

interface HighQuotaWindowAlert {
  readonly windowLabel: LocalizedText;
  readonly quotaPct: number;
}

function asMeasuredWindow(window: QuotaWindow | null): QuotaMeasuredWindow | null {
  return window?.status === "measured" ? window : null;
}

function pickHigherQuotaCandidate(
  fiveHour: { readonly label: LocalizedText; readonly window: QuotaMeasuredWindow } | null,
  sevenDay: { readonly label: LocalizedText; readonly window: QuotaMeasuredWindow } | null,
): HighQuotaWindowAlert | null {
  if (fiveHour !== null && sevenDay !== null) {
    const chosen = sevenDay.window.usedPct > fiveHour.window.usedPct ? sevenDay : fiveHour;
    return { windowLabel: chosen.label, quotaPct: floorQuotaPct(chosen.window.usedPct) };
  }
  const single = fiveHour ?? sevenDay;
  return single !== null
    ? { windowLabel: single.label, quotaPct: floorQuotaPct(single.window.usedPct) }
    : null;
}

function resolveHighQuotaAlert(
  locale: Locale,
  quota: GetAgentQuotaOutput | null | undefined,
): HighQuotaWindowAlert | null {
  if (quota?.hasHighUsage !== true) {
    return null;
  }
  const fiveMeasured = asMeasuredWindow(quota.fiveHour);
  const sevenMeasured = asMeasuredWindow(quota.sevenDay);
  const fiveCandidate =
    fiveMeasured !== null
      ? { label: t(locale, "quota.window_five_hour"), window: fiveMeasured }
      : null;
  const sevenCandidate =
    sevenMeasured !== null
      ? { label: t(locale, "quota.window_seven_day"), window: sevenMeasured }
      : null;

  const fiveHigh =
    fiveCandidate !== null && fiveCandidate.window.usedPct >= QUOTA_HIGH_USAGE_THRESHOLD_PCT
      ? fiveCandidate
      : null;
  const sevenHigh =
    sevenCandidate !== null && sevenCandidate.window.usedPct >= QUOTA_HIGH_USAGE_THRESHOLD_PCT
      ? sevenCandidate
      : null;

  return (
    pickHigherQuotaCandidate(fiveHigh, sevenHigh) ??
    pickHigherQuotaCandidate(fiveCandidate, sevenCandidate)
  );
}

export function formatContextTriggerAriaLabel(
  locale: Locale,
  contextDisplay: ResolvedContextUsageDisplay,
  quota: GetAgentQuotaOutput | null | undefined,
): LocalizedText {
  const highQuota = resolveHighQuotaAlert(locale, quota);
  if (contextDisplay.kind === "reported") {
    if (highQuota !== null) {
      return t(locale, "conversation.context_trigger_alert_label", {
        percent: contextDisplay.displayPct,
        window: highQuota.windowLabel,
        quotaPct: highQuota.quotaPct,
      });
    }
    return t(locale, "conversation.context_trigger_label", {
      percent: contextDisplay.displayPct,
    });
  }
  if (highQuota !== null) {
    return t(locale, "conversation.context_trigger_unreported_alert_label", {
      window: highQuota.windowLabel,
      quotaPct: highQuota.quotaPct,
    });
  }
  return t(locale, "conversation.context_trigger_unreported_label");
}

export function formatContextUnreportedHint(
  locale: Locale,
  provider: AgentProvider | null | undefined,
): LocalizedText {
  if (provider !== null && provider !== undefined && provider !== "other") {
    return t(locale, "conversation.detail_context_unreported_by_provider", {
      provider: formatProviderLabel(locale, provider),
    });
  }
  return t(locale, "conversation.detail_context_unreported");
}
