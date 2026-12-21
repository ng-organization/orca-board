import { LOCAL_MACHINE_CODE, isAgentMachineReachable, type AgentSummary } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { memo, useRef, type KeyboardEvent, type ReactElement } from "react";
import { RenamableAgentRowBody, useAgentRowRename } from "../../conversation/rename/AgentRowRename.tsx";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { formatStatusDuration } from "../../shared/store/duration.ts";
import {
  resolveAgentDotKind,
  TerminalLabelTags,
  type TreeGuide,
} from "../../terminals/tree/TerminalTreeParts.tsx";
import { resolveAgentRowText } from "../state/labels.ts";

export interface AgentRowProps {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly isSidebar: boolean;
  readonly depth?: number;
  readonly guides?: readonly TreeGuide[];
  readonly suppressGroupLabel?: boolean;
  readonly referenceNowMs: number;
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

function resolveAgentRowClassName(isSelected: boolean, isWaiting: boolean): string {
  return mergeClassNames(
    "agent-row-item group relative min-w-0 list-none rounded-lg transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
    isSelected
      ? "agent-row-item--selected bg-bg-selected"
      : isWaiting
        ? "agent-row-item--waiting bg-status-waiting-bg hover:bg-bg-hover"
        : "bg-transparent hover:bg-bg-hover",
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
        {formatStatusDuration(locale, agent.statusSince, referenceNowMs)}
      </span>
    </span>
  );
}

function AgentRowSecondaryLine(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
}): ReactElement | null {
  const activityText = getRowActivityText(props.locale, props.agent);
  const isUnreported = props.agent.status === "unreported";
  if (activityText === null && !isUnreported) return null;
  return (
    <span className="flex w-full min-w-0 flex-col gap-0.5">
      {activityText !== null ? (
        <span
          className={mergeClassNames(
            "w-full min-w-0 truncate text-caption leading-tight",
            props.agent.status === "error" ? "text-status-error-fg" : "text-text-secondary",
          )}
          title={activityText}
        >
          {activityText}
        </span>
      ) : null}
      {isUnreported ? (
        <span className="agent-unreported-hint w-full min-w-0 truncate text-caption leading-tight text-status-waiting-fg">
          {t(props.locale, "board.unreported_hint")}
        </span>
      ) : null}
    </span>
  );
}

function AgentRowView(props: AgentRowProps): ReactElement {
  const {
    locale, agent, isSidebar, depth = 0, guides = [], suppressGroupLabel = false,
    referenceNowMs, isSelected, tabIndex = -1, onFocusRow, onKeyDownRow,
    onSelectAgent, onMarkReadAgent, onRenameAgent, onTogglePin,
  } = props;
  const text = resolveAgentRowText(locale, agent, isSidebar, suppressGroupLabel);
  const dotKind = resolveAgentDotKind(agent.status);
  const rowRef = useRef<HTMLLIElement | null>(null);
  const rename = useAgentRowRename({
    agent, isSidebar,
    restoreFocus: () => { if (rowRef.current?.contains(document.activeElement) === true) rowRef.current.focus(); },
    ...(onRenameAgent !== undefined ? { onRenameAgent } : {}),
  });
  return (
    <li
      ref={rowRef} className={resolveAgentRowClassName(isSelected, agent.status === "waiting")}
      role="treeitem" aria-level={depth + 1} aria-selected={isSelected} aria-label={text.rowAriaLabel}
      aria-keyshortcuts={isSidebar && dotKind === "unseen" ? "Space" : undefined}
      tabIndex={tabIndex} data-terminal-id={agent.terminalId}
      data-testid={`agent-row-${agent.id}`} data-agent-status={agent.status}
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
            <AgentRowSecondaryLine locale={locale} agent={agent} />
          </>
        }
      />
    </li>
  );
}

export const AgentRow = memo(AgentRowView);
