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
  type ReactElement,
  type RefObject,
} from "react";
import {
  ShellCollapsiblePanel,
  ShellCollapsibleRoot,
} from "../../shared/shell/ShellCollapsible.tsx";
import { TreeRowItem } from "../../terminals/tree/ProjectTreeRows.tsx";
import { useIsPhoneViewport } from "../sidebar/board-viewport.ts";
import {
  ProjectCardHeader,
  projectDisplayName,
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
  readonly stallMinutes?: number;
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
  readonly stallMinutes?: number;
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
  const isPhone = useIsPhoneViewport();
  const rows = useMemo(
    () => flattenProjectTreeRows(props.section, props.expandedToggleIds, { foldSingleLeadGroups: isPhone }),
    [props.section, props.expandedToggleIds, isPhone],
  );
  const selectedIndex = findSelectedRowIndex(rows, props.selectedAgentId, props.selectedTerminalId);
  const activeRowKey = resolveActiveRowKey(rows, focusedRowKey, selectedIndex);

  return (
    <ul
      ref={treeRef}
      className="m-0 flex min-w-0 list-none flex-col p-0"
      role="tree"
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
          {...(props.stallMinutes !== undefined ? { stallMinutes: props.stallMinutes } : {})}
          {...(props.onRenameAgent !== undefined ? { onRenameAgent: props.onRenameAgent } : {})}
          {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
        />
      ))}
    </ul>
  );
}

function ProjectSectionView(props: ProjectSectionProps): ReactElement {
  const { locale, section, isSidebar } = props;
  const displayName = projectDisplayName(locale, section.project);
  return (
    <ShellCollapsibleRoot
      open={props.isProjectExpanded}
      onOpenChange={(nextOpen) => {
        if (nextOpen !== props.isProjectExpanded) props.onToggleProject(section.project.id);
      }}
      render={
        <section
          className="min-w-0 rounded-xl bg-bg-subtle"
          data-testid={`project-section-${section.project.id}`}
          data-project-name={displayName}
        />
      }
    >
      <ProjectCardHeader
        locale={locale}
        section={section}
        isExpanded={props.isProjectExpanded}
      />
      <ShellCollapsiblePanel keepMounted className="px-1.5 pb-1.5">
        <ProjectTreeBlock
          locale={locale} displayName={displayName} section={section} isSidebar={isSidebar}
          expandedToggleIds={props.expandedToggleIds} referenceNowMs={props.referenceNowMs}
          selectedAgentId={props.selectedAgentId} selectedTerminalId={props.selectedTerminalId}
          onSelectAgent={props.onSelectAgent} onMarkReadAgent={props.onMarkReadAgent}
          onSelectTerminal={props.onSelectTerminal} onTogglePlainGroup={props.onTogglePlainGroup}
          {...(props.stallMinutes !== undefined ? { stallMinutes: props.stallMinutes } : {})}
          {...(props.onRenameAgent !== undefined ? { onRenameAgent: props.onRenameAgent } : {})}
          {...(props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {})}
        />
      </ShellCollapsiblePanel>
    </ShellCollapsibleRoot>
  );
}

export const ProjectSection = memo(ProjectSectionView);
