import {
  isAgentMachineReachable,
  type AgentSummary,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import {
  memo,
  useRef,
  type KeyboardEvent,
  type ReactElement,
} from "react";
import { formatStatusDuration } from "../../shared/store/duration.ts";
import {
  AgentStatusBadge,
  resolveAgentDotKind,
  SidebarStatusDot,
  TerminalFamilyIcon,
  TerminalLabelTags,
  TreeGuides,
  type TreeGuide,
} from "../../terminals/tree/TerminalTreeParts.tsx";
import {
  RenamableAgentRowBody,
  useAgentRowRename,
} from "../../conversation/rename/AgentRowRename.tsx";
import {
  formatAgentStatusLabel,
  formatProviderLabel,
  resolveAgentRowText,
} from "../state/labels.ts";

export interface AgentRowProps {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly isSidebar: boolean;
  readonly pinnedSectionItem?: boolean;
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
  if (agent.activity !== null && agent.activity.length > 0) {
    return t(locale, "board.agent_activity", { activity: agent.activity });
  }
  return null;
}

function AgentActivityCell(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
}): ReactElement {
  const activityText = getRowActivityText(props.locale, props.agent);
  return (
    <span className="agent-cell agent-cell--activity">
      <span className="agent-activity-stack">
        {activityText !== null ? (
          <span className="agent-activity-text" title={activityText}>
            {activityText}
          </span>
        ) : null}
        {props.agent.status === "unreported" ? (
          <span className="agent-unreported-hint">
            {t(props.locale, "board.unreported_hint")}
          </span>
        ) : null}
      </span>
    </span>
  );
}

function AgentNameCell(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly isSidebar: boolean;
  readonly displayName: string;
  readonly guides: readonly TreeGuide[];
  readonly roleLabel: string | null;
  readonly groupLabel: string | null;
}): ReactElement {
  const { locale, agent, isSidebar, displayName, guides, roleLabel, groupLabel } = props;
  const machineReachable = isAgentMachineReachable(agent);

  return (
    <span className="agent-cell agent-cell--name">
      <TreeGuides guides={guides} />
      {isSidebar ? <TerminalFamilyIcon family={agent.provider} /> : null}
      <span className="agent-name-content">
        <span className="agent-name-main">
          {t(locale, "board.agent_name", { name: displayName })}
        </span>
        <TerminalLabelTags
          locale={locale}
          roleLabel={roleLabel}
          groupLabel={groupLabel}
        />
        {agent.machineLabel !== null ? (
          <span
            className={`machine-tag${!machineReachable ? " machine-tag--offline" : ""}`}
            title={!machineReachable ? t(locale, "board.machine_unreachable") : undefined}
          >
            {t(locale, "board.machine_label", { label: agent.machineLabel })}
          </span>
        ) : null}
        {!machineReachable ? (
          <span className="machine-unreachable-tag">
            {t(locale, "board.machine_unreachable")}
          </span>
        ) : null}
      </span>
    </span>
  );
}

function AgentOverviewCells(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly displayName: string;
  readonly guides: readonly TreeGuide[];
  readonly roleLabel: string | null;
  readonly groupLabel: string | null;
  readonly referenceNowMs: number;
}): ReactElement {
  const { locale, agent, displayName, guides, roleLabel, groupLabel, referenceNowMs } = props;

  return (
    <>
      <AgentNameCell
        isSidebar={false}
        locale={locale}
        agent={agent}
        displayName={displayName}
        guides={guides}
        roleLabel={roleLabel}
        groupLabel={groupLabel}
      />
      <span className="agent-cell agent-cell--provider">
        {formatProviderLabel(locale, agent.provider)}
      </span>
      <span className="agent-cell agent-cell--status">
        <AgentStatusBadge
          status={agent.status}
          waitingKind={agent.waitingKind}
          label={formatAgentStatusLabel(locale, agent)}
        />
      </span>
      <span className="agent-cell agent-cell--duration">
        {formatStatusDuration(locale, agent.statusSince, referenceNowMs)}
      </span>
      <AgentActivityCell locale={locale} agent={agent} />
    </>
  );
}

function AgentSidebarCells(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly displayName: string;
  readonly pinnedSectionItem: boolean;
  readonly guides: readonly TreeGuide[];
  readonly roleLabel: string | null;
  readonly groupLabel: string | null;
  readonly dotKind: ReturnType<typeof resolveAgentDotKind>;
}): ReactElement {
  const waitingTestId = props.pinnedSectionItem
    ? `pinned-agent-waiting-mark-${props.agent.id}`
    : `agent-waiting-mark-${props.agent.id}`;
  return (
    <>
      <AgentNameCell
        isSidebar
        locale={props.locale}
        agent={props.agent}
        displayName={props.displayName}
        guides={props.guides}
        roleLabel={props.roleLabel}
        groupLabel={props.groupLabel}
      />
      {props.agent.status === "waiting" ? (
        <span
          className="agent-waiting-mark agent-waiting-mark--badge"
          data-testid={waitingTestId}
          aria-hidden="true"
        >
          {t(props.locale, "board.agent_waiting_mark")}
        </span>
      ) : null}
      <span className="agent-cell agent-cell--status">
        {props.dotKind === "unseen" ? (
          <span className="agent-cell--status-spacer" aria-hidden="true" />
        ) : (
          <SidebarStatusDot locale={props.locale} kind={props.dotKind} name={props.displayName} />
        )}
      </span>
    </>
  );
}

function formatAgentRowClassName(isSelected: boolean, isWaiting: boolean): string {
  const base = isSelected ? "agent-row-item agent-row-item--selected" : "agent-row-item";
  return isWaiting ? `${base} agent-row-item--waiting` : base;
}

function AgentRowCells(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly displayName: string;
  readonly isSidebar: boolean;
  readonly pinnedSectionItem: boolean;
  readonly guides: readonly TreeGuide[];
  readonly roleLabel: string | null;
  readonly groupLabel: string | null;
  readonly referenceNowMs: number;
  readonly dotKind: ReturnType<typeof resolveAgentDotKind>;
}): ReactElement {
  const { locale, agent, displayName, guides, roleLabel, groupLabel } = props;
  if (props.isSidebar) {
    return (
      <AgentSidebarCells
        locale={locale}
        agent={agent}
        displayName={displayName}
        pinnedSectionItem={props.pinnedSectionItem}
        guides={guides}
        roleLabel={roleLabel}
        groupLabel={groupLabel}
        dotKind={props.dotKind}
      />
    );
  }
  return (
    <AgentOverviewCells
      locale={locale}
      agent={agent}
      displayName={displayName}
      guides={guides}
      roleLabel={roleLabel}
      groupLabel={groupLabel}
      referenceNowMs={props.referenceNowMs}
    />
  );
}

function AgentRowView(props: AgentRowProps): ReactElement {
  const {
    locale, agent, isSidebar, pinnedSectionItem = false, depth = 0, guides = [],
    suppressGroupLabel = false, referenceNowMs, isSelected, tabIndex = -1,
    onFocusRow, onKeyDownRow, onSelectAgent, onMarkReadAgent, onRenameAgent, onTogglePin,
  } = props;
  const text = resolveAgentRowText(locale, agent, isSidebar, suppressGroupLabel);
  const dotKind = resolveAgentDotKind(agent.status);
  const rowRef = useRef<HTMLLIElement | null>(null);
  const rename = useAgentRowRename({
    agent, isSidebar,
    restoreFocus: () => { if (rowRef.current?.contains(document.activeElement) === true) rowRef.current.focus(); },
    ...(onRenameAgent !== undefined ? { onRenameAgent } : {}),
  });
  const body = (
    <RenamableAgentRowBody
      locale={locale} agent={agent} displayName={text.displayName} isSidebar={isSidebar}
      pinnedSectionItem={pinnedSectionItem} guides={guides} rowTitle={text.rowTitle}
      openAriaLabel={text.openAriaLabel} dotKind={dotKind} canRename={onRenameAgent !== undefined}
      rename={rename} onFocusRow={onFocusRow} onSelectAgent={onSelectAgent} onMarkReadAgent={onMarkReadAgent}
      {...(onTogglePin !== undefined ? { onTogglePin } : {})}
      cells={
        <AgentRowCells
          locale={locale} agent={agent} displayName={text.displayName} isSidebar={isSidebar}
          pinnedSectionItem={pinnedSectionItem} guides={guides}
          roleLabel={text.rowLabels.roleLabel} groupLabel={text.rowLabels.groupLabel}
          referenceNowMs={referenceNowMs} dotKind={dotKind}
        />
      }
    />
  );
  const className = formatAgentRowClassName(isSelected, agent.status === "waiting");
  if (pinnedSectionItem) {
    return (
      <li
        ref={rowRef} className={className} aria-label={text.rowAriaLabel}
        data-terminal-id={agent.terminalId} data-testid={`pinned-agent-row-${agent.id}`}
        data-agent-status={agent.status}
      >
        {body}
      </li>
    );
  }
  return (
    <li
      ref={rowRef} className={className} role="treeitem" aria-level={depth + 1}
      aria-selected={isSelected} aria-label={text.rowAriaLabel}
      aria-keyshortcuts={isSidebar && dotKind === "unseen" ? "Space" : undefined}
      tabIndex={tabIndex} data-terminal-id={agent.terminalId}
      data-testid={`agent-row-${agent.id}`} data-agent-status={agent.status}
      onFocus={onFocusRow}
      onKeyDown={(e) => { rename.handleRowKeyDown(e, onKeyDownRow); }}
    >
      {body}
    </li>
  );
}

export const AgentRow = memo(AgentRowView);
