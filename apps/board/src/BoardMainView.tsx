import type { AgentId, AgentSummary, PlainTerminalSummary, ProjectGroup, ProjectId, TerminalId } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from "react";
import { useScopedRecentErrorsNav, type RecentErrorsViewModel } from "./agents/alerts/use-recent-errors-nav.ts";
import { BoardEmptyState } from "./agents/shell/BoardEmptyState.tsx";
import { BoardListDrawer } from "./agents/shell/BoardListDrawer.tsx";
import { BoardStateCard, DesktopSidebarChrome, NarrowListChrome, type SidebarChromeNavHandlers } from "./agents/sidebar/BoardSidebarChrome.tsx";
import { DesktopEmptySelection } from "./agents/shell/DesktopEmptySelection.tsx";
import { AlertMobileDrawerContext, MobileDrawerContext, OverviewWaitingCountContext, hasWaitingAgentOtherThan, type MobileDrawerController } from "./agents/shell/MobileDrawerContext.tsx";
import { PhoneBottomBar } from "./agents/bottom-nav/PhoneBottomBar.tsx";
import { isMainStageSubpage, renderMainStageSubpage, toBottomNavEntry, type MainStageAsksModel, type MainStageOverviewModel, type MainStagePage } from "./agents/sidebar/MainStageSubpage.tsx";
import { toggleIdInSet, useMainSubpagesState, usePendingSidebarRowFocus, useSidebarProjectExpandState, type MainSubpagesController, type WorkspaceSelection } from "./agents/sidebar/use-sidebar-workspace.ts";
import { useSwipeOpenDrawer } from "./agents/sidebar/use-swipe-open-drawer.ts";
import type { BoardStoreSnapshot } from "./agents/state/board-store.ts";
import { PendingApprovalsContext, usePendingApprovalsByAgent } from "./agents/tree/approval-activity.ts";
import { projectDisplayName } from "./agents/tree/ProjectRowHeader.tsx";
import { ProjectSection } from "./agents/tree/ProjectSection.tsx";
import { buildTerminalTree, type ProjectTreeSection } from "./agents/tree/terminal-tree.ts";
import { resolveCurrentVisibleAgentId } from "./alerts/page-alert-summary.ts";
import { questionFocus } from "./alerts/question-focus.ts";
import { createBoardNavHandlers } from "./agents/sidebar/board-main-view-navigation.ts";
import type { QuoteDraftsController } from "./conversation/composer/composer-quote-format.ts";
import { ConversationView } from "./conversation/messages/ConversationView.tsx";
import type { ConversationPageCache } from "./conversation/session/conversation-page-cache.ts";
import type { ConversationStreamAdapter } from "./conversation/session/conversation-stream.ts";
import { IssueDetailView } from "./gh/issues/IssueDetailView.tsx";
import type { QuestionsController } from "./questions/use-questions.ts";
import type { BoardApiClientBundle } from "./shared/api/api-client.ts";
import { RecentErrorsNavigationContext } from "./shared/errors/recent-errors-context.ts";
import { discardHeldTerminalComposition } from "./terminals/input/TerminalInputProxy.tsx";
import { PlainTerminalDetailView, TerminalInputPausedContext } from "./terminals/screen/TerminalScreenView.tsx";
import type { TerminalScreenStreamAdapter } from "./terminals/screen/terminal-screen-stream.ts";
import { useWorkOverview } from "./work-groups/use-work-overview.ts";

export type BoardSelection = WorkspaceSelection;

function findAgentEntryInProjects(projects: readonly ProjectGroup[], agentId: AgentId) {
  for (const group of projects) {
    for (const agent of group.agents) {
      if (agent.id === agentId) return { agent, projectName: group.kind === "other" || group.kind === "resolving" ? null : group.name };
    }
  }
  return { agent: null, projectName: null };
}

function isApprovalOrAnswerWaiting(agent: AgentSummary): boolean {
  return agent.status === "waiting" && (agent.waitingKind === "approval" || agent.waitingKind === "answer");
}

function countApprovalOrAnswerWaiting(projects: readonly ProjectGroup[]): number {
  let count = 0;
  for (const group of projects) {
    for (const agent of group.agents) {
      if (isApprovalOrAnswerWaiting(agent)) count += 1;
    }
  }
  return count;
}

function findFirstWaitingAgent(projects: readonly ProjectGroup[]): AgentSummary | null {
  for (const group of projects) {
    for (const agent of group.agents) {
      if (isApprovalOrAnswerWaiting(agent)) return agent;
    }
  }
  return null;
}

function findTerminalEntryInProjects(locale: Locale, projects: readonly ProjectGroup[], terminalId: TerminalId) {
  for (const group of projects) {
    for (const term of group.terminals ?? []) if (term.id === terminalId) return { terminal: term, projectName: projectDisplayName(locale, group) };
  }
  return { terminal: null, projectName: null };
}

export interface BoardMainViewProps {
  readonly locale: Locale; readonly apiBundle: BoardApiClientBundle;
  readonly conversationStreamAdapter: ConversationStreamAdapter; readonly conversationCache?: ConversationPageCache | undefined; readonly terminalScreenStreamAdapter: TerminalScreenStreamAdapter;
  readonly questionsController: QuestionsController; readonly quotesController: QuoteDraftsController;
  readonly isAuthenticated: boolean; readonly pairingView: ReactElement; readonly devicesView?: ReactElement | null;
  readonly activeMainPage: MainStagePage | null;
  readonly onOpenMainPage: (page: MainStagePage) => void; readonly onCloseMainPage: () => void;
  readonly recentErrors?: RecentErrorsViewModel | undefined;
  readonly onToggleLocale: () => void; readonly isDisconnected: boolean; readonly isForegroundQuiet?: boolean | undefined;
  readonly versionMismatch: boolean; readonly isWideViewport: boolean;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly snapshot: BoardStoreSnapshot; readonly referenceNowMs: number;
  readonly selection: BoardSelection | null; readonly isAutoSelection?: boolean;
  readonly onSelectAgent: (agent: AgentSummary) => void; readonly onSelectAgentId?: (agentId: AgentId) => void;
  readonly onMarkReadAgent: (agent: AgentSummary) => void;
  readonly onRenameAgent?: (agent: AgentSummary, name: string) => Promise<void>;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly onSelectTerminal: (terminal: PlainTerminalSummary) => void; readonly onClearSelection: () => void;
  readonly onComposerDraftChange?: ((hasDraft: boolean) => void) | undefined;
  readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void;
}

interface BoardProjectListProps extends BoardMainViewProps {
  readonly isSidebar: boolean; readonly sections: readonly ProjectTreeSection[];
  readonly expandedProjectIds: ReadonlySet<string>; readonly expandedToggleIds: ReadonlySet<string>;
  readonly onToggleProject: (projectId: ProjectId) => void; readonly onTogglePlainGroup: (toggleId: string) => void;
}

function BoardProjectList(props: BoardProjectListProps): ReactElement {
  const activeSelection = props.activeMainPage === null ? props.selection : null;
  const selectedAgentId = activeSelection?.kind === "agent" ? activeSelection.agentId : null;
  const selectedTerminalId = activeSelection?.kind === "terminal" ? activeSelection.terminalId : null;
  const pendingApprovals = usePendingApprovalsByAgent(props.questionsController.snapshot.questions);
  const pinOpts = props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {};
  const renameOpts = props.onRenameAgent !== undefined ? { onRenameAgent: props.onRenameAgent } : {};
  return (
    <PendingApprovalsContext value={pendingApprovals}>
      <div className="flex min-w-0 flex-col gap-2" data-testid={props.isSidebar ? "sidebar-project-list" : "project-list"}>
        {props.sections.map((section) => (
          <ProjectSection
            key={section.project.id} locale={props.locale} section={section} isSidebar={props.isSidebar}
            isProjectExpanded={props.expandedProjectIds.has(section.project.id)} expandedToggleIds={props.expandedToggleIds}
            referenceNowMs={props.referenceNowMs} selectedAgentId={selectedAgentId} selectedTerminalId={selectedTerminalId}
            onToggleProject={props.onToggleProject} onTogglePlainGroup={props.onTogglePlainGroup}
            onSelectAgent={props.onSelectAgent} onMarkReadAgent={props.onMarkReadAgent} onSelectTerminal={props.onSelectTerminal}
            {...renameOpts} {...pinOpts}
          />
        ))}
      </div>
    </PendingApprovalsContext>
  );
}

function BoardDetailStage(props: { readonly main: BoardMainViewProps; readonly selection: BoardSelection }): ReactElement {
  const { main, selection } = props;
  if (selection.kind === "agent") {
    const agentEntry = findAgentEntryInProjects(main.snapshot.projects, selection.agentId);
    return (
      <ConversationView
        key={selection.agentId} locale={main.locale} apiBundle={main.apiBundle}
        conversationStreamAdapter={main.conversationStreamAdapter} conversationCache={main.conversationCache}
        terminalScreenStreamAdapter={main.terminalScreenStreamAdapter} questionsController={main.questionsController}
        quotesController={main.quotesController} referenceNowMs={main.referenceNowMs}
        isDisconnected={main.isDisconnected} isForegroundQuiet={main.isForegroundQuiet} alertsNode={main.alertsNode}
        {...(main.onTogglePin !== undefined ? { onTogglePin: main.onTogglePin } : {})}
        {...(main.onRenameAgent !== undefined ? { onRenameAgent: main.onRenameAgent } : {})}
        onComposerDraftChange={main.onComposerDraftChange}
        agentId={selection.agentId} agent={agentEntry.agent} projectName={agentEntry.projectName}
        onBack={main.onClearSelection} onUnauthorized={main.onUnauthorized} onVersionMismatch={main.onVersionMismatch}
      />
    );
  }
  const terminalEntry = findTerminalEntryInProjects(main.locale, main.snapshot.projects, selection.terminalId);
  return (
    <PlainTerminalDetailView
      key={selection.terminalId} locale={main.locale} apiBundle={main.apiBundle}
      terminalScreenStreamAdapter={main.terminalScreenStreamAdapter} alertsNode={main.alertsNode}
      terminalId={selection.terminalId} terminal={terminalEntry.terminal} projectName={terminalEntry.projectName}
      {...(main.onTogglePin !== undefined ? { onTogglePin: main.onTogglePin } : {})}
      onUnauthorized={main.onUnauthorized} onVersionMismatch={main.onVersionMismatch}
    />
  );
}

function isSnapshotLoading(props: Pick<BoardMainViewProps, "snapshot" | "versionMismatch">): boolean {
  return !props.snapshot.hasSnapshot && !props.versionMismatch;
}

function renderNarrowChrome(props: BoardMainViewProps, navHandlers: SidebarChromeNavHandlers, children: ReactElement, hideHeader?: boolean): ReactElement {
  return (
    <NarrowListChrome
      locale={props.locale} waitingAgentCount={props.snapshot.waitingAgentCount} isDisconnected={props.isDisconnected}
      activeBottomEntry={toBottomNavEntry(props.activeMainPage, props.isWideViewport)} isWideViewport={props.isWideViewport}
      alertsNode={props.alertsNode} navHandlers={navHandlers} onToggleLocale={props.onToggleLocale}
      {...(hideHeader === true ? { hideHeader: true } : {})}
    >
      {children}
    </NarrowListChrome>
  );
}

/** 不带左栏和右边内容区的满屏页：配对、读取中、没有 AI、手机上的对话列表。都不是就返回 null。 */
function renderFullScreenView(props: BoardMainViewProps, navHandlers: SidebarChromeNavHandlers, listProps: Omit<BoardProjectListProps, "isSidebar">): ReactElement | null {
  if (!props.isAuthenticated) return props.pairingView;
  const activeDevicesView = props.devicesView ?? null;
  const isLoading = isSnapshotLoading(props);
  if (activeDevicesView !== null && props.isWideViewport && isLoading) {
    return renderNarrowChrome(props, navHandlers, activeDevicesView, true);
  }
  if (activeDevicesView !== null || props.activeMainPage !== null) return null;
  if (isLoading) {
    return renderNarrowChrome(props, navHandlers, <BoardStateCard testId="board-loading" body={t(props.locale, "board.loading_agents")} quiet />);
  }
  if (props.isWideViewport || props.selection !== null) return null;
  return renderNarrowChrome(props, navHandlers, props.snapshot.projects.length === 0 ? <BoardEmptyState locale={props.locale} /> : <BoardProjectList {...listProps} isSidebar={false} />);
}

/** 手机上除了对话页（含它的子页）和普通终端页，每一页都有底栏。 */
function hasPhoneBottomBar(props: BoardMainViewProps, isFullScreenView: boolean): boolean {
  if (props.isWideViewport || !props.isAuthenticated) return false;
  return isFullScreenView || props.activeMainPage !== null || (props.devicesView ?? null) !== null;
}

function renderStageBody(props: BoardMainViewProps, subpages: MainSubpagesController, issueDetailNode: ReactElement | null, overview: MainStageOverviewModel, asks: MainStageAsksModel): ReactElement {
  if (props.devicesView !== undefined && props.devicesView !== null) return props.devicesView;
  const subpageNode = renderMainStageSubpage({
    activeMainPage: props.activeMainPage, locale: props.locale, projects: props.snapshot.projects,
    apiBundle: props.apiBundle, referenceNowMs: props.referenceNowMs, serverTimeOffsetMs: props.snapshot.serverTimeOffsetMs,
    overview, asks, recentErrors: props.recentErrors, subpages, issueDetailNode,
    alertsNode: props.alertsNode, onVersionMismatch: props.onVersionMismatch,
  });
  if (subpageNode !== null) return subpageNode;
  if (issueDetailNode !== null) return issueDetailNode;
  if (props.selection !== null) return <BoardDetailStage main={props} selection={props.selection} />;
  return (
    <>
      {props.alertsNode !== undefined && props.alertsNode !== null ? (
        <div className="mx-auto flex w-full max-w-(--size-desktop-content-max) min-w-0 shrink-0 flex-col">{props.alertsNode}</div>
      ) : null}
      {props.snapshot.projects.length === 0 ? <BoardEmptyState locale={props.locale} /> : <DesktopEmptySelection locale={props.locale} />}
    </>
  );
}

function renderListColumnBody(main: BoardMainViewProps, listProps: Omit<BoardProjectListProps, "isSidebar">, isSidebar: boolean): ReactElement | null {
  if (isSnapshotLoading(main)) return <BoardStateCard testId="board-loading" body={t(main.locale, "board.loading_agents")} quiet />;
  if (main.snapshot.projects.length > 0) return <BoardProjectList {...listProps} isSidebar={isSidebar} />;
  return isSidebar ? null : <BoardEmptyState locale={main.locale} />;
}

function DesktopSidebar(props: {
  readonly main: BoardMainViewProps;
  readonly sidebarRef: RefObject<HTMLElement | null>;
  readonly navHandlers: SidebarChromeNavHandlers;
  readonly listProps: Omit<BoardProjectListProps, "isSidebar">;
}): ReactElement {
  const { main, sidebarRef, navHandlers, listProps } = props;
  return (
    <DesktopSidebarChrome
      locale={main.locale}
      waitingAgentCount={main.snapshot.waitingAgentCount}
      isDisconnected={main.isDisconnected}
      activeBottomEntry={toBottomNavEntry(main.activeMainPage, main.isWideViewport)}
      sidebarRef={sidebarRef}
      navHandlers={navHandlers}
      onToggleLocale={main.onToggleLocale}
    >
      {renderListColumnBody(main, listProps, true)}
    </DesktopSidebarChrome>
  );
}

function useMainListModel(props: BoardMainViewProps, closeDrawer: () => void, markPendingFocus: () => void) {
  const [expandedToggleIds, setExpandedToggleIds] = useState<ReadonlySet<string>>(() => new Set());
  const subpages = useMainSubpagesState({
    projects: props.snapshot.projects, onUnauthorized: props.onUnauthorized,
    onCloseDrawer: closeDrawer, onOpenMainPage: props.onOpenMainPage,
  });
  const sections = useMemo(() => buildTerminalTree(props.snapshot.projects), [props.snapshot.projects]);
  const { expandedProjectIds, toggleProject } = useSidebarProjectExpandState(sections, props.selection, { isAutoSelection: props.isAutoSelection === true });
  const togglePlainGroup = useCallback((id: string): void => { setExpandedToggleIds((p) => toggleIdInSet(p, id)); }, []);
  const handleSelectAgent = (agent: AgentSummary): void => {
    const isSameAgent = props.activeMainPage === null && props.selection?.kind === "agent" && props.selection.agentId === agent.id;
    if (!isSameAgent) discardHeldTerminalComposition();
    closeDrawer(); props.onCloseMainPage(); subpages.setSelectedIssue(null); markPendingFocus(); props.onSelectAgent(agent);
  };
  const handleSelectTerminal = (terminal: PlainTerminalSummary): void => {
    const isSameTerminal = props.activeMainPage === null && props.selection?.kind === "terminal" && props.selection.terminalId === terminal.id;
    if (!isSameTerminal) discardHeldTerminalComposition();
    closeDrawer(); props.onCloseMainPage(); subpages.setSelectedIssue(null); markPendingFocus(); props.onSelectTerminal(terminal);
  };
  const handleOpenIssueAgent = (agentId: AgentId): void => {
    closeDrawer(); props.onCloseMainPage(); subpages.setSelectedIssue(null);
    const { agent } = findAgentEntryInProjects(props.snapshot.projects, agentId);
    if (agent !== null) handleSelectAgent(agent); else { discardHeldTerminalComposition(); props.onSelectAgentId?.(agentId); }
  };
  const { setSelectedIssue } = subpages;
  const resetTransientOverlays = useCallback((): void => { closeDrawer(); setSelectedIssue(null); }, [closeDrawer, setSelectedIssue]);
  const recentErrorsNav = useScopedRecentErrorsNav({
    isAuthenticated: props.isAuthenticated, isRecentErrorsActive: props.activeMainPage === "recent_errors",
    recentErrors: props.recentErrors, onBeforeNavigate: resetTransientOverlays,
  });
  const navHandlers = createBoardNavHandlers(props, resetTransientOverlays, recentErrorsNav.headerEntry);
  const listProps = {
    ...props, sections, expandedProjectIds, expandedToggleIds, onToggleProject: toggleProject,
    onTogglePlainGroup: togglePlainGroup, onSelectAgent: handleSelectAgent, onSelectTerminal: handleSelectTerminal,
  };
  return { subpages, navHandlers, listProps, handleOpenIssueAgent, recentErrorsContextValue: recentErrorsNav.contextValue };
}

function canOpenMobileDrawer(props: BoardMainViewProps, hasActiveIssue: boolean): boolean {
  if (props.isWideViewport || !props.isAuthenticated || hasActiveIssue) return false;
  if (props.activeMainPage === "devices" || (props.devicesView ?? null) !== null) return true;
  const hasMainSubpage = isMainStageSubpage(props.activeMainPage);
  return isSnapshotLoading(props) ? hasMainSubpage : props.selection !== null || hasMainSubpage;
}

export function BoardMainView(props: BoardMainViewProps): ReactElement {
  const [isDrawerOpen, setIsDrawerOpen] = useState<boolean>(false);
  const alertReturnFocusRef = useRef<HTMLElement | null>(null);
  const closeDrawer = useCallback((): void => { setIsDrawerOpen(false); }, []);
  useEffect(() => questionFocus.subscribeCloseOverlays(closeDrawer), [closeDrawer]);
  const openDrawer = useCallback((): void => { setIsDrawerOpen(true); }, []);
  const openDrawerFromAlert = useCallback((trigger?: HTMLElement | null): void => {
    alertReturnFocusRef.current = trigger ?? null;
    setIsDrawerOpen(true);
  }, []);
  const sidebarRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const markPendingFocus = usePendingSidebarRowFocus(props.selection, sidebarRef, props.isWideViewport);
  const { subpages, navHandlers, listProps, handleOpenIssueAgent, recentErrorsContextValue } = useMainListModel(props, closeDrawer, markPendingFocus);
  const activeIssue = props.activeMainPage === "issues" ? subpages.selectedIssue : null;
  const canOpenDrawer = canOpenMobileDrawer(props, activeIssue !== null);
  const canOpenIssueDetailAlertDrawer = !props.isWideViewport && props.isAuthenticated && activeIssue !== null;
  const canOpenDrawerFromAlert = canOpenDrawer || canOpenIssueDetailAlertDrawer;
  if (!canOpenDrawerFromAlert && isDrawerOpen) setIsDrawerOpen(false);
  useSwipeOpenDrawer({ containerRef: stageRef, enabled: !props.isWideViewport && canOpenDrawer && !isDrawerOpen, onOpenDrawer: openDrawer });
  const currentAgentId = resolveCurrentVisibleAgentId({ activeMainPage: props.activeMainPage, hasDevicesView: (props.devicesView ?? null) !== null, selection: props.selection });
  const hasOtherWaiting = useMemo(() => hasWaitingAgentOtherThan(props.snapshot.projects, currentAgentId), [currentAgentId, props.snapshot.projects]);
  const drawerController = useMemo<MobileDrawerController>(
    () => ({ hasOtherWaitingAgent: hasOtherWaiting, isDisconnected: props.isDisconnected, onOpenDrawer: openDrawer }),
    [hasOtherWaiting, openDrawer, props.isDisconnected],
  );
  const overview = useWorkOverview({
    enabled: props.isAuthenticated, locale: props.locale, apiBundle: props.apiBundle, snapshot: props.snapshot,
    onOpenAgent: handleOpenIssueAgent, onOpenIssue: subpages.openIssueFromOverview,
    onUnauthorized: props.onUnauthorized, onVersionMismatch: props.onVersionMismatch,
  });
  const overviewModel: MainStageOverviewModel = {
    ...overview.stageModel,
    onOpenAsks: () => { closeDrawer(); subpages.setSelectedIssue(null); props.onOpenMainPage("asks"); },
  };
  const asksModel: MainStageAsksModel = {
    approvalsCount: countApprovalOrAnswerWaiting(props.snapshot.projects),
    inboxSyncTrigger: props.snapshot.inboxSyncTrigger,
    connectionState: props.snapshot.connectionState,
    onOpenApprovals: () => {
      const waitingAgent = findFirstWaitingAgent(props.snapshot.projects);
      if (waitingAgent !== null) listProps.onSelectAgent(waitingAgent);
      else navHandlers.onOpenConversations();
    },
    onBackToOverview: () => { closeDrawer(); subpages.setSelectedIssue(null); props.onOpenMainPage("overview"); },
  };
  const issueDetailNode = activeIssue !== null ? (
    <IssueDetailView
      locale={props.locale} apiBundle={props.apiBundle} target={activeIssue} projects={props.snapshot.projects} alertsNode={props.alertsNode}
      onClose={subpages.closeIssueDetail} onOpenAgent={handleOpenIssueAgent} onUnauthorized={subpages.onUnauthorized} onVersionMismatch={props.onVersionMismatch}
    />
  ) : null;
  const fullScreenView = renderFullScreenView(props, navHandlers, listProps);
  const { headerRecentErrors, ...openHandlers } = navHandlers;
  const bottomNav = { ...openHandlers, locale: props.locale, activeEntry: toBottomNavEntry(props.activeMainPage, props.isWideViewport), onToggleLocale: props.onToggleLocale };
  return (
    <OverviewWaitingCountContext value={overview.waitingBadge}>
    <RecentErrorsNavigationContext value={recentErrorsContextValue}>
      <MobileDrawerContext value={canOpenDrawer ? drawerController : null}>
        <AlertMobileDrawerContext value={canOpenIssueDetailAlertDrawer ? openDrawerFromAlert : null}>
          <TerminalInputPausedContext value={isDrawerOpen && canOpenDrawerFromAlert}>
            {fullScreenView ?? (
              <div className="board-workspace" data-testid="board-workspace">
                {props.isWideViewport ? <DesktopSidebar main={props} sidebarRef={sidebarRef} navHandlers={navHandlers} listProps={listProps} /> : null}
                <div ref={stageRef} className="board-detail-stage">{renderStageBody(props, subpages, issueDetailNode, overviewModel, asksModel)}</div>
              </div>
            )}
            {hasPhoneBottomBar(props, fullScreenView !== null) ? <PhoneBottomBar {...bottomNav} /> : null}
            {/* 手机上一直挂着、只管开合：换到不能拉抽屉的页时也照常收起，焦点才还得到页面上。 */}
            {props.isAuthenticated && !props.isWideViewport ? (
              <BoardListDrawer
                {...bottomNav}
                open={isDrawerOpen && canOpenDrawerFromAlert}
                onOpenChange={setIsDrawerOpen}
                waitingAgentCount={props.snapshot.waitingAgentCount}
                isDisconnected={props.isDisconnected}
                recentErrors={headerRecentErrors}
                finalFocusElementRef={canOpenIssueDetailAlertDrawer ? alertReturnFocusRef : undefined}
              >
                {renderListColumnBody(props, listProps, false)}
              </BoardListDrawer>
            ) : null}
          </TerminalInputPausedContext>
        </AlertMobileDrawerContext>
      </MobileDrawerContext>
    </RecentErrorsNavigationContext>
    </OverviewWaitingCountContext>
  );
}
