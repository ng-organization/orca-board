import type { AgentAnomaly, AgentStatus, AgentSummary } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import {
  formatAnomalyLabel,
  resolveAnomalyTone,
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

function resolveReplacementTextColorClass(
  anomaly: AgentAnomaly | null,
  isDisconnected: boolean,
): string {
  if (isDisconnected) return "text-text-muted";
  if (anomaly === null) return "text-text-secondary";
  switch (resolveAnomalyTone(anomaly)) {
    case "danger":
      return "font-semibold text-danger-fg";
    case "waiting":
      return "font-semibold text-status-waiting-fg";
    case "muted":
      return "font-semibold text-text-muted";
  }
}

export interface ResolvedHeaderReplacementMeta {
  readonly visibleLabel: LocalizedText;
  readonly fullLabel: LocalizedText;
  readonly anomalyKind: AgentAnomaly["kind"] | undefined;
  readonly textColorClass: string;
  readonly dotKind: SidebarStatusDotKind;
  readonly dotColorClass: string;
  readonly dotPaused: boolean;
}

function prependStatusToAccessibleLabel(
  locale: Locale,
  agent: AgentSummary,
  label: LocalizedText,
): LocalizedText {
  if (agent.status !== "error" && agent.status !== "new_reply") return label;
  return t(locale, "board.sidebar_title", {
    family: formatNonWaitingAgentStatusLabel(locale, agent.status),
    status: label,
  });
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
  const dotKind = resolveAgentDotKind(agent.status);
  const base = {
    textColorClass: resolveReplacementTextColorClass(anomaly, isDisconnected),
    dotKind,
    dotColorClass: resolveStatusDotColorClass(dotKind, isDisconnected),
    dotPaused: anomaly !== null,
  };
  if (anomaly !== null) {
    const label = formatAnomalyLabel(locale, agent, anomaly, nowMs);
    return {
      ...base,
      visibleLabel: label,
      fullLabel: prependStatusToAccessibleLabel(locale, agent, label),
      anomalyKind: anomaly.kind,
    };
  }
  const waitingOn = agent.waitingOn ?? null;
  if (waitingOn !== null && waitingOn.kind === "children") {
    const shortLabel = t(locale, "board.waiting_children", { count: waitingOn.count });
    const fullLabel = resolveRowWaitingText(locale, agent, null, nowMs) ?? shortLabel;
    return {
      ...base,
      visibleLabel: shortLabel,
      fullLabel: prependStatusToAccessibleLabel(locale, agent, fullLabel),
      anomalyKind: undefined,
    };
  }
  const waitingLabel = resolveRowWaitingText(locale, agent, null, nowMs);
  if (waitingLabel === null) return null;
  return {
    ...base,
    visibleLabel: waitingLabel,
    fullLabel: prependStatusToAccessibleLabel(locale, agent, waitingLabel),
    anomalyKind: undefined,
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
      title={meta.fullLabel}
      className="inline-flex min-w-0 max-w-full items-center gap-0.5 overflow-hidden lg:gap-1"
    >
      <span
        aria-hidden="true"
        className={mergeClassNames(
          "inline-flex size-3 shrink-0 items-center justify-center",
          meta.dotColorClass,
        )}
      >
        <StatusDotIcon kind={meta.dotKind} paused={meta.dotPaused} className="size-3 shrink-0" />
      </span>
      <span
        data-testid="conversation-header-waiting-or-anomaly"
        data-agent-anomaly={meta.anomalyKind}
        className={mergeClassNames(
          "min-w-0 truncate text-compact leading-tight whitespace-nowrap lg:text-caption",
          meta.textColorClass,
        )}
      >
        {meta.visibleLabel}
      </span>
    </span>
  );
}
