import {
  QUOTA_THIRD_PARTY_POOL_KEY,
  classifyQuotaUsageLevel,
  type AgentProvider,
  type ContextUsageLevel,
  type ConversationTelemetry,
  type GetAgentQuotaOutput,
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
  formatContextUnreportedHint,
  formatReasoningEffortLabel,
  resolveContextUsageDisplay,
} from "./context-usage-format.ts";

export interface ContextUsageDetailsProps {
  readonly locale: Locale;
  readonly provider: AgentProvider | null;
  readonly telemetry: ConversationTelemetry | null;
  readonly quota: GetAgentQuotaOutput | null;
  readonly referenceNowMs: number;
}

const SECTION_CLASS = "flex flex-col gap-1.5 border-t border-border-subtle pt-3";
const ROW_BETWEEN_CLASS = "flex min-w-0 items-baseline justify-between gap-2";

function resolveContextPctTextClass(level: ContextUsageLevel): string {
  switch (level) {
    case "critical": return "font-semibold text-danger-fg";
    case "warning": return "font-semibold text-status-waiting-fg";
    case "normal": return "font-semibold text-text-primary";
  }
}

function resolveContextBarFillClass(level: ContextUsageLevel): string {
  switch (level) {
    case "critical": return "bg-danger-solid";
    case "warning": return "bg-status-waiting-fg";
    case "normal": return "bg-accent";
  }
}

function formatUnavailableQuotaText(locale: Locale, reason: QuotaUnavailableReason | null): LocalizedText {
  if (reason === "not_configured") return t(locale, "quota.provider_not_configured");
  if (reason !== null) {
    return t(locale, "quota.account_unavailable_with_reason", {
      reason: formatQuotaUnavailableShortReason(locale, reason),
    });
  }
  return t(locale, "quota.account_unavailable");
}

function DetailModelSection(props: {
  readonly locale: Locale;
  readonly telemetry: ConversationTelemetry | null;
}): ReactElement {
  const { locale, telemetry } = props;
  const modelName = telemetry?.modelFullName ?? telemetry?.modelShortName ?? null;
  const modelId = telemetry?.modelId ?? null;
  const effort = modelName !== null ? (telemetry?.effort ?? null) : null;
  if (modelName === null) {
    return (
      <div className="flex flex-col gap-1.5">
        <div className={ROW_BETWEEN_CLASS}>
          <span className="shrink-0 text-compact text-text-muted">{t(locale, "conversation.detail_model")}</span>
          <span className="text-caption font-medium text-text-muted">{t(locale, "quota.window_not_reported")}</span>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="shrink-0 text-compact text-text-muted">{t(locale, "conversation.detail_model")}</span>
        {effort !== null ? (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border-subtle bg-bg-subtle px-2 py-0.5 text-compact leading-compact text-text-secondary">
            <span>{t(locale, "conversation.effort_label")}</span>
            <span className="font-latin text-tree-guide">{t(locale, "conversation.header_meta_separator")}</span>
            <strong className="font-semibold text-text-primary">{formatReasoningEffortLabel(locale, effort)}</strong>
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="min-w-0 truncate text-subhead leading-compact font-semibold text-text-primary">
          {t(locale, "conversation.raw_text", { text: modelName })}
        </div>
        {modelId !== null && modelId !== modelName ? (
          <div className="min-w-0 truncate font-mono text-compact leading-tight text-text-muted">
            {t(locale, "conversation.raw_text", { text: modelId })}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function DetailContextSection(props: {
  readonly locale: Locale;
  readonly provider: AgentProvider | null;
  readonly telemetry: ConversationTelemetry | null;
}): ReactElement {
  const { locale, provider, telemetry } = props;
  const display = resolveContextUsageDisplay(telemetry?.contextUsage);
  if (display.kind === "unreported") {
    return (
      <div className={SECTION_CLASS}>
        <div className={ROW_BETWEEN_CLASS}>
          <span className="shrink-0 text-compact text-text-muted">{t(locale, "conversation.detail_context")}</span>
          <span className="text-caption font-medium text-text-muted">{t(locale, "quota.window_not_reported")}</span>
        </div>
        <p className="m-0 text-compact leading-compact text-text-muted">{formatContextUnreportedHint(locale, provider)}</p>
      </div>
    );
  }
  return (
    <div className={SECTION_CLASS}>
      <div className={ROW_BETWEEN_CLASS}>
        <span className="shrink-0 text-compact text-text-muted">{t(locale, "conversation.detail_context")}</span>
        <span className="inline-flex items-baseline gap-1.5 text-caption text-text-secondary tabular-nums">
          <span>{t(locale, "conversation.detail_context_ratio", { used: display.usedText, limit: display.limitText })}</span>
          <span className="font-latin text-tree-guide">{t(locale, "conversation.header_meta_separator")}</span>
          <span className={resolveContextPctTextClass(display.level)}>
            {t(locale, "quota.window_pct", { pct: display.displayPct })}
          </span>
        </span>
      </div>
      <div aria-hidden="true" className="h-1.5 w-full overflow-hidden rounded-full bg-bg-subtle">
        <div
          className={mergeClassNames("h-full rounded-full", resolveContextBarFillClass(display.level))}
          style={{ width: `${String(display.displayPct)}%` }}
        />
      </div>
    </div>
  );
}

function DetailQuotaWindowRow(props: {
  readonly locale: Locale;
  readonly label: LocalizedText;
  readonly window: QuotaWindow;
  readonly referenceNowMs: number;
}): ReactElement {
  const { locale, label, window: win, referenceNowMs } = props;
  if (win.status !== "measured") {
    const fallbackText =
      win.status === "unlimited"
        ? t(locale, "quota.window_unlimited")
        : win.status === "not_reported"
          ? t(locale, "quota.window_not_reported")
          : formatUnavailableQuotaText(locale, win.reason);
    return (
      <div className="flex min-w-0 items-baseline justify-between gap-2 pt-1">
        <span className="text-caption text-text-secondary tabular-nums">{label}</span>
        <span className="text-compact font-medium text-text-muted">{fallbackText}</span>
      </div>
    );
  }
  const pct = floorQuotaPct(win.usedPct);
  const isHigh = classifyQuotaUsageLevel(win) !== "normal";
  return (
    <div className="flex flex-col gap-1 pt-1">
      <div className={ROW_BETWEEN_CLASS}>
        <span className="inline-flex items-center gap-1.5 text-caption text-text-secondary tabular-nums">
          {isHigh ? <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-danger-fg" /> : null}
          <span>{label}</span>
        </span>
        <span className="inline-flex min-w-0 items-baseline gap-2 text-compact tabular-nums">
          <span className={isHigh ? "font-semibold text-danger-fg" : "font-semibold text-text-primary"}>
            {t(locale, "quota.window_pct", { pct })}
          </span>
          {win.resetsAt !== null ? (
            <span className="truncate text-text-muted">{formatQuotaResetLabel(locale, win.resetsAt, referenceNowMs)}</span>
          ) : null}
        </span>
      </div>
      <div aria-hidden="true" className="h-1.5 w-full overflow-hidden rounded-full bg-bg-subtle">
        <div
          className={mergeClassNames("h-full rounded-full", isHigh ? "bg-danger-solid" : "bg-accent")}
          style={{ width: `${String(pct)}%` }}
        />
      </div>
    </div>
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

function DetailQuotaSection(props: {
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
          {hasAccountId ? <AccountIdentityTags locale={locale} quota={quota} /> : (
            <span className="text-compact text-text-muted">{unavailableText}</span>
          )}
        </div>
        {hasAccountId ? <p className="m-0 text-compact leading-compact text-text-muted">{unavailableText}</p> : null}
      </div>
    );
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

export function ContextUsageDetails(props: ContextUsageDetailsProps): ReactElement {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <DetailModelSection locale={props.locale} telemetry={props.telemetry} />
      <DetailContextSection locale={props.locale} provider={props.provider} telemetry={props.telemetry} />
      <DetailQuotaSection locale={props.locale} quota={props.quota} referenceNowMs={props.referenceNowMs} />
    </div>
  );
}
