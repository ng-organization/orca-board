import type {
  AgentId,
  AgentSummary,
  PlainTerminalSummary,
  ProjectId,
  TerminalId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import {
  memo,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
  type ReactElement,
} from "react";
import { TreeRowItem } from "../../terminals/tree/ProjectTreeRows.tsx";
import {
  projectDisplayName,
  ProjectHeader,
  SidebarProjectRow,
} from "./ProjectRowHeader.tsx";
import {
  findSelectedRowIndex,
  flattenProjectTreeRows,
  resolveActiveRowKey,
  resolveTreeKeyAction,
  type FlatTreeRow,
  type TreeKeyAction,
} from "./terminal-tree-rows.ts";
import type { ProjectTreeSection } from "./terminal-tree.ts";

export interface ProjectSectionProps {
  readonly locale: Locale;
  readonly section: ProjectTreeSection;
  readonly isSidebar: boolean;
  readonly isProjectExpanded: boolean;
  readonly expandedToggleIds: ReadonlySet<string>;
  readonly referenceNowMs: number;
  readonly selectedAgentId: AgentId | null;
  readonly selectedTerminalId: TerminalId | null;
  readonly onToggleProject: (projectId: ProjectId) => void;
  readonly onTogglePlainGroup: (toggleId: string) => void;
  readonly onSelectAgent: (agent: AgentSummary) => void;
  readonly onMarkReadAgent: (agent: AgentSummary) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onSelectTerminal: (terminal: PlainTerminalSummary) => void;
}

function ProjectTableHeader(props: {
  readonly locale: Locale;
  readonly hasAgents: boolean;
}): ReactElement | null {
  if (!props.hasAgents) return null;
  return (
    <div className="agent-list-head" aria-hidden="true">
      <span>{t(props.locale, "board.col_name")}</span>
      <span>{t(props.locale, "board.col_provider")}</span>
      <span>{t(props.locale, "board.col_status")}</span>
      <span>{t(props.locale, "board.col_duration")}</span>
      <span>{t(props.locale, "board.col_activity")}</span>
    </div>
  );
}

function focusTreeChild(list: HTMLUListElement | null, index: number): void {
  const target = list?.children.item(index);
  if (target instanceof HTMLElement) target.focus();
}

function dispatchTreeAction(
  action: TreeKeyAction,
  handlers: {
    readonly focusIndex: (rowKey: string, index: number) => void;
    readonly togglePlainGroup: (toggleId: string) => void;
    readonly onSelectAgent: (agent: AgentSummary) => void;
    readonly onMarkReadAgent: (agent: AgentSummary) => void;
    readonly onSelectTerminal: (terminal: PlainTerminalSummary) => void;
  },
): void {
  if (action.type === "focus") {
    handlers.focusIndex(action.rowKey, action.index);
  } else if (action.type === "toggle") {
    handlers.togglePlainGroup(action.toggleId);
  } else if (action.type === "mark_read") {
    handlers.onMarkReadAgent(action.agent);
  } else if (action.row.kind === "plain_toggle") {
    handlers.togglePlainGroup(action.row.toggleId);
  } else if (action.row.kind === "team_group") {
    return;
  } else if (action.row.node.item.kind === "agent") {
    handlers.onSelectAgent(action.row.node.item.agent);
  } else {
    handlers.onSelectTerminal(action.row.node.item.terminal);
  }
}

function handleTreeKeyDown(
  event: KeyboardEvent<HTMLLIElement>,
  tree: {
    readonly rows: readonly FlatTreeRow[];
    readonly index: number;
    readonly treeRef: RefObject<HTMLUListElement | null>;
    readonly setFocusedRowKey: (rowKey: string) => void;
    readonly handlers: {
      readonly isSidebar: boolean;
      readonly onTogglePlainGroup: (toggleId: string) => void;
      readonly onSelectAgent: (agent: AgentSummary) => void;
      readonly onMarkReadAgent: (agent: AgentSummary) => void;
      readonly onSelectTerminal: (terminal: PlainTerminalSummary) => void;
    };
  },
): void {
  const { rows, index, handlers } = tree;
  const action = resolveTreeKeyAction(rows, index, event.key, { allowMarkRead: handlers.isSidebar });
  if (action === null) {
    if (event.key === " " && event.target === event.currentTarget) event.preventDefault();
    return;
  }
  if ((action.type === "activate" || action.type === "mark_read") && event.target !== event.currentTarget) return;
  event.preventDefault();
  dispatchTreeAction(action, {
    focusIndex: (rowKey, targetIndex) => {
      tree.setFocusedRowKey(rowKey);
      focusTreeChild(tree.treeRef.current, targetIndex);
    },
    togglePlainGroup: handlers.onTogglePlainGroup,
    onSelectAgent: handlers.onSelectAgent,
    onMarkReadAgent: handlers.onMarkReadAgent,
    onSelectTerminal: handlers.onSelectTerminal,
  });
}

function ProjectTreeBlock(props: {
  readonly locale: Locale;
  readonly displayName: string;
  readonly section: ProjectTreeSection;
  readonly isSidebar: boolean;
  readonly expandedToggleIds: ReadonlySet<string>;
  readonly referenceNowMs: number;
  readonly selectedAgentId: AgentId | null;
  readonly selectedTerminalId: TerminalId | null;
  readonly onSelectAgent: (agent: AgentSummary) => void;
  readonly onMarkReadAgent: (agent: AgentSummary) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onSelectTerminal: (terminal: PlainTerminalSummary) => void;
  readonly onTogglePlainGroup: (toggleId: string) => void;
}): ReactElement {
  const [focusedRowKey, setFocusedRowKey] = useState<string | null>(null);
  const treeRef = useRef<HTMLUListElement>(null);
  const rows = useMemo(() => flattenProjectTreeRows(props.section, props.expandedToggleIds), [props.section, props.expandedToggleIds]);
  const selectedIndex = findSelectedRowIndex(rows, props.selectedAgentId, props.selectedTerminalId);
  const activeRowKey = resolveActiveRowKey(rows, focusedRowKey, selectedIndex);

  return (
    <div className="project-table-scroll">
      <ProjectTableHeader locale={props.locale} hasAgents={props.section.agentCount > 0} />
      <ul
        ref={treeRef} className="agent-list terminal-tree-list" role="tree"
        aria-label={t(props.locale, "board.terminal_tree_aria", { name: props.displayName })}
      >
        {rows.map((row, index) => (
          <TreeRowItem
            key={row.key} locale={props.locale} row={row} isSidebar={props.isSidebar}
            referenceNowMs={props.referenceNowMs}
            selectedAgentId={props.selectedAgentId} selectedTerminalId={props.selectedTerminalId}
            tabIndex={row.key === activeRowKey ? 0 : -1}
            onFocusRow={() => { setFocusedRowKey(row.key); }}
            onKeyDownRow={(event) => {
              handleTreeKeyDown(event, { rows, index, treeRef, setFocusedRowKey, handlers: props });
            }}
            onSelectAgent={props.onSelectAgent} onMarkReadAgent={props.onMarkReadAgent}
            onSelectTerminal={props.onSelectTerminal} onTogglePlainGroup={props.onTogglePlainGroup}
            {...(props.onRenameAgent !== undefined ? { onRenameAgent: props.onRenameAgent } : {})}
            {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
          />
        ))}
      </ul>
    </div>
  );
}

function ProjectSectionView(props: ProjectSectionProps): ReactElement {
  const { locale, section, isSidebar } = props;
  const displayName = projectDisplayName(locale, section.project);
  return (
    <section
      className={`project-section${section.waitingCount > 0 ? " project-section--waiting" : ""}`}
      data-testid={`project-section-${section.project.id}`}
      data-project-name={displayName}
    >
      {isSidebar ? (
        <SidebarProjectRow
          locale={locale} section={section}
          isExpanded={props.isProjectExpanded} onToggleProject={props.onToggleProject}
        />
      ) : (
        <ProjectHeader locale={locale} section={section} />
      )}
      {!isSidebar || props.isProjectExpanded ? (
        <ProjectTreeBlock
          locale={locale} displayName={displayName} section={section} isSidebar={isSidebar}
          expandedToggleIds={props.expandedToggleIds} referenceNowMs={props.referenceNowMs}
          selectedAgentId={props.selectedAgentId} selectedTerminalId={props.selectedTerminalId}
          onSelectAgent={props.onSelectAgent} onMarkReadAgent={props.onMarkReadAgent}
          onSelectTerminal={props.onSelectTerminal} onTogglePlainGroup={props.onTogglePlainGroup}
          {...(props.onRenameAgent !== undefined ? { onRenameAgent: props.onRenameAgent } : {})}
          {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
        />
      ) : null}
    </section>
  );
}

export const ProjectSection = memo(ProjectSectionView);
