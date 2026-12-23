import {
  QUOTA_THIRD_PARTY_POOL_KEY,
  classifyQuotaUsageLevel,
  isQuotaWindowReset,
  type AgentQuotaUnavailableReason,
  type GetAgentQuotaOutput,
  type QuotaMeasuredWindow,
  type QuotaWindow,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import {
  floorQuotaPct,
  formatQuotaAccountLabel,
  formatQuotaUnavailableShortReason,
} from "../../quota/quota-labels.ts";
import { QuotaResetText } from "../../quota/QuotaWindowCell.tsx";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import type { AgentQuotaFetchFailure } from "../session/use-agent-quota.ts";
import {
  formatQuotaAsOfLabel,
  isAgentQuotaStale,
  isSelfReportedQuota,
} from "./context-usage-format.ts";

const SECTION_CLASS = "flex flex-col gap-1.5 border-t border-border-subtle pt-3";
const ROW_BETWEEN_CLASS = "flex min-w-0 items-baseline justify-between gap-2";

function formatUnavailableQuotaText(locale: Locale, reason: AgentQuotaUnavailableReason | null): LocalizedText {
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
          <span className={mergeClassNames("shrink-0", pctClass)}>{t(locale, "quota.window_pct", { pct })}</span>
          {win.resetsAt !== null ? (
            <span className="flex min-w-0 flex-wrap justify-end gap-x-1 text-text-muted">
              <QuotaResetText locale={locale} window={win} referenceNowMs={referenceNowMs} />
            </span>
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
  readonly muted?: boolean;
}): ReactElement {
  if (props.window.status !== "measured") {
    return <StaticQuotaWindowRow label={props.label} text={resolveNonMeasuredWindowText(props.locale, props.window)} />;
  }
  if (isQuotaWindowReset(props.window, props.referenceNowMs)) {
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
      <DetailQuotaWindowRow locale={locale} label={t(locale, "quota.window_five_hour")} window={fiveHourWindow} referenceNowMs={referenceNowMs} muted={stale} />
      <DetailQuotaWindowRow locale={locale} label={t(locale, "quota.window_seven_day")} window={sevenDayWindow} referenceNowMs={referenceNowMs} muted={stale} />
    </div>
  );
}

const FETCH_FAILURE_KEYS = {
  backend_unreachable: "quota.agent_fetch_backend_unreachable",
  backend_error: "quota.agent_fetch_backend_error",
} as const satisfies Readonly<Record<AgentQuotaFetchFailure, `quota.agent_fetch_${string}`>>;

/** No quota data yet: still loading, or the last fetch failed. */
function formatPendingQuotaText(locale: Locale, failure: AgentQuotaFetchFailure | null): LocalizedText {
  if (failure === null) return t(locale, "quota.loading");
  return t(locale, "quota.account_unavailable_with_reason", { reason: t(locale, FETCH_FAILURE_KEYS[failure]) });
}

function PlainQuotaSection(props: { readonly sectionLabel: LocalizedText; readonly text: LocalizedText }): ReactElement {
  return (
    <div className={SECTION_CLASS}>
      <div className={ROW_BETWEEN_CLASS}>
        <span className="shrink-0 text-compact text-text-muted">{props.sectionLabel}</span>
        <span className="min-w-0 text-right text-compact text-text-muted">{props.text}</span>
      </div>
    </div>
  );
}

export function DetailQuotaSection(props: {
  readonly locale: Locale;
  readonly quota: GetAgentQuotaOutput | null;
  readonly fetchFailure?: AgentQuotaFetchFailure | null;
  readonly referenceNowMs: number;
}): ReactElement {
  const { locale, quota, referenceNowMs } = props;
  const sectionLabel = t(locale, "conversation.detail_account_quota");
  if (quota === null) return <PlainQuotaSection sectionLabel={sectionLabel} text={formatPendingQuotaText(locale, props.fetchFailure ?? null)} />;
  if (quota.status === "not_reported") return <PlainQuotaSection sectionLabel={sectionLabel} text={t(locale, "quota.agent_not_reported")} />;
  if (quota.status === "unavailable") {
    const unavailableText = formatUnavailableQuotaText(locale, quota.unavailableReason);
    if (quota.slotNumber === null && quota.accountId === null) return <PlainQuotaSection sectionLabel={sectionLabel} text={unavailableText} />;
    return (
      <div className={SECTION_CLASS}>
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="shrink-0 text-compact text-text-muted">{sectionLabel}</span>
          <AccountIdentityTags locale={locale} quota={quota} />
        </div>
        <p className="m-0 text-compact leading-compact text-text-muted">{unavailableText}</p>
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
