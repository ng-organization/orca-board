import type { AgentAnomaly, AgentStatus, AgentSummary } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import {
  formatAnomalyLabel,
  resolveAnomalyBadgeColorClass,
  resolveRowWaitingText,
} from "../../agents/state/activity-waiting.ts";
import {
  formatAgentStatusLabel,
  formatNonWaitingAgentStatusLabel,
} from "../../agents/state/labels.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import {
  StatusDotIcon,
  resolveAgentDotKind,
  type SidebarStatusDotKind,
} from "../../terminals/tree/TerminalTreeParts.tsx";

function resolveStatusTextColorClass(
  status: AgentStatus,
  isDisconnected: boolean,
): string {
  if (isDisconnected) return "text-text-muted";
  switch (status) {
    case "working":
      return "text-status-working-fg";
    case "waiting":
      return "text-status-waiting-fg";
    case "new_reply":
      return "text-status-reply-fg";
    case "error":
      return "text-status-error-fg";
    case "idle":
      return "text-status-done-fg";
    case "unreported":
      return "text-status-unreported-fg";
  }
}

function resolveStatusDotColorClass(
  kind: SidebarStatusDotKind,
  isDisconnected: boolean,
): string {
  if (isDisconnected) return "text-text-muted";
  switch (kind) {
    case "waiting":
      return "text-status-waiting-fg";
    case "error":
      return "text-status-error-fg";
    case "working":
      return "text-status-working-fg";
    case "unseen":
      return "text-status-reply-fg";
    case "seen":
      return "text-status-done-fg";
    case "unreported":
      return "text-status-unreported-fg";
  }
}

function resolveVisibleHeaderStatusLabel(
  locale: Locale,
  agent: AgentSummary,
): LocalizedText {
  if (agent.status === "waiting") return t(locale, "board.status_waiting");
  return formatNonWaitingAgentStatusLabel(locale, agent.status);
}

export function HeaderStatusGroup(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly isDisconnected: boolean;
  readonly dotPaused?: boolean;
}): ReactElement {
  const { locale, agent, isDisconnected, dotPaused = false } = props;
  const fullStatusLabel = formatAgentStatusLabel(locale, agent);
  const visibleStatusLabel = resolveVisibleHeaderStatusLabel(locale, agent);
  const dotKind = resolveAgentDotKind(agent.status);
  const dotColorClass = resolveStatusDotColorClass(dotKind, isDisconnected);
  const statusTextColorClass = resolveStatusTextColorClass(
    agent.status,
    isDisconnected,
  );
  return (
    <span
      role="group"
      aria-label={fullStatusLabel}
      title={fullStatusLabel}
      className={mergeClassNames(
        "inline-flex shrink-0 items-center gap-0.5 lg:gap-1",
        statusTextColorClass,
      )}
    >
      <span
        aria-hidden="true"
        className={mergeClassNames(
          "inline-flex size-3 shrink-0 items-center justify-center",
          dotColorClass,
        )}
      >
        <StatusDotIcon kind={dotKind} paused={dotPaused} className="size-3 shrink-0" />
      </span>
      <span>{visibleStatusLabel}</span>
    </span>
  );
}

export interface ResolvedHeaderReplacementMeta {
  readonly visibleLabel: LocalizedText;
  readonly fullLabel: LocalizedText;
  readonly anomalyKind: AgentAnomaly["kind"] | undefined;
  readonly colorClass: string;
}

export function resolveHeaderWaitingOrAnomaly(
  locale: Locale,
  agent: AgentSummary,
  anomaly: AgentAnomaly | null,
  isDisconnected: boolean,
  referenceNowMs: number | undefined,
): ResolvedHeaderReplacementMeta | null {
  if (agent.status === "waiting") return null;
  const nowMs = referenceNowMs ?? 0;
  const colorClass = isDisconnected
    ? "bg-bg-subtle text-text-muted"
    : anomaly !== null
      ? mergeClassNames("font-semibold", resolveAnomalyBadgeColorClass(anomaly))
      : "bg-bg-raised text-text-secondary";
  if (anomaly !== null) {
    const label = formatAnomalyLabel(locale, agent, anomaly, nowMs);
    return {
      visibleLabel: label,
      fullLabel: label,
      anomalyKind: anomaly.kind,
      colorClass,
    };
  }
  const waitingOn = agent.waitingOn ?? null;
  if (waitingOn !== null && waitingOn.kind === "children") {
    const shortLabel = t(locale, "board.waiting_children", { count: waitingOn.count });
    const fullLabel = resolveRowWaitingText(locale, agent, null, nowMs) ?? shortLabel;
    return {
      visibleLabel: shortLabel,
      fullLabel,
      anomalyKind: undefined,
      colorClass,
    };
  }
  const waitingLabel = resolveRowWaitingText(locale, agent, null, nowMs);
  if (waitingLabel === null) return null;
  return {
    visibleLabel: waitingLabel,
    fullLabel: waitingLabel,
    anomalyKind: undefined,
    colorClass,
  };
}

export function HeaderWaitingOrAnomalyMeta(props: {
  readonly meta: ResolvedHeaderReplacementMeta;
}): ReactElement {
  const { meta } = props;
  return (
    <span
      role="group"
      aria-label={meta.fullLabel}
      data-testid="conversation-header-waiting-or-anomaly"
      data-agent-anomaly={meta.anomalyKind}
      title={meta.fullLabel}
      className={mergeClassNames(
        "inline-flex max-w-full shrink-0 items-center rounded-sm px-1.5 py-0 text-compact leading-tight whitespace-nowrap",
        meta.colorClass,
      )}
    >
      {meta.visibleLabel}
    </span>
  );
}
