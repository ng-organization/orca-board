import type {
  AgentId, AgentSummary, PlainTerminalSummary, ProjectGroup, ProjectId, TerminalId,
} from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useCallback, useMemo, useRef, useState, type ReactElement, type RefObject } from "react";
import { BoardListDrawer } from "./agents/shell/BoardListDrawer.tsx";
import { DesktopEmptySelection } from "./agents/shell/DesktopEmptySelection.tsx";
import {
  MobileDrawerContext, hasWaitingAgentOtherThan, type MobileDrawerController,
} from "./agents/shell/MobileDrawerContext.tsx";
import type { SafeJsxChildren } from "./agents/shell/ShellDrawer.tsx";
import { SidebarBottomEntries } from "./agents/shell/SidebarBottomEntries.tsx";
import { SidebarHeader } from "./agents/shell/SidebarHeader.tsx";
import { SidebarTabsPanel } from "./agents/sidebar/SidebarTabStrip.tsx";
import {
  toggleIdInSet, usePendingSidebarRowFocus, useSidebarProjectExpandState, useSidebarTabsState,
  type SidebarTabsController, type WorkspaceSelection,
} from "./agents/sidebar/use-sidebar-workspace.ts";
import type { BoardStoreSnapshot } from "./agents/state/board-store.ts";
import { ProjectSection } from "./agents/tree/ProjectSection.tsx";
import { buildTerminalTree, type ProjectTreeSection } from "./agents/tree/terminal-tree.ts";
import type { QuoteDraftsController } from "./conversation/composer/composer-quote-format.ts";
import type { OwnerSendClient } from "./conversation/composer/owner-send-client.ts";
import { ConversationView } from "./conversation/messages/ConversationView.tsx";
import { PinnedSection } from "./conversation/pin/PinnedSection.tsx";
import { collectPinnedItems, type PinnedBoardItem } from "./conversation/pin/pinned-items.ts";
import type { ConversationStreamAdapter } from "./conversation/session/conversation-stream.ts";
import { IssueDetailView } from "./gh/issues/IssueDetailView.tsx";
import { PairingTopBar } from "./pairing/exchange/PairingPage.tsx";
import type { QuestionsController } from "./questions/use-questions.ts";
import type { BoardApiClientBundle } from "./shared/api/api-client.ts";
import { PlainTerminalDetailView } from "./terminals/screen/TerminalScreenView.tsx";
import type { TerminalScreenStreamAdapter } from "./terminals/screen/terminal-screen-stream.ts";

export type BoardSelection = WorkspaceSelection;

function StateCard(props: {
  readonly testId: string; readonly title?: LocalizedText; readonly body: LocalizedText;
  readonly quiet?: boolean;
}): ReactElement {
  return (
    <section className={`state-card${props.quiet === true ? " state-card--quiet" : ""}`} data-testid={props.testId}>
      {props.title !== undefined ? <h2 className="state-card-title">{props.title}</h2> : null}
      <p className="state-card-body">{props.body}</p>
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
  readonly pairingView: ReactElement; readonly devicesView?: ReactElement | null;
  readonly isDevicesOpen: boolean; readonly onOpenDevices: () => void; readonly onCloseDevices?: () => void;
  readonly onToggleLocale: () => void; readonly isDisconnected: boolean;
  readonly versionMismatch: boolean; readonly isWideViewport: boolean;
  readonly alertsNode?: ReactElement | null;
  readonly snapshot: BoardStoreSnapshot; readonly referenceNowMs: number; readonly selection: BoardSelection | null;
  readonly onSelectAgent: (agent: AgentSummary) => void; readonly onSelectAgentId?: (agentId: AgentId) => void;
  readonly onMarkReadAgent: (agent: AgentSummary) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onSelectTerminal: (terminal: PlainTerminalSummary) => void; readonly onClearSelection: () => void;
  readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void;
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

function NarrowListChrome(props: { readonly main: BoardMainViewProps; readonly children: SafeJsxChildren }): ReactElement {
  const { main } = props;
  return (
    <div className="board-narrow-home">
      <SidebarHeader locale={main.locale} waitingAgentCount={main.snapshot.waitingAgentCount} isDisconnected={main.isDisconnected} />
      <div className="board-narrow-home-body">{props.children}</div>
      <SidebarBottomEntries locale={main.locale} isDevicesOpen={main.isDevicesOpen} onOpenDevices={main.onOpenDevices} onToggleLocale={main.onToggleLocale} />
    </div>
  );
}

function renderNonWorkspaceView(props: BoardMainViewProps): ReactElement | null {
  if (props.isExchanging) {
    return (
      <div className="pairing-page-shell">
        <PairingTopBar locale={props.locale} onToggleLocale={props.onToggleLocale} />
        <StateCard testId="auth-exchanging" title={t(props.locale, "board.auth_exchanging_title")} body={t(props.locale, "board.auth_exchanging_body")} />
      </div>
    );
  }
  if (!props.isAuthenticated) return props.pairingView;
  const activeDevicesView = props.devicesView ?? null;
  const isLoading = !props.snapshot.hasSnapshot && !props.versionMismatch;
  if (activeDevicesView !== null && (!props.isWideViewport || isLoading)) {
    return <div className="board-narrow-home">{activeDevicesView}</div>;
  }
  if (isLoading) {
    return (
      <NarrowListChrome main={props}>
        <StateCard testId="board-loading" body={t(props.locale, "board.loading_agents")} quiet />
      </NarrowListChrome>
    );
  }
  if (!props.isWideViewport && props.snapshot.projects.length === 0 && props.selection === null && activeDevicesView === null) {
    return (
      <NarrowListChrome main={props}>
        <StateCard testId="board-empty" title={t(props.locale, "board.empty_title")} body={t(props.locale, "board.empty_body")} quiet />
      </NarrowListChrome>
    );
  }
  return null;
}

function renderStageBody(props: BoardMainViewProps, issueDetailNode: ReactElement | null): ReactElement {
  if (props.devicesView !== undefined && props.devicesView !== null) return props.devicesView;
  if (issueDetailNode !== null) return issueDetailNode;
  if (props.selection !== null) return <BoardDetailStage main={props} selection={props.selection} />;
  if (props.snapshot.projects.length === 0) {
    return <StateCard testId="board-empty" title={t(props.locale, "board.empty_title")} body={t(props.locale, "board.empty_body")} quiet />;
  }
  return <DesktopEmptySelection locale={props.locale} />;
}

function NarrowListOrIssueView(props: {
  readonly main: BoardMainViewProps; readonly sidebarTabs: SidebarTabsController;
  readonly listProps: Omit<BoardProjectListProps, "isSidebar">; readonly issueDetailNode: ReactElement | null;
}): ReactElement {
  const { main, sidebarTabs, listProps, issueDetailNode } = props;
  if (issueDetailNode !== null) {
    return (
      <div className="board-narrow-home">
        <div hidden><SidebarTabsPanel {...sidebarTabs} renderConversations={() => <BoardProjectList {...listProps} isSidebar={false} />} /></div>
        {issueDetailNode}
      </div>
    );
  }
  return (
    <NarrowListChrome main={main}>
      <SidebarTabsPanel {...sidebarTabs} renderConversations={() => <BoardProjectList {...listProps} isSidebar={false} />} />
    </NarrowListChrome>
  );
}

function DesktopSidebar(props: {
  readonly main: BoardMainViewProps; readonly sidebarRef: RefObject<HTMLElement | null>;
  readonly sidebarTabs: SidebarTabsController; readonly listProps: Omit<BoardProjectListProps, "isSidebar">;
}): ReactElement {
  const { main, sidebarRef, sidebarTabs, listProps } = props;
  return (
    <aside ref={sidebarRef} className="board-sidebar">
      <SidebarHeader locale={main.locale} waitingAgentCount={main.snapshot.waitingAgentCount} isDisconnected={main.isDisconnected} />
      <div className="board-sidebar-scroll">
        {main.snapshot.projects.length > 0 ? <SidebarTabsPanel {...sidebarTabs} renderConversations={() => <BoardProjectList {...listProps} isSidebar />} /> : null}
      </div>
      <SidebarBottomEntries locale={main.locale} isDevicesOpen={main.isDevicesOpen} onOpenDevices={main.onOpenDevices} onToggleLocale={main.onToggleLocale} />
    </aside>
  );
}

function useMainListModel(props: BoardMainViewProps, closeDrawer: () => void, markPendingFocus: () => void) {
  const [expandedToggleIds, setExpandedToggleIds] = useState<ReadonlySet<string>>(() => new Set());
  const sidebarTabs = useSidebarTabsState({
    locale: props.locale, projects: props.snapshot.projects, apiBundle: props.apiBundle,
    referenceNowMs: props.referenceNowMs, isWideViewport: props.isWideViewport,
    selection: props.selection, onClearSelection: props.onClearSelection,
    onCloseDevices: props.onCloseDevices, onUnauthorized: props.onUnauthorized,
    onVersionMismatch: props.onVersionMismatch, onCloseDrawer: closeDrawer,
  });
  const sections = useMemo(() => buildTerminalTree(props.snapshot.projects), [props.snapshot.projects]);
  const pinnedItems = useMemo(() => collectPinnedItems(props.snapshot.projects), [props.snapshot.projects]);
  const { expandedProjectIds, toggleProject } = useSidebarProjectExpandState(sections, pinnedItems, props.selection);
  const togglePlainGroup = useCallback((id: string): void => { setExpandedToggleIds((p) => toggleIdInSet(p, id)); }, []);
  const handleSelectAgent = (agent: AgentSummary): void => {
    closeDrawer(); props.onCloseDevices?.(); sidebarTabs.setSelectedIssue(null); markPendingFocus(); props.onSelectAgent(agent);
  };
  const handleSelectTerminal = (terminal: PlainTerminalSummary): void => {
    closeDrawer(); props.onCloseDevices?.(); sidebarTabs.setSelectedIssue(null); markPendingFocus(); props.onSelectTerminal(terminal);
  };
  const handleOpenIssueAgent = (agentId: AgentId): void => {
    closeDrawer(); props.onCloseDevices?.(); sidebarTabs.setSelectedIssue(null); sidebarTabs.onSelectTab("conversations");
    const agent = findAgentInProjects(props.snapshot.projects, agentId);
    if (agent !== null) handleSelectAgent(agent); else props.onSelectAgentId?.(agentId);
  };
  const listProps = {
    ...props, pinnedItems, sections, expandedProjectIds, expandedToggleIds,
    onToggleProject: toggleProject, onTogglePlainGroup: togglePlainGroup,
    onSelectAgent: handleSelectAgent, onSelectTerminal: handleSelectTerminal,
  };
  return { sidebarTabs, listProps, handleOpenIssueAgent };
}

function canOpenMobileDrawer(props: BoardMainViewProps, hasActiveIssue: boolean): boolean {
  if (props.isWideViewport || !props.isAuthenticated || props.isExchanging) return false;
  if (!props.snapshot.hasSnapshot && !props.versionMismatch) return false;
  if (props.isDevicesOpen || (props.devicesView ?? null) !== null) return false;
  return props.selection !== null && !hasActiveIssue;
}

export function BoardMainView(props: BoardMainViewProps): ReactElement {
  const [isDrawerOpen, setIsDrawerOpen] = useState<boolean>(false);
  const closeDrawer = useCallback((): void => { setIsDrawerOpen(false); }, []);
  const sidebarRef = useRef<HTMLElement>(null);
  const markPendingFocus = usePendingSidebarRowFocus(props.selection, sidebarRef, props.isWideViewport);
  const { sidebarTabs, listProps, handleOpenIssueAgent } = useMainListModel(props, closeDrawer, markPendingFocus);
  const activeIssue = sidebarTabs.selectedIssue ?? null;
  const canRenderDrawer = canOpenMobileDrawer(props, activeIssue !== null);
  if (!canRenderDrawer && isDrawerOpen) setIsDrawerOpen(false);
  const currentAgentId = props.selection?.kind === "agent" ? props.selection.agentId : null;
  const hasOtherWaiting = useMemo(() => hasWaitingAgentOtherThan(props.snapshot.projects, currentAgentId), [currentAgentId, props.snapshot.projects]);
  const drawerController = useMemo<MobileDrawerController>(
    () => ({ hasOtherWaitingAgent: hasOtherWaiting, isDisconnected: props.isDisconnected, onOpenDrawer: () => { setIsDrawerOpen(true); } }),
    [hasOtherWaiting, props.isDisconnected],
  );
  const nonWorkspace = renderNonWorkspaceView(props);
  if (nonWorkspace !== null) return nonWorkspace;
  const issueDetailNode = activeIssue !== null ? (
    <IssueDetailView
      locale={props.locale} apiBundle={props.apiBundle} target={activeIssue} projects={props.snapshot.projects}
      onClose={sidebarTabs.closeIssueDetail} onOpenAgent={handleOpenIssueAgent} onUnauthorized={sidebarTabs.onUnauthorized} onVersionMismatch={props.onVersionMismatch}
    />
  ) : null;
  if (!props.isWideViewport && (props.selection === null || issueDetailNode !== null)) {
    return <NarrowListOrIssueView main={props} sidebarTabs={sidebarTabs} listProps={listProps} issueDetailNode={issueDetailNode} />;
  }
  return (
    <MobileDrawerContext value={props.isWideViewport ? null : drawerController}>
      <div className="board-workspace" data-testid="board-workspace">
        {props.isWideViewport ? <DesktopSidebar main={props} sidebarRef={sidebarRef} sidebarTabs={sidebarTabs} listProps={listProps} /> : null}
        <div className="board-detail-stage">
          {props.isWideViewport ? (props.alertsNode ?? null) : null}
          {renderStageBody(props, issueDetailNode)}
        </div>
      </div>
      {canRenderDrawer ? (
        <BoardListDrawer
          open={isDrawerOpen} onOpenChange={setIsDrawerOpen} locale={props.locale}
          waitingAgentCount={props.snapshot.waitingAgentCount} isDisconnected={props.isDisconnected}
          isDevicesOpen={props.isDevicesOpen}
          onOpenDevices={() => { closeDrawer(); props.onOpenDevices(); }} onToggleLocale={props.onToggleLocale}
        >
          <SidebarTabsPanel {...sidebarTabs} renderConversations={() => <BoardProjectList {...listProps} isSidebar={false} />} />
        </BoardListDrawer>
      ) : null}
    </MobileDrawerContext>
  );
}
