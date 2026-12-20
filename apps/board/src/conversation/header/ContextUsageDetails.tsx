import type {
  AgentProvider,
  ContextUsageLevel,
  ConversationTelemetry,
  GetAgentQuotaOutput,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { DetailQuotaSection } from "./ContextQuotaSection.tsx";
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

export function ContextUsageDetails(props: ContextUsageDetailsProps): ReactElement {
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <DetailModelSection locale={props.locale} telemetry={props.telemetry} />
      <DetailContextSection locale={props.locale} provider={props.provider} telemetry={props.telemetry} />
      <DetailQuotaSection locale={props.locale} quota={props.quota} referenceNowMs={props.referenceNowMs} />
    </div>
  );
}
