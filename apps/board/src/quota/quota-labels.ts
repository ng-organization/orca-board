import {
  QUOTA_THIRD_PARTY_POOL_KEY,
  classifyQuotaUsageLevel,
  isQuotaWindowReset,
  QUOTA_UNAVAILABLE_REASON_I18N_KEYS,
  type AgentQuotaUnavailableReason,
  type ListQuotaOutput,
  type QuotaAccount,
  type QuotaExtraPool,
  type QuotaMeasuredWindow,
  type QuotaProvider,
  type QuotaProviderGroup,
  type QuotaUnavailableReason,
  type QuotaWindow,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";

export function formatQuotaProviderName(locale: Locale, provider: QuotaProvider): LocalizedText {
  switch (provider) {
    case "claude_code":
      return t(locale, "board.provider_claude_code");
    case "agy":
      return t(locale, "board.provider_agy");
    case "codex":
      return t(locale, "board.provider_codex");
  }
}

export function getQuotaProviderDotClass(provider: QuotaProvider): string {
  switch (provider) {
    case "claude_code":
      return "bg-family-claude";
    case "agy":
      return "bg-family-agy";
    case "codex":
      return "bg-family-codex";
  }
}

/** One phrase per reason, for the quota page and for one agent; a reason without a phrase does not type-check. */
const QUOTA_UNAVAILABLE_REASON_SHORT_I18N_KEYS = {
  not_configured: "quota.reason_short_not_configured",
  command_not_found: "quota.reason_short_command_not_found",
  not_logged_in: "quota.reason_short_not_logged_in",
  login_expired: "quota.reason_short_login_expired",
  rate_limited: "quota.reason_short_rate_limited",
  free_plan: "quota.reason_short_free_plan",
  timeout: "quota.reason_short_timeout",
  parse_error: "quota.reason_short_parse_error",
  command_failed: "quota.reason_short_command_failed",
  no_data: "quota.reason_short_no_data",
  remote_quota_not_queried: "quota.reason_short_remote_quota_not_queried",
  account_not_identified: "quota.reason_short_account_not_identified",
  account_label_unmapped: "quota.reason_short_account_label_unmapped",
  account_not_listed: "quota.reason_short_account_not_listed",
  session_quota_missing: "quota.reason_short_session_quota_missing",
  session_quota_unreadable: "quota.reason_short_session_quota_unreadable",
  session_quota_invalid: "quota.reason_short_session_quota_invalid",
  session_quota_blocked: "quota.reason_short_session_quota_blocked",
} as const satisfies Readonly<Record<AgentQuotaUnavailableReason, `quota.reason_short_${string}`>>;

export function formatQuotaUnavailableReason(
  locale: Locale,
  reason: QuotaUnavailableReason,
): LocalizedText {
  return t(locale, QUOTA_UNAVAILABLE_REASON_I18N_KEYS[reason]);
}

export function formatQuotaUnavailableShortReason(
  locale: Locale,
  reason: AgentQuotaUnavailableReason,
): LocalizedText {
  return t(locale, QUOTA_UNAVAILABLE_REASON_SHORT_I18N_KEYS[reason]);
}

export function floorQuotaPct(usedPct: number): number {
  return Math.max(0, Math.min(100, Math.floor(usedPct)));
}

export interface QuotaAccountLabelTarget {
  readonly accountId: QuotaAccount["accountId"] | null;
  readonly slotNumber: number | null;
  readonly shortName: string | null;
}

export function formatQuotaAccountLabel(
  locale: Locale,
  account: QuotaAccountLabelTarget,
): LocalizedText {
  if (account.slotNumber !== null) {
    if (account.shortName !== null && account.shortName.trim().length > 0) {
      return t(locale, "quota.account_label_named", {
        slot: account.slotNumber,
        name: account.shortName.trim(),
      });
    }
    return t(locale, "quota.account_label_slot", { slot: account.slotNumber });
  }
  if (account.accountId === "default") {
    return t(locale, "quota.account_label_default");
  }
  if (account.accountId === null) {
    return t(locale, "quota.window_not_reported");
  }
  if (account.shortName !== null && account.shortName.trim().length > 0) {
    return t(locale, "quota.account_label_named", {
      slot: account.accountId,
      name: account.shortName.trim(),
    });
  }
  return t(locale, "quota.account_label_slot", { slot: account.accountId });
}

function getLocalDateParts(ms: number): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: string;
  readonly minute: string;
} {
  const date = new Date(ms);
  const clockParts = new Intl.DateTimeFormat("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const hour = clockParts.find((p) => p.type === "hour")?.value ?? "00";
  const minute = clockParts.find((p) => p.type === "minute")?.value ?? "00";
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour,
    minute,
  };
}

export function formatLocalClock(iso: string): string | null {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  const parts = getLocalDateParts(ms);
  return `${parts.hour}:${parts.minute}`;
}

export function formatQuotaResetLabel(
  locale: Locale,
  resetsAt: string | null,
  referenceNowMs: number,
): LocalizedText {
  if (resetsAt === null) {
    return t(locale, "quota.window_no_reset");
  }
  const ms = Date.parse(resetsAt);
  if (!Number.isFinite(ms)) {
    return t(locale, "quota.window_no_reset");
  }
  const target = getLocalDateParts(ms);
  const now = getLocalDateParts(referenceNowMs);
  const clock = `${target.hour}:${target.minute}`;
  const isSameDay =
    target.year === now.year && target.month === now.month && target.day === now.day;
  if (isSameDay) {
    return t(locale, "quota.window_reset_at", { time: clock });
  }
  const dateLabel = `${String(target.month).padStart(2, "0")}/${String(target.day).padStart(2, "0")}`;
  return t(locale, "quota.window_reset_date_at", { date: dateLabel, time: clock });
}

const MINUTE_MS = 60_000;
const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;

function formatRemaining(locale: Locale, remainingMs: number): LocalizedText {
  const totalMinutes = Math.floor(remainingMs / MINUTE_MS);
  if (totalMinutes < 1) return t(locale, "quota.window_remaining_under_minute");
  const days = Math.floor(totalMinutes / MINUTES_PER_DAY);
  const hours = Math.floor((totalMinutes % MINUTES_PER_DAY) / MINUTES_PER_HOUR);
  const minutes = totalMinutes % MINUTES_PER_HOUR;
  if (days > 0) {
    return hours > 0
      ? t(locale, "quota.window_remaining_days_hours", { days, hours })
      : t(locale, "quota.window_remaining_days", { days });
  }
  if (hours > 0) {
    return minutes > 0
      ? t(locale, "quota.window_remaining_hours_minutes", { hours, minutes })
      : t(locale, "quota.window_remaining_hours", { hours });
  }
  return t(locale, "quota.window_remaining_minutes", { minutes });
}

/** 重置时刻和还剩多久，按「·」分成两段，窄屏只在两段之间折行；没有可用的时刻或时钟时只有第一段。 */
export function formatQuotaResetParts(
  locale: Locale,
  window: QuotaMeasuredWindow,
  referenceNowMs: number,
): readonly LocalizedText[] {
  const reset = formatQuotaResetLabel(locale, window.resetsAt, referenceNowMs);
  const remainingMs = window.resetsAt === null ? Number.NaN : Date.parse(window.resetsAt) - referenceNowMs;
  if (!(referenceNowMs > 0 && remainingMs > 0)) return [reset];
  return [t(locale, "quota.window_reset_lead", { reset }), formatRemaining(locale, remainingMs)];
}

export function formatQuotaHeaderSummary(
  locale: Locale,
  data: ListQuotaOutput,
): LocalizedText {
  const totalAccounts = data.providers.reduce((sum, group) => sum + group.accounts.length, 0);
  const accounts = t(locale, "quota.header_account_count", { count: totalAccounts });
  const clock = formatLocalClock(data.fetchedAt);
  if (clock === null) return accounts;
  const updated = t(locale, "quota.header_updated", { time: clock });
  return t(locale, "quota.header_summary", { accounts, updated });
}

export function formatQuotaStaleBanner(
  locale: Locale,
  group: QuotaProviderGroup,
): LocalizedText {
  const provider = formatQuotaProviderName(locale, group.provider);
  const reasonKey = group.refreshErrorReason ?? group.unavailableReason ?? "command_failed";
  const reason = formatQuotaUnavailableShortReason(locale, reasonKey);
  const sourceIso = group.lastKnownAt ?? group.dataUpdatedAt;
  const clock = sourceIso !== null ? formatLocalClock(sourceIso) : null;
  if (clock === null) {
    return t(locale, "quota.stale_banner_no_time", { provider, reason });
  }
  return t(locale, "quota.stale_banner", { provider, reason, time: clock });
}

export function formatQuotaExtraPoolLabel(
  locale: Locale,
  pool: QuotaExtraPool,
): LocalizedText {
  if (pool.poolKey === QUOTA_THIRD_PARTY_POOL_KEY) {
    return t(locale, "quota.extra_pool_third_party");
  }
  const text = pool.label !== null && pool.label !== undefined ? pool.label : pool.poolKey;
  return t(locale, "quota.text_value", { value: text });
}

export function formatQuotaCompactWindowValue(
  locale: Locale,
  window: QuotaWindow,
): LocalizedText {
  switch (window.status) {
    case "measured":
      return t(locale, "quota.window_pct", { pct: floorQuotaPct(window.usedPct) });
    case "unlimited":
      return t(locale, "quota.window_unlimited");
    case "not_reported":
      return t(locale, "quota.window_not_reported");
    case "unavailable":
      return t(locale, "quota.account_unavailable");
  }
}

/** 给了「现在」时，过了重置点的窗口不算用满：它的百分比是上一轮的。 */
export function isAccountExhausted(account: QuotaAccount, referenceNowMs = Number.NaN): boolean {
  return [account.fiveHour, account.sevenDay].some(
    (window) =>
      classifyQuotaUsageLevel(window) === "exhausted" && !isQuotaWindowReset(window, referenceNowMs),
  );
}

export function formatQuotaRefreshButtonLabel(
  locale: Locale,
  isRefreshing: boolean,
  cooldownSeconds: number,
): LocalizedText {
  if (isRefreshing) {
    return t(locale, "quota.refreshing");
  }
  if (cooldownSeconds > 0) {
    return t(locale, "quota.refresh_cooldown", { seconds: cooldownSeconds });
  }
  return t(locale, "quota.refresh");
}
