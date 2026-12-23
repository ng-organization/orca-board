import type { AgentAnomaly, AgentSummary } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { formatAnomalyLabel, resolveAnomalyBadgeColorClass } from "../state/activity-waiting.ts";

export function AnomalyBadge(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly anomaly: AgentAnomaly;
  readonly referenceNowMs: number;
  /** Given where the badge may be cut off; the full label then also goes into its tooltip. */
  readonly className?: string;
}): ReactElement {
  const label = formatAnomalyLabel(props.locale, props.agent, props.anomaly, props.referenceNowMs);
  return (
    <span
      className={mergeClassNames(
        "agent-anomaly-badge inline-flex shrink-0 items-center rounded-sm px-1 py-0 text-compact leading-none font-semibold whitespace-nowrap",
        resolveAnomalyBadgeColorClass(props.anomaly),
        props.className,
      )}
      title={props.className !== undefined ? label : undefined}
    >
      {label}
    </span>
  );
}
