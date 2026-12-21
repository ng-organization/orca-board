import type { AgentStatus, AgentSummary } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import {
  formatAnomalyLabel,
  isSevereAnomaly,
  resolveEffectiveAnomaly,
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
}): ReactElement {
  const { locale, agent, isDisconnected } = props;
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
        <StatusDotIcon kind={dotKind} className="size-3 shrink-0" />
      </span>
      <span>{visibleStatusLabel}</span>
    </span>
  );
}

export function HeaderWaitingOrAnomalyMeta(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly isDisconnected: boolean;
  readonly referenceNowMs: number | undefined;
  readonly stallMinutes: number;
  readonly separatorClassName: string;
}): ReactElement | null {
  const {
    locale,
    agent,
    isDisconnected,
    referenceNowMs,
    stallMinutes,
    separatorClassName,
  } = props;
  const anomaly = resolveEffectiveAnomaly(agent, referenceNowMs, stallMinutes);
  const nowMs = referenceNowMs ?? 0;
  const label =
    anomaly !== null
      ? formatAnomalyLabel(locale, agent, anomaly, nowMs)
      : resolveRowWaitingText(locale, agent, null, nowMs);
  if (label === null) return null;
  const colorClass = isDisconnected
    ? "text-text-muted"
    : anomaly !== null && isSevereAnomaly(anomaly)
      ? "font-semibold text-danger-fg"
      : anomaly !== null
        ? "font-semibold text-status-waiting-fg"
        : "text-text-secondary";
  return (
    <>
      <span className={separatorClassName}>
        {t(locale, "conversation.header_meta_separator")}
      </span>
      <span
        data-testid="conversation-header-waiting-or-anomaly"
        data-agent-anomaly={anomaly?.kind}
        title={label}
        className={mergeClassNames("min-w-0 shrink truncate", colorClass)}
      >
        {label}
      </span>
    </>
  );
}
