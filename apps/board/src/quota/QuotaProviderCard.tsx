import type { QuotaProviderGroup } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import { QuotaAccountRow } from "./QuotaAccountRow.tsx";
import {
  formatQuotaProviderName,
  formatQuotaUnavailableReason,
  getQuotaProviderDotClass,
} from "./quota-labels.ts";

export interface QuotaProviderCardProps {
  readonly locale: Locale;
  readonly group: QuotaProviderGroup;
  readonly referenceNowMs: number;
}

function NotConfiguredHint(props: {
  readonly locale: Locale;
  readonly provider: QuotaProviderGroup["provider"];
}): ReactElement {
  const { locale, provider } = props;
  const section = t(locale, "board.quota_config_section", { provider });
  const key = t(locale, "board.quota_config_key");

  return (
    <div className="flex flex-col gap-1 rounded-lg bg-bg-subtle px-3 py-2">
      <p className="m-0 text-agent leading-tight font-medium text-text-secondary">
        {t(locale, "board.quota_provider_not_configured")}
      </p>
      <p className="m-0 text-caption leading-body wrap-anywhere text-text-muted">
        {t(locale, "board.quota_provider_not_configured_hint", { section, key })}
      </p>
    </div>
  );
}

function ProviderUnavailableBox(props: {
  readonly locale: Locale;
  readonly group: QuotaProviderGroup;
}): ReactElement {
  const { locale, group } = props;
  const reason = group.unavailableReason ?? "command_failed";
  if (reason === "not_configured") {
    return <NotConfiguredHint locale={locale} provider={group.provider} />;
  }
  return (
    <div className="flex flex-col gap-1 rounded-lg bg-bg-subtle px-3 py-2">
      <p className="m-0 text-agent leading-tight font-medium text-text-secondary">
        {t(locale, "board.quota_provider_unavailable", {
          reason: formatQuotaUnavailableReason(locale, reason),
        })}
      </p>
    </div>
  );
}

export function QuotaProviderCard(props: QuotaProviderCardProps): ReactElement {
  const { locale, group, referenceNowMs } = props;
  const hasAccounts = group.accounts.length > 0;

  return (
    <article className="flex w-full min-w-0 flex-col gap-2 rounded-xl bg-bg-surface p-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden="true"
            className={mergeClassNames(
              "size-2.5 shrink-0 rounded-full",
              getQuotaProviderDotClass(group.provider),
            )}
          />
          <h3 className="m-0 truncate text-project leading-tight font-bold text-text-primary">
            {formatQuotaProviderName(locale, group.provider)}
          </h3>
        </div>
        {hasAccounts ? (
          <span className="shrink-0 text-caption leading-tight text-text-muted tabular-nums">
            {t(locale, "board.quota_provider_count", { count: group.accounts.length })}
          </span>
        ) : null}
      </div>

      {hasAccounts ? (
        <div className="flex flex-col">
          <div className="hidden pb-1 text-caption leading-tight text-text-muted lg:grid lg:grid-cols-3 lg:gap-4">
            <span>{t(locale, "board.quota_col_account")}</span>
            <span>{t(locale, "board.quota_window_five_hour")}</span>
            <span>{t(locale, "board.quota_window_seven_day")}</span>
          </div>
          {group.accounts.map((account) => (
            <QuotaAccountRow
              key={account.accountId}
              locale={locale}
              account={account}
              referenceNowMs={referenceNowMs}
            />
          ))}
        </div>
      ) : (
        <ProviderUnavailableBox locale={locale} group={group} />
      )}
    </article>
  );
}
