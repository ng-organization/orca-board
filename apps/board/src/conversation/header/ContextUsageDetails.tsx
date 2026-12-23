import type {
  AgentProvider,
  ContextUsageLevel,
  ConversationTelemetry,
  GetAgentQuotaOutput,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { formatUnknownReason } from "../session/unknown-reason-labels.ts";
import type { AgentQuotaFetchFailure } from "../session/use-agent-quota.ts";
import { DetailQuotaSection } from "./ContextQuotaSection.tsx";
import {
  formatContextUnreportedHint,
  formatReasoningEffortLabel,
  resolveContextUsageDisplay,
  type ResolvedContextUsageDisplay,
} from "./context-usage-format.ts";

export interface ContextUsageDetailsProps {
  readonly locale: Locale;
  readonly provider: AgentProvider | null;
  readonly telemetry: ConversationTelemetry | null;
  readonly quota: GetAgentQuotaOutput | null;
  readonly quotaFetchFailure?: AgentQuotaFetchFailure | null | undefined;
  readonly referenceNowMs: number;
}

const SECTION_CLASS = "flex flex-col gap-1.5 border-t border-border-subtle pt-3 first:border-t-0 first:pt-0";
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

function DetailMissingRow(props: {
  readonly label: LocalizedText;
  readonly value: LocalizedText;
  readonly hint: LocalizedText | null;
}): ReactElement {
  return (
    <>
      <div className={ROW_BETWEEN_CLASS}>
        <span className="shrink-0 text-compact text-text-muted">{props.label}</span>
        <span className="text-caption font-medium text-text-muted">{props.value}</span>
      </div>
      {props.hint !== null ? <p className="m-0 text-compact leading-compact text-text-muted">{props.hint}</p> : null}
    </>
  );
}

function describeMissingUsage(
  locale: Locale,
  provider: AgentProvider | null,
  display: Exclude<ResolvedContextUsageDisplay, { readonly kind: "reported" }>,
): { readonly value: LocalizedText; readonly hint: LocalizedText | null } {
  switch (display.kind) {
    case "unknown": return { value: t(locale, "quota.account_unavailable"), hint: formatUnknownReason(locale, display.reason) };
    case "no_reply_yet": return { value: t(locale, "conversation.detail_context_no_reply_yet"), hint: null };
    case "unreported": return { value: t(locale, "quota.window_not_reported"), hint: formatContextUnreportedHint(locale, provider) };
  }
}

function DetailModelSection(props: {
  readonly locale: Locale;
  readonly telemetry: ConversationTelemetry | null;
}): ReactElement | null {
  const { locale, telemetry } = props;
  const modelName = telemetry?.modelFullName ?? telemetry?.modelShortName ?? null;
  const modelId = telemetry?.modelId ?? null;
  const effort = modelName !== null ? (telemetry?.effort ?? null) : null;
  if (modelName === null) {
    const reason = telemetry?.modelUnknownReason;
    if (reason === undefined) return null;
    return (
      <div className="flex flex-col gap-1.5">
        <DetailMissingRow
          label={t(locale, "conversation.detail_model")} value={t(locale, "quota.account_unavailable")}
          hint={formatUnknownReason(locale, reason)}
        />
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
  const display = resolveContextUsageDisplay(telemetry?.contextUsage, telemetry?.contextUsageMissing);
  if (display.kind !== "reported") {
    return (
      <div className={SECTION_CLASS}>
        <DetailMissingRow label={t(locale, "conversation.detail_context")} {...describeMissingUsage(locale, provider, display)} />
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

export function ContextUsageDetails(props: ContextUsageDetailsProps): ReactElement {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <DetailModelSection locale={props.locale} telemetry={props.telemetry} />
      <DetailContextSection locale={props.locale} provider={props.provider} telemetry={props.telemetry} />
      <DetailQuotaSection
        locale={props.locale} quota={props.quota} fetchFailure={props.quotaFetchFailure ?? null}
        referenceNowMs={props.referenceNowMs}
      />
    </div>
  );
}
