import { isQuotaWindowReset, type QuotaAccount, type QuotaExtraPool, type QuotaWindow } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { QuotaWindowCell } from "./QuotaWindowCell.tsx";
import {
  formatLocalClock,
  formatQuotaAccountLabel,
  formatQuotaCompactWindowValue,
  formatQuotaExtraPoolLabel,
  formatQuotaUnavailableReason,
  formatQuotaUnavailableShortReason,
  isAccountExhausted,
} from "./quota-labels.ts";

export interface QuotaAccountRowProps {
  readonly locale: Locale;
  readonly account: QuotaAccount;
  readonly referenceNowMs: number;
}

function AccountBadges(props: QuotaAccountRowProps): ReactElement | null {
  const { locale, account, referenceNowMs } = props;
  const exhausted = account.status === "ok" && isAccountExhausted(account, referenceNowMs);
  const showAny = account.active || account.disabled || account.planLabel !== null || exhausted;
  if (!showAny) return null;

  return (
    <div className="flex flex-wrap items-center gap-1">
      {account.active ? (
        <span className="inline-flex shrink-0 items-center rounded-md bg-accent-bg px-1.5 py-0.5 text-caption leading-tight font-medium whitespace-nowrap text-accent">
          {t(locale, "quota.account_active")}
        </span>
      ) : null}
      {account.planLabel !== null ? (
        <span className="inline-flex shrink-0 items-center rounded-md bg-bg-raised px-1.5 py-0.5 text-caption leading-tight font-medium whitespace-nowrap text-text-secondary">
          {t(locale, "quota.account_plan", { plan: account.planLabel })}
        </span>
      ) : null}
      {exhausted ? (
        <span className="inline-flex shrink-0 items-center rounded-md bg-danger-bg px-1.5 py-0.5 text-caption leading-tight font-semibold whitespace-nowrap text-danger-fg">
          {t(locale, "quota.account_exhausted")}
        </span>
      ) : null}
      {account.disabled ? (
        <span className="inline-flex shrink-0 items-center rounded-md bg-bg-raised px-1.5 py-0.5 text-caption leading-tight font-medium whitespace-nowrap text-text-muted">
          {t(locale, "quota.account_disabled")}
        </span>
      ) : null}
    </div>
  );
}

function formatPoolWindowValue(locale: Locale, window: QuotaWindow, referenceNowMs: number): LocalizedText {
  return isQuotaWindowReset(window, referenceNowMs)
    ? t(locale, "quota.window_reset_awaiting_refresh")
    : formatQuotaCompactWindowValue(locale, window);
}

function ExtraPoolRow(props: {
  readonly locale: Locale;
  readonly pool: QuotaExtraPool;
  readonly referenceNowMs: number;
}): ReactElement {
  const { locale, pool, referenceNowMs } = props;
  const fiveHour = t(locale, "quota.extra_pool_window", {
    label: t(locale, "quota.window_five_hour"),
    value: formatPoolWindowValue(locale, pool.fiveHour, referenceNowMs),
  });
  const sevenDay = t(locale, "quota.extra_pool_window", {
    label: t(locale, "quota.window_seven_day"),
    value: formatPoolWindowValue(locale, pool.sevenDay, referenceNowMs),
  });

  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md bg-bg-subtle px-2 py-1 text-caption leading-tight text-text-secondary tabular-nums">
      <span className="min-w-0 wrap-anywhere text-text-muted">{formatQuotaExtraPoolLabel(locale, pool)}</span>
      <span className="min-w-0">
        {t(locale, "quota.extra_pool_pair", { fiveHour, sevenDay })}
      </span>
    </div>
  );
}

function UnavailableAccountBody(props: {
  readonly locale: Locale;
  readonly account: QuotaAccount;
}): ReactElement {
  const { locale, account } = props;
  const reason = account.unavailableReason ?? "no_data";
  const lastKnownClock = account.lastKnownAt !== null ? formatLocalClock(account.lastKnownAt) : null;

  return (
    <div className="flex flex-col gap-1 rounded-lg bg-bg-subtle px-3 py-2 lg:col-span-2">
      <p className="m-0 text-caption leading-tight font-medium text-text-secondary">
        {t(locale, "quota.account_unavailable_with_reason", {
          reason: formatQuotaUnavailableShortReason(locale, reason),
        })}
      </p>
      <p className="m-0 text-caption leading-body text-text-muted">
        {formatQuotaUnavailableReason(locale, reason)}
      </p>
      {lastKnownClock !== null ? (
        <p className="m-0 text-caption leading-tight text-text-muted tabular-nums">
          {t(locale, "quota.last_known_at", { time: lastKnownClock })}
        </p>
      ) : null}
    </div>
  );
}

export function QuotaAccountRow(props: QuotaAccountRowProps): ReactElement {
  const { locale, account, referenceNowMs } = props;

  return (
    <div className="flex flex-col gap-2 border-t border-border-subtle py-3 first:border-t-0 first:pt-1 last:pb-1">
      <div className="flex flex-col gap-2 lg:grid lg:grid-cols-3 lg:items-center lg:gap-4">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 lg:flex-col lg:items-start lg:gap-1">
          <span className="min-w-0 text-agent leading-tight font-semibold wrap-anywhere text-text-primary tabular-nums">
            {formatQuotaAccountLabel(locale, account)}
          </span>
          <AccountBadges locale={locale} account={account} referenceNowMs={referenceNowMs} />
        </div>

        {account.status === "unavailable" ? (
          <UnavailableAccountBody locale={locale} account={account} />
        ) : (
          <div className="grid grid-cols-2 gap-3 lg:col-span-2 lg:gap-4">
            <QuotaWindowCell
              locale={locale}
              label={t(locale, "quota.window_five_hour")}
              window={account.fiveHour}
              referenceNowMs={referenceNowMs}
              hideMobileLabel
            />
            <QuotaWindowCell
              locale={locale}
              label={t(locale, "quota.window_seven_day")}
              window={account.sevenDay}
              referenceNowMs={referenceNowMs}
              hideMobileLabel
            />
          </div>
        )}
      </div>

      {account.extraPools.length > 0 ? (
        <div className="flex flex-col gap-1">
          {account.extraPools.map((pool) => (
            <ExtraPoolRow key={pool.poolKey} locale={locale} pool={pool} referenceNowMs={referenceNowMs} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
