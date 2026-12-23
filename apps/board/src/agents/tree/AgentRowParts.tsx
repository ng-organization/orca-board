import type { AgentAnomaly, AgentSummary } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { formatAnomalyLabel, isSevereAnomaly } from "../state/activity-waiting.ts";

export function getRowActivityText(locale: Locale, agent: AgentSummary): LocalizedText | null {
  return agent.activity !== null && agent.activity.length > 0
    ? t(locale, "board.agent_activity", { activity: agent.activity })
    : null;
}

export function AnomalyBadge(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly anomaly: AgentAnomaly;
  readonly referenceNowMs: number;
  /** Given where the badge may be cut off; the full label then also goes into its tooltip. */
  readonly className?: string;
}): ReactElement {
  const badgeClass = isSevereAnomaly(props.anomaly)
    ? "bg-status-error-bg text-danger-fg ring-danger-border"
    : "bg-warning-badge-bg text-status-waiting-fg ring-warning-border";
  const label = formatAnomalyLabel(props.locale, props.agent, props.anomaly, props.referenceNowMs);
  return (
    <span
      className={mergeClassNames(
        "agent-anomaly-badge inline-flex shrink-0 items-center rounded-sm px-1 py-0 text-compact leading-none font-semibold whitespace-nowrap ring-1 ring-inset",
        badgeClass,
        props.className,
      )}
      title={props.className !== undefined ? label : undefined}
    >
      {label}
    </span>
  );
}
