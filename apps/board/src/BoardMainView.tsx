import type {
  AgentId, AgentSummary, PlainTerminalSummary, ProjectGroup, ProjectId, TerminalId,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import type { BoardApiClientBundle, BoardApiErrorCode } from "./shared/api-client.ts";
import type { BoardStoreSnapshot } from "./agents/board-store.ts";
import type { ConversationStreamAdapter } from "./conversation/session/conversation-stream.ts";
import type { TerminalScreenStreamAdapter } from "./terminals/terminal-screen-stream.ts";
import { formatBoardApiError } from "./agents/labels.ts";
import type { OwnerSendClient } from "./conversation/composer/owner-send-client.ts";
import type { QuoteDraftsController } from "./conversation/composer/composer-quote-format.ts";
import type { QuestionsController } from "./questions/use-questions.ts";
import { ConversationView } from "./conversation/messages/ConversationView.tsx";
import { PinnedSection } from "./conversation/pin/PinnedSection.tsx";
import { collectPinnedItems, type PinnedBoardItem } from "./conversation/pin/pinned-items.ts";
import { ProjectSection } from "./agents/ProjectSection.tsx";
import {
  SidebarTabsPanel, isIssueTargetInScope, resolveEffectiveProjectId, type SidebarTabId,
} from "./agents/SidebarTabStrip.tsx";
import { buildTerminalTree, findProjectIdForSelection, type ProjectTreeSection } from "./agents/terminal-tree.ts";
import { IssueDetailView } from "./gh/IssueDetailView.tsx";
import type { SelectedIssueTarget } from "./gh/use-issue-detail.ts";
import { PlainTerminalDetailView } from "./terminals/TerminalScreenView.tsx";

export type BoardSelection =
  | { readonly kind: "agent"; readonly agentId: AgentId }
  | { readonly kind: "terminal"; readonly terminalId: TerminalId };

export interface BoardAlertsProps {
  readonly locale: Locale; readonly versionMismatch: boolean;
  readonly activeError: BoardApiErrorCode | null; readonly onDismissError: () => void;
}

export function BoardAlerts(props: BoardAlertsProps): ReactElement | null {
  if (props.versionMismatch) {
    return (
      <div className="alert-banner alert-banner--warning" role="alert">
        <span className="alert-banner-message">{t(props.locale, "board.version_mismatch_banner")}</span>
      </div>
    );
  }
  if (props.activeError === null) return null;
  return (
    <div className="alert-banner alert-banner--error" role="alert" data-testid="error-banner">
      <span className="alert-banner-message">{formatBoardApiError(props.locale, props.activeError)}</span>
      <button type="button" className="alert-dismiss-button" onClick={props.onDismissError}>
        {t(props.locale, "board.error_banner_dismiss")}
      </button>
    </div>
  );
}

function StateCard(props: {
  readonly testId: string; readonly title?: LocalizedText; readonly body: LocalizedText;
  readonly commandHint?: LocalizedText; readonly quiet?: boolean;
}): ReactElement {
  return (
    <section className={`state-card${props.quiet === true ? " state-card--quiet" : ""}`} data-testid={props.testId}>
      {props.title !== undefined ? <h2 className="state-card-title">{props.title}</h2> : null}
      <p className="state-card-body">{props.body}</p>
      {props.commandHint !== undefined ? <code className="command-snippet">{props.commandHint}</code> : null}
    </section>
  );
}

function findAgentInProjects(projects: readonly ProjectGroup[], agentId: AgentId): AgentSummary | null {
  for (const group of projects) for (const agent of group.agents) if (agent.id === agentId) return agent;
  return null;
}

function findTerminalInProjects(projects: readonly ProjectGroup[], terminalId: TerminalId): PlainTerminalSummary | null {
  for (const group of projects) for (const term of group.terminals ?? []) if (term.id === terminalId) return term;
  return null;
}

export interface BoardMainViewProps {
  readonly locale: Locale; readonly apiBundle: BoardApiClientBundle; readonly ownerSendClient: OwnerSendClient;
  readonly conversationStreamAdapter: ConversationStreamAdapter;
  readonly terminalScreenStreamAdapter: TerminalScreenStreamAdapter;
  readonly questionsController: QuestionsController; readonly quotesController: QuoteDraftsController;
  readonly isExchanging: boolean; readonly isAuthenticated: boolean;
  readonly versionMismatch: boolean; readonly isWideViewport: boolean;
  readonly sidebarHeader: ReactElement | null; readonly alertsNode?: ReactElement | null;
  readonly snapshot: BoardStoreSnapshot; readonly referenceNowMs: number; readonly selection: BoardSelection | null;
  readonly onSelectAgent: (agent: AgentSummary) => void; readonly onSelectAgentId?: (agentId: AgentId) => void;
  readonly onMarkReadAgent: (agent: AgentSummary) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onSelectTerminal: (terminal: PlainTerminalSummary) => void; readonly onClearSelection: () => void;
  readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void;
}

function toggleIdInSet(prev: ReadonlySet<string>, toggleId: string): ReadonlySet<string> {
  const next = new Set(prev);
  if (next.has(toggleId)) next.delete(toggleId); else next.add(toggleId);
  return next;
}

function addIdToSet(prev: ReadonlySet<string>, id: string): ReadonlySet<string> {
  if (prev.has(id)) return prev;
  const next = new Set(prev); next.add(id); return next;
}

function selectionKeyOf(selection: BoardSelection | null): string | null {
  if (selection === null) return null;
  return selection.kind === "agent" ? `agent:${selection.agentId}` : `terminal:${selection.terminalId}`;
}

interface BoardProjectListProps extends BoardMainViewProps {
  readonly isSidebar: boolean; readonly pinnedItems: readonly PinnedBoardItem[];
  readonly sections: readonly ProjectTreeSection[];
  readonly expandedProjectIds: ReadonlySet<string>; readonly expandedToggleIds: ReadonlySet<string>;
  readonly onToggleProject: (projectId: ProjectId) => void; readonly onTogglePlainGroup: (toggleId: string) => void;
}

function BoardProjectList(props: BoardProjectListProps): ReactElement {
  const selectedAgentId = props.selection?.kind === "agent" ? props.selection.agentId : null;
  const selectedTerminalId = props.selection?.kind === "terminal" ? props.selection.terminalId : null;
  const pinOpts = props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {};
  const renameOpts = props.onRenameAgent !== undefined ? { onRenameAgent: props.onRenameAgent } : {};
  return (
    <div className="project-grid" data-testid={props.isSidebar ? "sidebar-project-list" : "project-list"}>
      <PinnedSection
        locale={props.locale} items={props.pinnedItems} isSidebar={props.isSidebar}
        referenceNowMs={props.referenceNowMs} selectedAgentId={selectedAgentId} selectedTerminalId={selectedTerminalId}
        onSelectAgent={props.onSelectAgent} onMarkReadAgent={props.onMarkReadAgent}
        onSelectTerminal={props.onSelectTerminal} {...pinOpts}
      />
      {props.sections.map((section) => (
        <ProjectSection
          key={section.project.id} locale={props.locale} section={section} isSidebar={props.isSidebar}
          isProjectExpanded={!props.isSidebar || props.expandedProjectIds.has(section.project.id)}
          expandedToggleIds={props.expandedToggleIds} referenceNowMs={props.referenceNowMs}
          selectedAgentId={selectedAgentId} selectedTerminalId={selectedTerminalId}
          onToggleProject={props.onToggleProject} onTogglePlainGroup={props.onTogglePlainGroup}
          onSelectAgent={props.onSelectAgent} onMarkReadAgent={props.onMarkReadAgent}
          onSelectTerminal={props.onSelectTerminal} {...renameOpts} {...pinOpts}
        />
      ))}
    </div>
  );
}

function BoardDetailStage(props: { readonly main: BoardMainViewProps; readonly selection: BoardSelection }): ReactElement {
  const { main, selection } = props;
  if (selection.kind === "agent") {
    return (
      <ConversationView
        key={selection.agentId} locale={main.locale} apiBundle={main.apiBundle}
        ownerSendClient={main.ownerSendClient} conversationStreamAdapter={main.conversationStreamAdapter}
        terminalScreenStreamAdapter={main.terminalScreenStreamAdapter}
        questionsController={main.questionsController} quotesController={main.quotesController}
        referenceNowMs={main.referenceNowMs}
        agentId={selection.agentId} agent={findAgentInProjects(main.snapshot.projects, selection.agentId)}
        onBack={main.onClearSelection} onUnauthorized={main.onUnauthorized} onVersionMismatch={main.onVersionMismatch}
      />
    );
  }
  return (
    <PlainTerminalDetailView
      key={selection.terminalId} locale={main.locale} apiBundle={main.apiBundle}
      terminalScreenStreamAdapter={main.terminalScreenStreamAdapter}
      terminalId={selection.terminalId} terminal={findTerminalInProjects(main.snapshot.projects, selection.terminalId)}
      onBack={main.onClearSelection} onUnauthorized={main.onUnauthorized} onVersionMismatch={main.onVersionMismatch}
    />
  );
}

function renderNonWorkspaceView(props: BoardMainViewProps): ReactElement | null {
  if (props.isExchanging) {
    return <StateCard testId="auth-exchanging" title={t(props.locale, "board.auth_exchanging_title")} body={t(props.locale, "board.auth_exchanging_body")} />;
  }
  if (!props.isAuthenticated) {
    return <StateCard testId="auth-required" title={t(props.locale, "board.auth_required_title")} body={t(props.locale, "board.auth_required_body")} commandHint={t(props.locale, "board.auth_command_hint")} />;
  }
  if (!props.snapshot.hasSnapshot && !props.versionMismatch) {
    return <StateCard testId="board-loading" body={t(props.locale, "board.loading_agents")} quiet />;
  }
  if (props.snapshot.projects.length === 0 && props.selection === null) {
    return <StateCard testId="board-empty" title={t(props.locale, "board.empty_title")} body={t(props.locale, "board.empty_body")} quiet />;
  }
  return null;
}

function useSidebarProjectExpandState(sections: readonly ProjectTreeSection[], selection: BoardSelection | null) {
  const [expandedProjectIds, setExpandedProjectIds] = useState<ReadonlySet<string>>(() => new Set());
  const [prevSelectionKey, setPrevSelectionKey] = useState<string | null>(null);
  const selectionKey = selectionKeyOf(selection);
  const ownerProjectId = useMemo(
    () => (selection === null ? null : findProjectIdForSelection(sections, selection)),
    [sections, selection],
  );
  if (selectionKey === null && prevSelectionKey !== null) {
    setPrevSelectionKey(null);
  } else if (selectionKey !== null && ownerProjectId !== null && selectionKey !== prevSelectionKey) {
    setPrevSelectionKey(selectionKey);
    if (!expandedProjectIds.has(ownerProjectId)) setExpandedProjectIds((prev) => addIdToSet(prev, ownerProjectId));
  }
  const toggleProject = useCallback((projectId: ProjectId): void => {
    setExpandedProjectIds((prev) => toggleIdInSet(prev, projectId));
  }, []);
  return { expandedProjectIds, toggleProject };
}

function useSidebarTabsState(props: BoardMainViewProps) {
  const [activeTab, setActiveTab] = useState<SidebarTabId>("conversations");
  const [filterProjectId, setFilterProjectId] = useState<ProjectId | null>(null);
  const [rawSelectedIssue, setRawSelectedIssue] = useState<SelectedIssueTarget | null>(null);
  const selectedProjectId = resolveEffectiveProjectId(props.snapshot.projects, filterProjectId);
  const selectedIssue =
    rawSelectedIssue !== null && isIssueTargetInScope(props.snapshot.projects, selectedProjectId, rawSelectedIssue)
      ? rawSelectedIssue : null;
  if (rawSelectedIssue !== null && selectedIssue === null) setRawSelectedIssue(null);
  const { isWideViewport, selection, onClearSelection, onUnauthorized } = props;
  useEffect(() => {
    if (!isWideViewport && selectedIssue !== null && selection !== null) onClearSelection();
  }, [isWideViewport, onClearSelection, selectedIssue, selection]);
  const handleUnauthorized = useCallback((): void => { setRawSelectedIssue(null); onUnauthorized(); }, [onUnauthorized]);
  const handleSelectProjectId = useCallback((nextProjectId: ProjectId | null): void => {
    setFilterProjectId(nextProjectId);
    setRawSelectedIssue((prev) => (prev !== null && nextProjectId !== null && prev.projectId !== nextProjectId ? null : prev));
  }, []);
  const handleSelectIssue = useCallback((target: SelectedIssueTarget): void => {
    setRawSelectedIssue(target);
    if (!isWideViewport && selection !== null) onClearSelection();
  }, [isWideViewport, onClearSelection, selection]);
  const closeIssueDetail = useCallback((): void => {
    setRawSelectedIssue(null);
    if (!isWideViewport && selection !== null) onClearSelection();
  }, [isWideViewport, onClearSelection, selection]);
  return {
    activeTab, onSelectTab: setActiveTab, locale: props.locale, projects: props.snapshot.projects,
    selectedProjectId, onSelectProjectId: handleSelectProjectId,
    selectedIssue, onSelectIssue: handleSelectIssue, setSelectedIssue: setRawSelectedIssue, closeIssueDetail,
    apiBundle: props.apiBundle, referenceNowMs: props.referenceNowMs,
    onUnauthorized: handleUnauthorized, onVersionMismatch: props.onVersionMismatch,
  };
}

function usePendingSidebarRowFocus(
  selection: BoardSelection | null,
  sidebarRef: React.RefObject<HTMLElement | null>,
): () => void {
  const pendingRef = useRef(false);
  useEffect(() => {
    if (selection === null) { pendingRef.current = false; return; }
    if (!pendingRef.current) return;
    pendingRef.current = false;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const selectedRow = sidebarRef.current?.querySelector('[role="treeitem"][aria-selected="true"]');
    if (selectedRow instanceof HTMLElement) selectedRow.focus();
  }, [selection, sidebarRef]);
  return () => { if (selection === null) pendingRef.current = true; };
}

export function BoardMainView(props: BoardMainViewProps): ReactElement {
  const [expandedToggleIds, setExpandedToggleIds] = useState<ReadonlySet<string>>(() => new Set());
  const sidebarTabs = useSidebarTabsState(props);
  const sidebarRef = useRef<HTMLElement>(null);
  const markPendingFocus = usePendingSidebarRowFocus(props.selection, sidebarRef);
  const sections = useMemo(() => buildTerminalTree(props.snapshot.projects), [props.snapshot.projects]);
  const pinnedItems = useMemo(() => collectPinnedItems(props.snapshot.projects), [props.snapshot.projects]);
  const { expandedProjectIds, toggleProject } = useSidebarProjectExpandState(sections, props.selection);
  const togglePlainGroup = useCallback((id: string): void => { setExpandedToggleIds((p) => toggleIdInSet(p, id)); }, []);

  const nonWorkspace = renderNonWorkspaceView(props);
  if (nonWorkspace !== null) return nonWorkspace;

  const handleSelectAgent = (agent: AgentSummary): void => {
    sidebarTabs.setSelectedIssue(null); markPendingFocus(); props.onSelectAgent(agent);
  };
  const handleSelectTerminal = (terminal: PlainTerminalSummary): void => {
    sidebarTabs.setSelectedIssue(null); markPendingFocus(); props.onSelectTerminal(terminal);
  };
  const handleOpenIssueAgent = (agentId: AgentId): void => {
    sidebarTabs.setSelectedIssue(null); sidebarTabs.onSelectTab("conversations");
    const agent = findAgentInProjects(props.snapshot.projects, agentId);
    if (agent !== null) handleSelectAgent(agent); else props.onSelectAgentId?.(agentId);
  };
  const listProps = {
    ...props, pinnedItems, sections, expandedProjectIds, expandedToggleIds,
    onToggleProject: toggleProject, onTogglePlainGroup: togglePlainGroup,
    onSelectAgent: handleSelectAgent, onSelectTerminal: handleSelectTerminal,
  };
  const issueDetailNode = sidebarTabs.selectedIssue !== null ? (
    <IssueDetailView
      locale={props.locale} apiBundle={props.apiBundle} target={sidebarTabs.selectedIssue}
      projects={props.snapshot.projects} onClose={sidebarTabs.closeIssueDetail}
      onOpenAgent={handleOpenIssueAgent}
      onUnauthorized={sidebarTabs.onUnauthorized} onVersionMismatch={props.onVersionMismatch}
    />
  ) : null;

  if (!props.isWideViewport && (props.selection === null || issueDetailNode !== null)) {
    return (
      <div className="board-narrow-home">
        <div hidden={issueDetailNode !== null}>
          <SidebarTabsPanel {...sidebarTabs} renderConversations={() => <BoardProjectList {...listProps} isSidebar={false} />} />
        </div>
        {issueDetailNode}
      </div>
    );
  }
  return (
    <div className="board-workspace" data-testid="board-workspace">
      <aside ref={sidebarRef} className="board-sidebar">
        {props.sidebarHeader}
        <SidebarTabsPanel {...sidebarTabs} renderConversations={() => <BoardProjectList {...listProps} isSidebar />} />
      </aside>
      <div className="board-detail-stage">
        {props.alertsNode ?? null}
        {issueDetailNode ?? (props.selection === null
          ? <BoardProjectList {...listProps} isSidebar={false} />
          : <BoardDetailStage main={props} selection={props.selection} />)}
      </div>
    </div>
  );
}
