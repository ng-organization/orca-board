import { LOCAL_MACHINE_CODE, isAgentMachineReachable, type AgentAnomaly, type AgentSummary } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { memo, useRef, type KeyboardEvent, type ReactElement } from "react";
import { RenamableAgentRowBody, useAgentRowRename } from "../../conversation/rename/AgentRowRename.tsx";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { formatRelativeActivity } from "../../shared/store/duration.ts";
import {
  resolveAgentDotKind,
  TerminalLabelTags,
  type TreeGuide,
} from "../../terminals/tree/TerminalTreeParts.tsx";
import {
  DEFAULT_STALL_MINUTES,
  formatAnomalyLabel,
  isSevereAnomaly,
  resolveEffectiveAnomaly,
  resolveRowWaitingText,
} from "../state/activity-waiting.ts";
import { resolveAgentRowText } from "../state/labels.ts";

export interface AgentRowProps {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly isSidebar: boolean;
  readonly depth?: number;
  readonly guides?: readonly TreeGuide[];
  readonly suppressGroupLabel?: boolean;
  readonly referenceNowMs: number;
  readonly stallMinutes?: number;
  readonly isSelected: boolean;
  readonly tabIndex?: number;
  readonly onFocusRow?: () => void;
  readonly onKeyDownRow?: (event: KeyboardEvent<HTMLLIElement>) => void;
  readonly onSelectAgent: (agent: AgentSummary) => void;
  readonly onMarkReadAgent: (agent: AgentSummary) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onTogglePin?: (terminalId: AgentSummary["terminalId"], nextPinned: boolean) => void;
}

function getRowActivityText(locale: Locale, agent: AgentSummary): LocalizedText | null {
  return agent.activity !== null && agent.activity.length > 0
    ? t(locale, "board.agent_activity", { activity: agent.activity })
    : null;
}

function resolveAgentRowClassName(
  isSelected: boolean,
  isWaiting: boolean,
  anomaly: AgentAnomaly | null,
): string {
  const anomalyBorder =
    anomaly !== null
      ? isSevereAnomaly(anomaly)
        ? "border border-danger-border"
        : "border border-border-waiting"
      : "";
  const surfaceClass = isSelected
    ? mergeClassNames("agent-row-item--selected bg-bg-selected", anomalyBorder)
    : anomaly !== null
      ? isSevereAnomaly(anomaly)
        ? "agent-row-item--anomaly border border-danger-border bg-danger-bg hover:bg-danger-bg"
        : "agent-row-item--anomaly border border-border-waiting bg-status-waiting-bg hover:bg-status-waiting-bg"
      : isWaiting
        ? "agent-row-item--waiting bg-status-waiting-bg hover:bg-bg-hover"
        : "bg-transparent hover:bg-bg-hover";
  return mergeClassNames(
    "agent-row-item group relative min-w-0 list-none rounded-lg transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
    surfaceClass,
  );
}

function AgentRowPrimaryLine(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly displayName: string;
  readonly roleLabel: string | null;
  readonly groupLabel: string | null;
  readonly hideRoleTag: boolean;
  readonly referenceNowMs: number;
}): ReactElement {
  const { locale, agent, displayName, roleLabel, groupLabel, hideRoleTag, referenceNowMs } = props;
  const machineReachable = isAgentMachineReachable(agent);
  const lastActivityIso = agent.lastActivityAt ?? agent.statusSince;
  return (
    <span className="flex w-full min-w-0 items-center gap-1.5">
      <span className="agent-name-content flex min-w-0 flex-1 items-center gap-1">
        <span className="agent-name-main min-w-0 shrink truncate text-agent leading-tight font-medium text-text-primary">
          {t(locale, "board.agent_name", { name: displayName })}
        </span>
        {agent.pinnedAt !== undefined ? (
          <span data-pin-icon="true" aria-hidden="true" className="terminal-pin-icon shrink-0 text-accent" />
        ) : null}
        <TerminalLabelTags
          locale={locale}
          roleLabel={roleLabel}
          groupLabel={groupLabel}
          hideRoleTag={hideRoleTag}
        />
        {agent.machineCode !== LOCAL_MACHINE_CODE && agent.machineLabel !== null ? (
          <span
            className={mergeClassNames("machine-tag", !machineReachable && "machine-tag--offline")}
            title={!machineReachable ? t(locale, "board.machine_unreachable") : undefined}
          >
            {t(locale, "board.machine_label", { label: agent.machineLabel })}
          </span>
        ) : null}
        {!machineReachable ? (
          <span className="machine-unreachable-tag">{t(locale, "board.machine_unreachable")}</span>
        ) : null}
      </span>
      <span className="shrink-0 font-mono text-caption leading-tight whitespace-nowrap text-text-muted tabular-nums">
        {formatRelativeActivity(locale, lastActivityIso, referenceNowMs)}
      </span>
    </span>
  );
}

function AgentRowSecondaryLine(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly anomaly: AgentAnomaly | null;
  readonly referenceNowMs: number;
}): ReactElement | null {
  const { locale, agent, anomaly, referenceNowMs } = props;
  const anomalyText = anomaly !== null ? formatAnomalyLabel(locale, agent, anomaly, referenceNowMs) : null;
  const waitingText = resolveRowWaitingText(locale, agent, anomaly, referenceNowMs);
  const activityText = getRowActivityText(locale, agent);
  const isUnreported = agent.status === "unreported";
  if (anomalyText === null && waitingText === null && activityText === null && !isUnreported) return null;
  const anomalyBadgeClass =
    anomaly !== null && isSevereAnomaly(anomaly)
      ? "bg-status-error-bg text-danger-fg border-danger-border"
      : "bg-warning-badge-bg text-status-waiting-fg border-warning-border";
  return (
    <span className="flex w-full min-w-0 flex-col gap-0.5">
      {anomalyText !== null || waitingText !== null ? (
        <span className="flex w-full min-w-0 flex-wrap items-center gap-1">
          {anomalyText !== null ? (
            <span
              className={mergeClassNames(
                "agent-anomaly-badge inline-flex shrink-0 items-center rounded-sm border px-1 py-0.5 text-compact leading-tight font-semibold whitespace-nowrap",
                anomalyBadgeClass,
              )}
            >
              {anomalyText}
            </span>
          ) : null}
          {waitingText !== null ? (
            <span
              className="min-w-0 text-caption leading-tight break-words text-text-secondary"
              title={waitingText}
            >
              {waitingText}
            </span>
          ) : null}
        </span>
      ) : null}
      {activityText !== null ? (
        <span
          className={mergeClassNames(
            "w-full min-w-0 truncate text-caption leading-tight",
            agent.status === "error" ? "text-status-error-fg" : "text-text-secondary",
          )}
          title={activityText}
        >
          {activityText}
        </span>
      ) : null}
      {isUnreported ? (
        <span className="agent-unreported-hint w-full min-w-0 truncate text-caption leading-tight text-status-waiting-fg">
          {t(locale, "board.unreported_hint")}
        </span>
      ) : null}
    </span>
  );
}

function AgentRowView(props: AgentRowProps): ReactElement {
  const {
    locale, agent, isSidebar, depth = 0, guides = [], suppressGroupLabel = false,
    referenceNowMs, stallMinutes = DEFAULT_STALL_MINUTES, isSelected, tabIndex = -1, onFocusRow, onKeyDownRow,
    onSelectAgent, onMarkReadAgent, onRenameAgent, onTogglePin,
  } = props;
  const text = resolveAgentRowText(locale, agent, isSidebar, suppressGroupLabel);
  const dotKind = resolveAgentDotKind(agent.status);
  const anomaly = resolveEffectiveAnomaly(agent, referenceNowMs, stallMinutes);
  const rowRef = useRef<HTMLLIElement | null>(null);
  const rename = useAgentRowRename({
    agent, isSidebar,
    restoreFocus: () => { if (rowRef.current?.contains(document.activeElement) === true) rowRef.current.focus(); },
    ...(onRenameAgent !== undefined ? { onRenameAgent } : {}),
  });
  return (
    <li
      ref={rowRef} className={resolveAgentRowClassName(isSelected, agent.status === "waiting", anomaly)}
      role="treeitem" aria-level={depth + 1} aria-selected={isSelected} aria-label={text.rowAriaLabel}
      aria-keyshortcuts={isSidebar && dotKind === "unseen" ? "Space" : undefined}
      tabIndex={tabIndex} data-terminal-id={agent.terminalId}
      data-testid={`agent-row-${agent.id}`} data-agent-status={agent.status}
      data-agent-anomaly={anomaly?.kind}
      onFocus={onFocusRow} onKeyDown={(e) => { rename.handleRowKeyDown(e, onKeyDownRow); }}
    >
      <RenamableAgentRowBody
        locale={locale} agent={agent} displayName={text.displayName} isSidebar={isSidebar}
        guides={guides} rowTitle={text.rowTitle} openAriaLabel={text.openAriaLabel}
        dotKind={dotKind} canRename={onRenameAgent !== undefined} rename={rename}
        onFocusRow={onFocusRow} onSelectAgent={onSelectAgent} onMarkReadAgent={onMarkReadAgent}
        {...(onTogglePin !== undefined ? { onTogglePin } : {})}
        cells={
          <>
            <AgentRowPrimaryLine
              locale={locale} agent={agent} displayName={text.displayName}
              roleLabel={text.rowLabels.roleLabel} groupLabel={text.rowLabels.groupLabel}
              hideRoleTag={text.rowLabels.hideRoleTag}
              referenceNowMs={referenceNowMs}
            />
            <AgentRowSecondaryLine locale={locale} agent={agent} anomaly={anomaly} referenceNowMs={referenceNowMs} />
          </>
        }
      />
    </li>
  );
}

export const AgentRow = memo(AgentRowView);
