import type {
  AgentId,
  AgentSummary,
  PlainTerminalSummary,
  TerminalId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { KeyboardEvent, ReactElement } from "react";
import {
  focusEnclosingTreeItem,
  TreeGuides,
  type TreeGuide,
} from "./TerminalTreeParts.tsx";
import { PlainTerminalRow } from "./PlainTerminalsSection.tsx";
import { AgentRow } from "../../agents/tree/AgentRow.tsx";
import type { FlatTreeRow } from "../../agents/tree/terminal-tree-rows.ts";

function PlainToggleRow(props: {
  readonly locale: Locale;
  readonly toggleId: string;
  readonly isProjectRoot: boolean;
  readonly count: number;
  readonly expanded: boolean;
  readonly depth: number;
  readonly guides: readonly TreeGuide[];
  readonly tabIndex: number;
  readonly onFocusRow: () => void;
  readonly onKeyDownRow: (event: KeyboardEvent<HTMLLIElement>) => void;
  readonly onToggle: (toggleId: string) => void;
}): ReactElement {
  return (
    <li
      className={`tree-plain-toggle-item${props.isProjectRoot ? " tree-plain-toggle-item--root" : ""}`}
      role="treeitem"
      aria-level={props.depth + 1}
      aria-expanded={props.expanded}
      aria-selected={false}
      tabIndex={props.tabIndex}
      onFocus={props.onFocusRow}
      onKeyDown={props.onKeyDownRow}
    >
      <button
        type="button"
        tabIndex={-1}
        className={`plain-terminals-toggle${props.isProjectRoot ? "" : " tree-plain-toggle"}`}
        aria-expanded={props.expanded}
        data-testid={`plain-terminals-toggle-${props.toggleId}`}
        onClick={(event) => {
          props.onFocusRow();
          focusEnclosingTreeItem(event.currentTarget);
          props.onToggle(props.toggleId);
        }}
      >
        <TreeGuides guides={props.guides} />
        <span className="tree-plain-toggle-content">
          <span className="tree-plain-toggle-icon" aria-hidden="true">
            <span
              className={`disclosure-chevron${props.expanded ? " disclosure-chevron--open" : ""}`}
            />
          </span>
          <span>
            {t(props.locale, "board.plain_terminals_toggle", { count: props.count })}
          </span>
        </span>
      </button>
    </li>
  );
}

function TeamGroupRow(props: {
  readonly locale: Locale;
  readonly groupName: string;
  readonly isSidebar: boolean;
  readonly depth: number;
  readonly guides: readonly TreeGuide[];
  readonly inCollapsedRootGroup: boolean;
  readonly tabIndex: number;
  readonly onFocusRow: () => void;
  readonly onKeyDownRow: (event: KeyboardEvent<HTMLLIElement>) => void;
}): ReactElement {
  return (
    <li
      className={`team-group-item${props.inCollapsedRootGroup ? " team-group-item--root-collapsed" : ""}`}
      role="treeitem"
      aria-level={props.depth + 1}
      aria-label={t(props.locale, "board.team_group_row_aria", { group: props.groupName })}
      tabIndex={props.tabIndex}
      onFocus={props.onFocusRow}
      onKeyDown={props.onKeyDownRow}
    >
      <div
        className="team-group-row"
        onClick={(event) => {
          props.onFocusRow();
          focusEnclosingTreeItem(event.currentTarget);
        }}
      >
        <TreeGuides guides={props.guides} />
        {props.isSidebar ? <span className="terminal-family-icon-spacer" aria-hidden="true" /> : null}
        <span className="team-group-content">
          <span className="team-group-name">
            {t(props.locale, "board.team_group_name", { group: props.groupName })}
          </span>
        </span>
      </div>
    </li>
  );
}

function ConversationTreeRow(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary;
  readonly row: Extract<FlatTreeRow, { readonly kind: "terminal" }>;
  readonly isSidebar: boolean;
  readonly referenceNowMs: number;
  readonly selectedAgentId: AgentId | null;
  readonly tabIndex: number;
  readonly onFocusRow: () => void;
  readonly onKeyDownRow: (event: KeyboardEvent<HTMLLIElement>) => void;
  readonly onSelectAgent: (agent: AgentSummary) => void;
  readonly onMarkReadAgent: (agent: AgentSummary) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
}): ReactElement {
  const { agent, row } = props;
  return (
    <AgentRow
      locale={props.locale}
      agent={agent}
      isSidebar={props.isSidebar}
      depth={row.depth}
      guides={row.guides}
      suppressGroupLabel={row.suppressGroupLabel}
      referenceNowMs={props.referenceNowMs}
      isSelected={props.selectedAgentId === agent.id}
      tabIndex={props.tabIndex}
      onFocusRow={props.onFocusRow}
      onKeyDownRow={props.onKeyDownRow}
      onSelectAgent={props.onSelectAgent}
      onMarkReadAgent={props.onMarkReadAgent}
      {...(props.onRenameAgent !== undefined ? { onRenameAgent: props.onRenameAgent } : {})}
      {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
    />
  );
}

export function TreeRowItem(props: {
  readonly locale: Locale;
  readonly row: FlatTreeRow;
  readonly isSidebar: boolean;
  readonly referenceNowMs: number;
  readonly selectedAgentId: AgentId | null;
  readonly selectedTerminalId: TerminalId | null;
  readonly tabIndex: number;
  readonly onFocusRow: () => void;
  readonly onKeyDownRow: (event: KeyboardEvent<HTMLLIElement>) => void;
  readonly onSelectAgent: (agent: AgentSummary) => void;
  readonly onMarkReadAgent: (agent: AgentSummary) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onSelectTerminal: (terminal: PlainTerminalSummary) => void;
  readonly onTogglePlainGroup: (toggleId: string) => void;
}): ReactElement {
  const { row, locale } = props;
  if (row.kind === "plain_toggle") {
    return (
      <PlainToggleRow
        locale={locale} toggleId={row.toggleId} isProjectRoot={row.isProjectRoot}
        count={row.count} expanded={row.expanded} depth={row.depth} guides={row.guides}
        tabIndex={props.tabIndex} onFocusRow={props.onFocusRow}
        onKeyDownRow={props.onKeyDownRow} onToggle={props.onTogglePlainGroup}
      />
    );
  }
  if (row.kind === "team_group") {
    return (
      <TeamGroupRow
        locale={locale} groupName={row.groupName} isSidebar={props.isSidebar} depth={row.depth} guides={row.guides}
        inCollapsedRootGroup={row.inCollapsedRootGroup}
        tabIndex={props.tabIndex} onFocusRow={props.onFocusRow}
        onKeyDownRow={props.onKeyDownRow}
      />
    );
  }
  if (row.node.item.kind === "agent") {
    return <ConversationTreeRow {...props} agent={row.node.item.agent} row={row} />;
  }
  return (
    <PlainTerminalRow
      locale={locale} terminal={row.node.item.terminal} isSidebar={props.isSidebar}
      depth={row.depth} guides={row.guides} inCollapsedRootGroup={row.inCollapsedRootGroup}
      suppressGroupLabel={row.suppressGroupLabel}
      selected={props.selectedTerminalId === row.node.item.terminal.id}
      tabIndex={props.tabIndex} onFocusRow={props.onFocusRow}
      onKeyDownRow={props.onKeyDownRow} onSelect={props.onSelectTerminal}
      {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
    />
  );
}
