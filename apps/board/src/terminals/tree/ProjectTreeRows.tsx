import type {
  AgentId,
  AgentSummary,
  PlainTerminalSummary,
  TerminalId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { KeyboardEvent, ReactElement } from "react";
import { useIsPhoneViewport } from "../../agents/sidebar/board-viewport.ts";
import { AgentRow } from "../../agents/tree/AgentRow.tsx";
import type { FlatTreeRow } from "../../agents/tree/terminal-tree-rows.ts";
import {
  ShellCollapsibleRoot,
  ShellCollapsibleTrigger,
} from "../../shared/shell/ShellCollapsible.tsx";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { PlainTerminalRow } from "./PlainTerminalsSection.tsx";
import {
  focusEnclosingTreeItem,
  TreeGuides,
  type TreeGuide,
} from "./TerminalTreeParts.tsx";

function PlainToggleRow(props: {
  readonly locale: Locale;
  readonly toggleId: string;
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
    <ShellCollapsibleRoot
      open={props.expanded}
      onOpenChange={(nextOpen) => {
        if (nextOpen !== props.expanded) props.onToggle(props.toggleId);
      }}
      render={
        <li
          className="min-w-0 list-none rounded-lg transition-colors hover:bg-bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          role="treeitem"
          aria-level={props.depth + 1}
          aria-expanded={props.expanded}
          aria-selected={false}
          tabIndex={props.tabIndex}
          onFocus={props.onFocusRow}
          onKeyDown={props.onKeyDownRow}
        />
      }
    >
      <ShellCollapsibleTrigger
        controlsPanel={false}
        tabIndex={-1}
        testId={`plain-terminals-toggle-${props.toggleId}`}
        className="flex min-h-(--size-sidebar-row-height) w-full min-w-0 cursor-pointer appearance-none items-stretch rounded-lg border-0 bg-transparent px-2 py-0 text-left font-sans text-caption leading-tight font-medium text-text-muted focus-visible:outline-none"
        onPress={(event) => {
          props.onFocusRow();
          focusEnclosingTreeItem(event.currentTarget);
        }}
      >
        <TreeGuides guides={props.guides} />
        <span className="flex min-w-0 items-center gap-1.5 py-1">
          <span className="inline-flex size-4 shrink-0 items-center justify-center" aria-hidden="true">
            <span className={mergeClassNames("disclosure-chevron", props.expanded && "disclosure-chevron--open")} />
          </span>
          <span className="truncate">
            {t(props.locale, "board.plain_terminals_toggle", { count: props.count })}
          </span>
        </span>
      </ShellCollapsibleTrigger>
    </ShellCollapsibleRoot>
  );
}

function TeamGroupRow(props: {
  readonly locale: Locale;
  readonly groupName: string;
  readonly depth: number;
  readonly guides: readonly TreeGuide[];
  readonly tabIndex: number;
  readonly onFocusRow: () => void;
  readonly onKeyDownRow: (event: KeyboardEvent<HTMLLIElement>) => void;
}): ReactElement {
  const isPhone = useIsPhoneViewport();
  return (
    <li
      className="min-w-0 list-none rounded-lg focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
      role="treeitem"
      aria-level={props.depth + 1}
      aria-label={t(props.locale, "board.team_group_row_aria", { group: props.groupName })}
      tabIndex={props.tabIndex}
      onFocus={props.onFocusRow}
      onKeyDown={props.onKeyDownRow}
    >
      <div
        className="flex min-h-(--size-sidebar-row-height) min-w-0 items-stretch px-2"
        onClick={(event) => {
          props.onFocusRow();
          focusEnclosingTreeItem(event.currentTarget);
        }}
      >
        <TreeGuides guides={props.guides} />
        {isPhone ? (
          <span className="mr-1.5 inline-block w-5 shrink-0" aria-hidden="true" />
        ) : (
          <>
            <span className="mr-1 inline-block size-4 shrink-0 self-center" aria-hidden="true" />
            <span className="mr-1.5 inline-block size-4 shrink-0 self-center" aria-hidden="true" />
          </>
        )}
        <span className="flex min-w-0 items-center py-1.5">
          <span className="truncate text-agent leading-tight font-semibold text-text-secondary">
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
  readonly stallMinutes?: number;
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
      locale={props.locale} agent={agent} isSidebar={props.isSidebar}
      depth={row.depth} guides={row.guides} suppressGroupLabel={row.suppressGroupLabel}
      referenceNowMs={props.referenceNowMs} isSelected={props.selectedAgentId === agent.id}
      tabIndex={props.tabIndex} onFocusRow={props.onFocusRow} onKeyDownRow={props.onKeyDownRow}
      onSelectAgent={props.onSelectAgent} onMarkReadAgent={props.onMarkReadAgent}
      {...(props.stallMinutes !== undefined ? { stallMinutes: props.stallMinutes } : {})}
      {...(props.onRenameAgent !== undefined ? { onRenameAgent: props.onRenameAgent } : {})}
      {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
    />
  );
}

export interface TreeRowItemProps {
  readonly locale: Locale;
  readonly row: FlatTreeRow;
  readonly isSidebar: boolean;
  readonly referenceNowMs: number;
  readonly stallMinutes?: number;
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
}

export function TreeRowItem(props: TreeRowItemProps): ReactElement {
  const { row, locale } = props;
  if (row.kind === "plain_toggle") {
    return (
      <PlainToggleRow
        locale={locale} toggleId={row.toggleId} count={row.count} expanded={row.expanded}
        depth={row.depth} guides={row.guides} tabIndex={props.tabIndex}
        onFocusRow={props.onFocusRow} onKeyDownRow={props.onKeyDownRow} onToggle={props.onTogglePlainGroup}
      />
    );
  }
  if (row.kind === "team_group") {
    return (
      <TeamGroupRow
        locale={locale} groupName={row.groupName} depth={row.depth} guides={row.guides}
        tabIndex={props.tabIndex} onFocusRow={props.onFocusRow} onKeyDownRow={props.onKeyDownRow}
      />
    );
  }
  if (row.node.item.kind === "agent") {
    return <ConversationTreeRow {...props} agent={row.node.item.agent} row={row} />;
  }
  return (
    <PlainTerminalRow
      locale={locale} terminal={row.node.item.terminal} isSidebar={props.isSidebar}
      depth={row.depth} guides={row.guides} suppressGroupLabel={row.suppressGroupLabel}
      selected={props.selectedTerminalId === row.node.item.terminal.id}
      tabIndex={props.tabIndex} onFocusRow={props.onFocusRow}
      onKeyDownRow={props.onKeyDownRow} onSelect={props.onSelectTerminal}
      {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
    />
  );
}
