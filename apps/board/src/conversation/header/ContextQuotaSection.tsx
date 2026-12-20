import {
  QUOTA_THIRD_PARTY_POOL_KEY,
  classifyQuotaUsageLevel,
  isQuotaWindowReset,
  type GetAgentQuotaOutput,
  type QuotaMeasuredWindow,
  type QuotaUnavailableReason,
  type QuotaWindow,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import {
  floorQuotaPct,
  formatQuotaAccountLabel,
  formatQuotaResetLabel,
  formatQuotaUnavailableShortReason,
} from "../../quota/quota-labels.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import {
  formatQuotaAsOfLabel,
  isAgentQuotaStale,
  isSelfReportedQuota,
} from "./context-usage-format.ts";

const SECTION_CLASS = "flex flex-col gap-1.5 border-t border-border-subtle pt-3";
const ROW_BETWEEN_CLASS = "flex min-w-0 items-baseline justify-between gap-2";

function formatUnavailableQuotaText(locale: Locale, reason: QuotaUnavailableReason | null): LocalizedText {
  if (reason === "not_configured") return t(locale, "quota.provider_not_configured");
  if (reason !== null) {
    return t(locale, "quota.account_unavailable_with_reason", {
      reason: formatQuotaUnavailableShortReason(locale, reason),
    });
  }
  return t(locale, "quota.account_unavailable");
}

function StaticQuotaWindowRow(props: { readonly label: LocalizedText; readonly text: LocalizedText }): ReactElement {
  return (
    <div className="flex min-w-0 items-baseline justify-between gap-2 pt-1">
      <span className="shrink-0 text-caption text-text-secondary tabular-nums">{props.label}</span>
      <span className="text-compact font-medium text-text-muted">{props.text}</span>
    </div>
  );
}

function resolveNonMeasuredWindowText(locale: Locale, win: Exclude<QuotaWindow, QuotaMeasuredWindow>): LocalizedText {
  if (win.status === "unlimited") return t(locale, "quota.window_unlimited");
  if (win.status === "not_reported") return t(locale, "quota.window_not_reported");
  return formatUnavailableQuotaText(locale, win.reason);
}

function MeasuredQuotaWindowRow(props: {
  readonly locale: Locale;
  readonly label: LocalizedText;
  readonly window: QuotaMeasuredWindow;
  readonly referenceNowMs: number;
  readonly muted: boolean;
}): ReactElement {
  const { locale, label, window: win, referenceNowMs, muted } = props;
  const pct = floorQuotaPct(win.usedPct);
  const isHigh = !muted && classifyQuotaUsageLevel(win) !== "normal";
  const pctClass = muted ? "font-medium text-text-muted" : isHigh ? "font-semibold text-danger-fg" : "font-semibold text-text-primary";
  const barFillClass = muted ? "bg-border-strong" : isHigh ? "bg-danger-solid" : "bg-accent";
  return (
    <div className="flex flex-col gap-1 pt-1">
      <div className={ROW_BETWEEN_CLASS}>
        <span className="inline-flex shrink-0 items-center gap-1.5 text-caption text-text-secondary tabular-nums">
          {isHigh ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-danger-fg" /> : null}
          <span>{label}</span>
        </span>
        <span className="inline-flex min-w-0 items-baseline gap-2 text-compact tabular-nums">
          <span className={pctClass}>{t(locale, "quota.window_pct", { pct })}</span>
          {win.resetsAt !== null ? (
            <span className="truncate text-text-muted">{formatQuotaResetLabel(locale, win.resetsAt, referenceNowMs)}</span>
          ) : null}
        </span>
      </div>
      <div aria-hidden="true" className="h-1.5 w-full overflow-hidden rounded-full bg-bg-subtle">
        <div className={mergeClassNames("h-full rounded-full", barFillClass)} style={{ width: `${String(pct)}%` }} />
      </div>
    </div>
  );
}

function DetailQuotaWindowRow(props: {
  readonly locale: Locale;
  readonly label: LocalizedText;
  readonly window: QuotaWindow;
  readonly referenceNowMs: number;
  readonly isReset?: boolean;
  readonly muted?: boolean;
}): ReactElement {
  if (props.window.status !== "measured") {
    return <StaticQuotaWindowRow label={props.label} text={resolveNonMeasuredWindowText(props.locale, props.window)} />;
  }
  if (props.isReset === true) {
    return <StaticQuotaWindowRow label={props.label} text={t(props.locale, "quota.window_reset_awaiting_refresh")} />;
  }
  return (
    <MeasuredQuotaWindowRow
      locale={props.locale} label={props.label} window={props.window}
      referenceNowMs={props.referenceNowMs} muted={props.muted === true}
    />
  );
}

function AccountIdentityTags(props: { readonly locale: Locale; readonly quota: GetAgentQuotaOutput }): ReactElement {
  const { locale, quota } = props;
  const poolBadge =
    quota.poolKey === QUOTA_THIRD_PARTY_POOL_KEY
      ? t(locale, "quota.extra_pool_third_party")
      : quota.poolKey !== null
        ? t(locale, "quota.text_value", { value: quota.poolKey })
        : null;
  return (
    <span className="inline-flex min-w-0 items-center gap-1">
      <span className="max-w-(--size-account-tag-max-width) truncate rounded-md border border-border-subtle bg-bg-subtle px-1.5 py-0.5 font-latin text-compact font-medium text-text-secondary tabular-nums">
        {formatQuotaAccountLabel(locale, quota)}
      </span>
      {poolBadge !== null ? (
        <span className="shrink-0 rounded-md border border-border-subtle bg-bg-subtle px-1.5 py-0.5 text-micro text-text-secondary">
          {poolBadge}
        </span>
      ) : null}
    </span>
  );
}

function SelfReportedQuotaSection(props: {
  readonly locale: Locale;
  readonly sectionLabel: LocalizedText;
  readonly quota: GetAgentQuotaOutput;
  readonly referenceNowMs: number;
}): ReactElement {
  const { locale, sectionLabel, quota, referenceNowMs } = props;
  const stale = isAgentQuotaStale(quota, referenceNowMs);
  const asOf = formatQuotaAsOfLabel(locale, quota.dataUpdatedAt, referenceNowMs);
  const fiveHourWindow = quota.fiveHour ?? { status: "not_reported" as const };
  const sevenDayWindow = quota.sevenDay ?? { status: "not_reported" as const };
  const hasValidClock = Number.isFinite(referenceNowMs) && referenceNowMs > 0;
  return (
    <div className={SECTION_CLASS}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-2 gap-y-1">
        <span className="shrink-0 text-compact text-text-muted">{sectionLabel}</span>
        <span className="shrink-0 rounded-md border border-border-subtle bg-bg-subtle px-1.5 py-0.5 text-compact font-medium whitespace-nowrap text-text-secondary">
          {t(locale, "quota.source_self_reported")}
        </span>
      </div>
      {asOf !== null ? (
        <p className={mergeClassNames("m-0 text-compact leading-compact", stale ? "font-medium text-status-waiting-fg" : "text-text-muted")}>
          {stale ? t(locale, "quota.expired_as_of", { asOf }) : asOf}
        </p>
      ) : null}
      <DetailQuotaWindowRow locale={locale} label={t(locale, "quota.window_five_hour")} window={fiveHourWindow} referenceNowMs={referenceNowMs} isReset={hasValidClock && isQuotaWindowReset(fiveHourWindow, referenceNowMs)} muted={stale} />
      <DetailQuotaWindowRow locale={locale} label={t(locale, "quota.window_seven_day")} window={sevenDayWindow} referenceNowMs={referenceNowMs} isReset={hasValidClock && isQuotaWindowReset(sevenDayWindow, referenceNowMs)} muted={stale} />
    </div>
  );
}

export function DetailQuotaSection(props: {
  readonly locale: Locale;
  readonly quota: GetAgentQuotaOutput | null;
  readonly referenceNowMs: number;
}): ReactElement {
  const { locale, quota, referenceNowMs } = props;
  const sectionLabel = t(locale, "conversation.detail_account_quota");
  if (quota === null || quota.status === "unidentified") {
    return (
      <div className={SECTION_CLASS}>
        <div className={ROW_BETWEEN_CLASS}>
          <span className="shrink-0 text-compact text-text-muted">{sectionLabel}</span>
          <span className="text-caption font-medium text-text-muted">{t(locale, "quota.window_not_reported")}</span>
        </div>
      </div>
    );
  }
  if (quota.status === "unavailable") {
    const unavailableText = formatUnavailableQuotaText(locale, quota.unavailableReason);
    const hasAccountId = quota.slotNumber !== null || quota.accountId !== null;
    return (
      <div className={SECTION_CLASS}>
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="shrink-0 text-compact text-text-muted">{sectionLabel}</span>
          {hasAccountId ? <AccountIdentityTags locale={locale} quota={quota} /> : <span className="text-compact text-text-muted">{unavailableText}</span>}
        </div>
        {hasAccountId ? <p className="m-0 text-compact leading-compact text-text-muted">{unavailableText}</p> : null}
      </div>
    );
  }
  if (isSelfReportedQuota(quota)) {
    return <SelfReportedQuotaSection locale={locale} sectionLabel={sectionLabel} quota={quota} referenceNowMs={referenceNowMs} />;
  }
  return (
    <div className={SECTION_CLASS}>
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="shrink-0 text-compact text-text-muted">{sectionLabel}</span>
        <AccountIdentityTags locale={locale} quota={quota} />
      </div>
      <DetailQuotaWindowRow locale={locale} label={t(locale, "quota.window_five_hour")} window={quota.fiveHour ?? { status: "not_reported" }} referenceNowMs={referenceNowMs} />
      <DetailQuotaWindowRow locale={locale} label={t(locale, "quota.window_seven_day")} window={quota.sevenDay ?? { status: "not_reported" }} referenceNowMs={referenceNowMs} />
    </div>
  );
}
