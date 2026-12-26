import type { QuotaProviderGroup, QuotaRecommendedTool } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../shared/shell/class-names.ts";
import { QuotaAccountRow } from "./QuotaAccountRow.tsx";
import {
  formatLocalClock,
  formatQuotaProviderName,
  formatQuotaStaleBanner,
  formatQuotaUnavailableReason,
  formatQuotaUnavailableShortReason,
  getQuotaProviderDotClass,
} from "./quota-labels.ts";

export interface QuotaProviderCardProps {
  readonly locale: Locale;
  readonly group: QuotaProviderGroup;
  readonly referenceNowMs: number;
}

function RecommendedToolGuidance(props: {
  readonly locale: Locale;
  readonly tool: QuotaRecommendedTool;
}): ReactElement {
  const { locale, tool } = props;

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <p className="m-0 text-caption leading-body wrap-anywhere text-text-secondary">
        {t(locale, "quota.provider_install_tool_intro", { toolName: tool.toolName })}
      </p>
      <code className="block max-w-full min-w-0 rounded-md bg-bg-surface px-2 py-1.5 font-mono text-caption leading-body wrap-anywhere text-text-primary">
        {t(locale, "quota.text_value", { value: tool.installCommand })}
      </code>
      <p className="m-0 text-caption leading-body wrap-anywhere text-text-muted">
        {t(locale, "quota.provider_install_tool_next")}
      </p>
    </div>
  );
}

function ProviderUnavailableBox(props: {
  readonly locale: Locale;
  readonly group: QuotaProviderGroup;
}): ReactElement {
  const { locale, group } = props;
  const reason = group.unavailableReason ?? "no_data";
  const recommendedTool = group.recommendedTool ?? null;

  if (reason === "not_configured") {
    return (
      <div className="flex min-w-0 flex-col gap-1.5 rounded-lg bg-bg-subtle px-3 py-2">
        <p className="m-0 text-agent leading-tight font-medium text-text-secondary">
          {t(locale, "quota.provider_not_configured")}
        </p>
        {recommendedTool !== null ? (
          <RecommendedToolGuidance locale={locale} tool={recommendedTool} />
        ) : (
          <p className="m-0 text-caption leading-body wrap-anywhere text-text-muted">
            {t(locale, "quota.provider_no_public_tool")}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-lg bg-bg-subtle px-3 py-2">
      <p className="m-0 text-agent leading-tight font-medium text-text-secondary">
        {t(locale, "quota.provider_unavailable", {
          reason: formatQuotaUnavailableShortReason(locale, reason),
        })}
      </p>
      {reason === "command_not_found" && recommendedTool !== null ? (
        <RecommendedToolGuidance locale={locale} tool={recommendedTool} />
      ) : null}
    </div>
  );
}

export function QuotaProviderCard(props: QuotaProviderCardProps): ReactElement {
  const { locale, group, referenceNowMs } = props;
  const hasAccounts = group.accounts.length > 0;
  const staleReasonKey = group.refreshErrorReason ?? group.unavailableReason ?? "command_failed";
  const staleSourceIso = group.lastKnownAt ?? group.dataUpdatedAt;
  const staleClock = staleSourceIso !== null ? formatLocalClock(staleSourceIso) : null;
  const staleProvider = formatQuotaProviderName(locale, group.provider);
  const staleReason = formatQuotaUnavailableReason(locale, staleReasonKey);
  const staleAccessibleLabel = group.stale === true
    ? staleClock !== null
      ? t(locale, "quota.stale_banner_aria_with_time", {
          provider: staleProvider,
          reason: staleReason,
          time: staleClock,
        })
      : t(locale, "quota.stale_banner_aria", {
          provider: staleProvider,
          reason: staleReason,
        })
    : undefined;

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
            {t(locale, "quota.provider_count", { count: group.accounts.length })}
          </span>
        ) : null}
      </div>

      {group.stale === true ? (
        <div
          role="status"
          data-testid={`quota-stale-banner-${group.provider}`}
          title={staleAccessibleLabel}
          aria-label={staleAccessibleLabel}
          className="rounded-lg border border-warning-border bg-status-waiting-bg px-3 py-2 text-caption leading-body wrap-anywhere text-status-waiting-fg"
        >
          {formatQuotaStaleBanner(locale, group)}
        </div>
      ) : null}

      {hasAccounts ? (
        <div className="flex flex-col">
          <div className="hidden pb-1 text-caption leading-tight text-text-muted lg:grid lg:grid-cols-3 lg:gap-4">
            <span>{t(locale, "quota.col_account")}</span>
            <span>{t(locale, "quota.window_five_hour")}</span>
            <span>{t(locale, "quota.window_seven_day")}</span>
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
