// One conversation on a phone (narrower than 768px): exactly two lines, 44px high.
// Line 1: status dot, name. Line 2: provider icon, role, machine, marks, what it waits for or does, last activity.
import { LOCAL_MACHINE_CODE, isAgentMachineReachable, type AgentAnomaly, type AgentSummary } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { formatRelativeActivity } from "../../shared/store/duration.ts";
import {
  focusEnclosingTreeItem, resolveAgentDotKind, SidebarStatusDot, TerminalFamilyIcon, TreeGuides, type TreeGuide,
} from "../../terminals/tree/TerminalTreeParts.tsx";
import { resolveRowWaitingText } from "../state/activity-waiting.ts";
import type { AgentRowText } from "../state/labels.ts";
import { AnomalyBadge, getRowActivityText } from "./AgentRowParts.tsx";

const ROLE_SEPARATOR = "：";
const ICON_SLOT_CLASS = "mr-1.5 flex w-5 shrink-0 justify-center";

/** The name without its leading role: line 2 already says it. `hideRoleTag` means the name does start with that role. */
function nameWithoutRole(displayName: string, labels: AgentRowText["rowLabels"]): string {
  if (!labels.hideRoleTag) return displayName;
  const ownPrefix = `${labels.roleLabel ?? ""}${ROLE_SEPARATOR}`;
  const prefixLength = displayName.startsWith(ownPrefix) ? ownPrefix.length : displayName.indexOf(ROLE_SEPARATOR) + 1;
  const rest = displayName.slice(prefixLength).trim();
  return rest.length > 0 ? rest : displayName;
}

function MachineMarks(props: { readonly locale: Locale; readonly agent: AgentSummary }): ReactElement {
  const { locale, agent } = props;
  const reachable = isAgentMachineReachable(agent);
  const label = agent.machineCode !== LOCAL_MACHINE_CODE && agent.machineLabel !== null
    ? t(locale, "board.machine_label", { label: agent.machineLabel })
    : null;
  return (
    <>
      {label !== null ? (
        <span className={mergeClassNames("machine-tag max-w-24 min-w-6 shrink-100 truncate", !reachable && "machine-tag--offline")} title={label}>
          {label}
        </span>
      ) : null}
      {!reachable ? (
        <span className="machine-unreachable-tag min-w-6 shrink truncate" title={t(locale, "board.machine_unreachable")}>
          {t(locale, "board.machine_unreachable")}
        </span>
      ) : null}
    </>
  );
}

function detailColorClass(status: AgentSummary["status"]): string {
  if (status === "waiting") return "text-status-waiting-fg";
  return status === "error" ? "text-status-error-fg" : "text-text-secondary";
}

interface PhoneAgentRowProps {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly text: AgentRowText;
  readonly guides: readonly TreeGuide[];
  readonly anomaly: AgentAnomaly | null;
  readonly referenceNowMs: number;
  readonly isSelected: boolean;
  /** Id of line 2 after the role: describes the row to screen readers in full even where the screen cuts it off. The row's name already says the role. */
  readonly detailId: string;
  readonly onFocusRow: (() => void) | undefined;
  readonly onSelectAgent: (agent: AgentSummary) => void;
}

function PhoneDetailLine(props: PhoneAgentRowProps): ReactElement {
  const { locale, agent, anomaly, referenceNowMs } = props;
  const { roleLabel } = props.text.rowLabels;
  const detail = resolveRowWaitingText(locale, agent, anomaly, referenceNowMs) ?? getRowActivityText(locale, agent);
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden text-caption leading-tight" title={detail ?? undefined}>
      {roleLabel !== null ? (
        <span className="max-w-24 shrink-0 truncate text-accent" data-label-key="role" title={t(locale, "board.terminal_role_aria", { value: roleLabel })}>
          {t(locale, "board.terminal_role_tag", { value: roleLabel })}
        </span>
      ) : null}
      <span id={props.detailId} className="flex min-w-0 flex-1 items-center gap-1">
        <MachineMarks locale={locale} agent={agent} />
        {anomaly !== null ? (
          <AnomalyBadge locale={locale} agent={agent} anomaly={anomaly} referenceNowMs={referenceNowMs} className="block min-w-6 shrink truncate py-0.5" />
        ) : null}
        {agent.status === "unreported" ? (
          <span className="agent-unreported-hint min-w-6 shrink truncate text-status-waiting-fg" title={t(locale, "board.unreported_hint")}>
            {t(locale, "board.unreported_hint")}
          </span>
        ) : null}
        {detail !== null ? <span className={mergeClassNames("min-w-0 flex-1 truncate", detailColorClass(agent.status))}>{detail}</span> : null}
        <span className={mergeClassNames("ml-auto shrink-0 whitespace-nowrap tabular-nums", props.isSelected ? "text-text-secondary" : "text-text-muted")}>
          {formatRelativeActivity(locale, agent.lastActivityAt ?? agent.statusSince, referenceNowMs)}
        </span>
      </span>
    </span>
  );
}

export function PhoneAgentRow(props: PhoneAgentRowProps): ReactElement {
  const { locale, agent, text } = props;
  const isPinned = agent.pinnedAt !== undefined;
  return (
    <div className={mergeClassNames("agent-row-container relative flex h-11 min-w-0 items-stretch", isPinned && "agent-row-container--pinned")}>
      {agent.status === "waiting" ? (
        <span className="pointer-events-none absolute inset-0 rounded-lg" data-testid={`agent-waiting-mark-${agent.id}`} aria-hidden="true" />
      ) : null}
      <button
        type="button" tabIndex={-1}
        className="agent-row agent-row--actionable flex min-w-0 flex-1 cursor-pointer appearance-none items-stretch border-0 bg-transparent px-2 py-0 text-left font-sans text-text-primary focus-visible:outline-none"
        data-testid={`agent-open-${agent.id}`} title={text.rowTitle} aria-label={text.openAriaLabel} aria-describedby={props.detailId}
        onClick={(e) => { props.onFocusRow?.(); focusEnclosingTreeItem(e.currentTarget); props.onSelectAgent(agent); }}
      >
        <TreeGuides guides={props.guides} />
        <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
          <span className="flex min-w-0 items-center">
            <span className={ICON_SLOT_CLASS}><SidebarStatusDot locale={locale} kind={resolveAgentDotKind(agent.status)} name={text.displayName} /></span>
            <span className="min-w-0 truncate text-agent leading-tight font-medium" title={t(locale, "board.agent_name", { name: text.displayName })}>
              {t(locale, "board.agent_name", { name: nameWithoutRole(text.displayName, text.rowLabels) })}
            </span>
            {isPinned ? <span data-pin-icon="true" aria-hidden="true" className="terminal-pin-icon ml-1 shrink-0 text-accent" /> : null}
          </span>
          <span className="flex min-w-0 items-center">
            <span className={ICON_SLOT_CLASS}><TerminalFamilyIcon family={agent.provider} /></span>
            <PhoneDetailLine {...props} />
          </span>
        </span>
      </button>
    </div>
  );
}
