import type { AgentId, AgentSummary, PlainTerminalSummary, ProjectGroup, ProjectId, RecentErrorId, TerminalId } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useCallback, useMemo, useRef, useState, type ReactElement, type RefObject } from "react";
import { BoardEmptyState } from "./agents/shell/BoardEmptyState.tsx";
import { BoardListDrawer } from "./agents/shell/BoardListDrawer.tsx";
import { DesktopEmptySelection } from "./agents/shell/DesktopEmptySelection.tsx";
import { MobileDrawerContext, hasWaitingAgentOtherThan, type MobileDrawerController } from "./agents/shell/MobileDrawerContext.tsx";
import type { SafeJsxChildren } from "./agents/shell/ShellDrawer.tsx";
import { SidebarBottomEntries } from "./agents/shell/SidebarBottomEntries.tsx";
import { SidebarHeader } from "./agents/shell/SidebarHeader.tsx";
import { isMainStageSubpage, renderMainStageSubpage, toBottomNavEntry, type MainStagePage } from "./agents/sidebar/MainStageSubpage.tsx";
import { toggleIdInSet, useMainSubpagesState, usePendingSidebarRowFocus, useSidebarProjectExpandState, type MainSubpagesController, type WorkspaceSelection } from "./agents/sidebar/use-sidebar-workspace.ts";
import { useSwipeOpenDrawer } from "./agents/sidebar/use-swipe-open-drawer.ts";
import type { BoardStoreSnapshot } from "./agents/state/board-store.ts";
import { projectDisplayName } from "./agents/tree/ProjectRowHeader.tsx";
import { ProjectSection } from "./agents/tree/ProjectSection.tsx";
import { buildTerminalTree, type ProjectTreeSection } from "./agents/tree/terminal-tree.ts";
import type { QuoteDraftsController } from "./conversation/composer/composer-quote-format.ts";
import { ConversationView } from "./conversation/messages/ConversationView.tsx";
import type { ConversationStreamAdapter } from "./conversation/session/conversation-stream.ts";
import { IssueDetailView } from "./gh/issues/IssueDetailView.tsx";
import type { QuestionsController } from "./questions/use-questions.ts";
import type { BoardApiClientBundle } from "./shared/api/api-client.ts";
import { mergeClassNames } from "./shared/shell/class-names.ts";
import { PlainTerminalDetailView } from "./terminals/screen/TerminalScreenView.tsx";
import type { TerminalScreenStreamAdapter } from "./terminals/screen/terminal-screen-stream.ts";

export type BoardSelection = WorkspaceSelection;

function StateCard(props: { readonly testId: string; readonly title?: LocalizedText; readonly body: LocalizedText; readonly quiet?: boolean }): ReactElement {
  const surfaceClass = props.quiet === true ? "rounded-none border-0 bg-transparent" : "rounded-lg border border-border-subtle bg-bg-surface";
  return (
    <section className={mergeClassNames("mx-auto my-8 w-full max-w-(--size-note-max-width) px-6 py-8 text-center", surfaceClass)} data-testid={props.testId}>
      {props.title !== undefined ? <h2 className="m-0 mb-2 text-body leading-compact font-semibold">{props.title}</h2> : null}
      <p className="m-0 text-text-secondary">{props.body}</p>
    </section>
  );
}

function findAgentEntryInProjects(projects: readonly ProjectGroup[], agentId: AgentId) {
  for (const group of projects) for (const agent of group.agents) if (agent.id === agentId) return { agent, projectName: group.kind === "other" ? null : group.name };
  return { agent: null, projectName: null };
}

function findTerminalEntryInProjects(locale: Locale, projects: readonly ProjectGroup[], terminalId: TerminalId) {
  for (const group of projects) for (const term of group.terminals ?? []) if (term.id === terminalId) return { terminal: term, projectName: projectDisplayName(locale, group) };
  return { terminal: null, projectName: null };
}

export interface BoardMainViewProps {
  readonly locale: Locale; readonly apiBundle: BoardApiClientBundle;
  readonly conversationStreamAdapter: ConversationStreamAdapter; readonly terminalScreenStreamAdapter: TerminalScreenStreamAdapter;
  readonly questionsController: QuestionsController; readonly quotesController: QuoteDraftsController;
  readonly isAuthenticated: boolean; readonly pairingView: ReactElement; readonly devicesView?: ReactElement | null;
  readonly activeMainPage: MainStagePage | null;
  readonly onOpenMainPage: (page: MainStagePage) => void; readonly onCloseMainPage: () => void;
  readonly recentErrors?: {
    readonly count: number; readonly highlightedErrorId: RecentErrorId | null; readonly onCountChange: (count: number) => void;
  } | undefined;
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

interface BottomNavHandlers { readonly onOpenDevices: () => void; readonly onOpenIssues: () => void; readonly onOpenCi: () => void; readonly onOpenQuota: () => void; readonly onOpenRecentErrors: () => void }

interface BoardProjectListProps extends BoardMainViewProps {
  readonly isSidebar: boolean; readonly sections: readonly ProjectTreeSection[];
  readonly expandedProjectIds: ReadonlySet<string>; readonly expandedToggleIds: ReadonlySet<string>;
  readonly onToggleProject: (projectId: ProjectId) => void; readonly onTogglePlainGroup: (toggleId: string) => void;
}

function BoardProjectList(props: BoardProjectListProps): ReactElement {
  const activeSelection = props.activeMainPage === null ? props.selection : null;
  const selectedAgentId = activeSelection?.kind === "agent" ? activeSelection.agentId : null;
  const selectedTerminalId = activeSelection?.kind === "terminal" ? activeSelection.terminalId : null;
  const pinOpts = props.onTogglePin !== undefined ? { onTogglePin: props.onTogglePin } : {};
  const renameOpts = props.onRenameAgent !== undefined ? { onRenameAgent: props.onRenameAgent } : {};
  return (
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
  );
}

function BoardDetailStage(props: { readonly main: BoardMainViewProps; readonly selection: BoardSelection }): ReactElement {
  const { main, selection } = props;
  if (selection.kind === "agent") {
    const agentEntry = findAgentEntryInProjects(main.snapshot.projects, selection.agentId);
    return (
      <ConversationView
        key={selection.agentId} locale={main.locale} apiBundle={main.apiBundle}
        conversationStreamAdapter={main.conversationStreamAdapter}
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

function sidebarHeaderProps(main: BoardMainViewProps, navHandlers: BottomNavHandlers) {
  return {
    locale: main.locale, waitingAgentCount: main.snapshot.waitingAgentCount, isDisconnected: main.isDisconnected,
    recentErrorCount: main.recentErrors?.count ?? 0, isRecentErrorsActive: main.activeMainPage === "recent_errors",
    onOpenRecentErrors: navHandlers.onOpenRecentErrors,
  };
}

function NarrowListChrome(props: {
  readonly main: BoardMainViewProps; readonly navHandlers: BottomNavHandlers; readonly hideHeader?: boolean; readonly children: SafeJsxChildren;
}): ReactElement {
  const { main, navHandlers } = props;
  return (
    <div className="board-narrow-home flex min-h-0 w-full min-w-0 max-w-full flex-1 flex-col justify-between gap-2">
      {props.hideHeader === true ? null : (
        <div className="flex w-full min-w-0 shrink-0 flex-col">
          <SidebarHeader {...sidebarHeaderProps(main, navHandlers)} />
          {main.alertsNode ?? null}
        </div>
      )}
      <div className="board-narrow-home-body">{props.children}</div>
      <SidebarBottomEntries
        locale={main.locale} activeEntry={toBottomNavEntry(main.activeMainPage)}
        onOpenDevices={navHandlers.onOpenDevices} onOpenIssues={navHandlers.onOpenIssues} onOpenCi={navHandlers.onOpenCi} onOpenQuota={navHandlers.onOpenQuota}
        onToggleLocale={main.onToggleLocale}
      />
    </div>
  );
}

function isSnapshotLoading(props: Pick<BoardMainViewProps, "snapshot" | "versionMismatch">): boolean {
  return !props.snapshot.hasSnapshot && !props.versionMismatch;
}

function renderNonWorkspaceView(props: BoardMainViewProps, navHandlers: BottomNavHandlers): ReactElement | null {
  if (!props.isAuthenticated) return props.pairingView;
  const activeDevicesView = props.devicesView ?? null;
  const isLoading = isSnapshotLoading(props);
  if (activeDevicesView !== null && props.isWideViewport && isLoading) {
    return <NarrowListChrome main={props} navHandlers={navHandlers} hideHeader>{activeDevicesView}</NarrowListChrome>;
  }
  if (isLoading && activeDevicesView === null && props.activeMainPage === null) {
    return <NarrowListChrome main={props} navHandlers={navHandlers}><StateCard testId="board-loading" body={t(props.locale, "board.loading_agents")} quiet /></NarrowListChrome>;
  }
  if (!props.isWideViewport && props.snapshot.projects.length === 0 && props.selection === null && activeDevicesView === null && props.activeMainPage === null) {
    return <NarrowListChrome main={props} navHandlers={navHandlers}><BoardEmptyState locale={props.locale} /></NarrowListChrome>;
  }
  return null;
}

function renderStageBody(props: BoardMainViewProps, subpages: MainSubpagesController, issueDetailNode: ReactElement | null): ReactElement {
  if (props.devicesView !== undefined && props.devicesView !== null) return props.devicesView;
  const subpageNode = renderMainStageSubpage({
    activeMainPage: props.activeMainPage, locale: props.locale, projects: props.snapshot.projects,
    apiBundle: props.apiBundle, referenceNowMs: props.referenceNowMs, serverTimeOffsetMs: props.snapshot.serverTimeOffsetMs,
    highlightedErrorId: props.recentErrors?.highlightedErrorId, onRecentErrorCountChange: props.recentErrors?.onCountChange,
    subpages, issueDetailNode, alertsNode: props.alertsNode, onVersionMismatch: props.onVersionMismatch,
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
  if (isSnapshotLoading(main)) return <StateCard testId="board-loading" body={t(main.locale, "board.loading_agents")} quiet />;
  if (main.snapshot.projects.length > 0) return <BoardProjectList {...listProps} isSidebar={isSidebar} />;
  return isSidebar ? null : <BoardEmptyState locale={main.locale} />;
}

function DesktopSidebar(props: {
  readonly main: BoardMainViewProps; readonly sidebarRef: RefObject<HTMLElement | null>;
  readonly navHandlers: BottomNavHandlers; readonly listProps: Omit<BoardProjectListProps, "isSidebar">;
}): ReactElement {
  const { main, sidebarRef, navHandlers, listProps } = props;
  return (
    <aside ref={sidebarRef} className="board-sidebar">
      <SidebarHeader {...sidebarHeaderProps(main, navHandlers)} />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain">{renderListColumnBody(main, listProps, true)}</div>
      <SidebarBottomEntries
        locale={main.locale} activeEntry={toBottomNavEntry(main.activeMainPage)}
        onOpenDevices={navHandlers.onOpenDevices} onOpenIssues={navHandlers.onOpenIssues} onOpenCi={navHandlers.onOpenCi} onOpenQuota={navHandlers.onOpenQuota}
        onToggleLocale={main.onToggleLocale}
      />
    </aside>
  );
}

function useMainListModel(props: BoardMainViewProps, closeDrawer: () => void, markPendingFocus: () => void) {
  const [expandedToggleIds, setExpandedToggleIds] = useState<ReadonlySet<string>>(() => new Set());
  const subpages = useMainSubpagesState({ projects: props.snapshot.projects, onUnauthorized: props.onUnauthorized, onCloseDrawer: closeDrawer });
  const sections = useMemo(() => buildTerminalTree(props.snapshot.projects), [props.snapshot.projects]);
  const { expandedProjectIds, toggleProject } = useSidebarProjectExpandState(sections, props.selection, { isAutoSelection: props.isAutoSelection === true });
  const togglePlainGroup = useCallback((id: string): void => { setExpandedToggleIds((p) => toggleIdInSet(p, id)); }, []);
  const handleSelectAgent = (agent: AgentSummary): void => {
    closeDrawer(); props.onCloseMainPage(); subpages.setSelectedIssue(null); markPendingFocus(); props.onSelectAgent(agent);
  };
  const handleSelectTerminal = (terminal: PlainTerminalSummary): void => {
    closeDrawer(); props.onCloseMainPage(); subpages.setSelectedIssue(null); markPendingFocus(); props.onSelectTerminal(terminal);
  };
  const handleOpenIssueAgent = (agentId: AgentId): void => {
    closeDrawer(); props.onCloseMainPage(); subpages.setSelectedIssue(null);
    const { agent } = findAgentEntryInProjects(props.snapshot.projects, agentId);
    if (agent !== null) handleSelectAgent(agent); else props.onSelectAgentId?.(agentId);
  };
  const openPage = (page: MainStagePage): void => { closeDrawer(); subpages.setSelectedIssue(null); props.onOpenMainPage(page); };
  const navHandlers: BottomNavHandlers = {
    onOpenDevices: () => { openPage("devices"); }, onOpenIssues: () => { openPage("issues"); }, onOpenCi: () => { openPage("ci"); }, onOpenQuota: () => { openPage("quota"); }, onOpenRecentErrors: () => { openPage("recent_errors"); },
  };
  const listProps = {
    ...props, sections, expandedProjectIds, expandedToggleIds, onToggleProject: toggleProject,
    onTogglePlainGroup: togglePlainGroup, onSelectAgent: handleSelectAgent, onSelectTerminal: handleSelectTerminal,
  };
  return { subpages, navHandlers, listProps, handleOpenIssueAgent };
}

function canOpenMobileDrawer(props: BoardMainViewProps, hasActiveIssue: boolean): boolean {
  if (props.isWideViewport || !props.isAuthenticated || hasActiveIssue) return false;
  if (props.activeMainPage === "devices" || (props.devicesView ?? null) !== null) return true;
  const hasMainSubpage = isMainStageSubpage(props.activeMainPage);
  return isSnapshotLoading(props) ? hasMainSubpage : props.selection !== null || hasMainSubpage;
}

function resolveCurrentVisibleAgentId(props: BoardMainViewProps): AgentId | null {
  if (props.activeMainPage !== null || (props.devicesView ?? null) !== null) return null;
  return props.selection?.kind === "agent" ? props.selection.agentId : null;
}

export function BoardMainView(props: BoardMainViewProps): ReactElement {
  const [isDrawerOpen, setIsDrawerOpen] = useState<boolean>(false);
  const closeDrawer = useCallback((): void => { setIsDrawerOpen(false); }, []);
  const openDrawer = useCallback((): void => { setIsDrawerOpen(true); }, []);
  const sidebarRef = useRef<HTMLElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const markPendingFocus = usePendingSidebarRowFocus(props.selection, sidebarRef, props.isWideViewport);
  const { subpages, navHandlers, listProps, handleOpenIssueAgent } = useMainListModel(props, closeDrawer, markPendingFocus);
  const activeIssue = subpages.selectedIssue;
  const canRenderDrawer = canOpenMobileDrawer(props, activeIssue !== null);
  if (!canRenderDrawer && isDrawerOpen) setIsDrawerOpen(false);
  useSwipeOpenDrawer({ containerRef: stageRef, enabled: !props.isWideViewport && canRenderDrawer && !isDrawerOpen, onOpenDrawer: openDrawer });
  const currentAgentId = resolveCurrentVisibleAgentId(props);
  const hasOtherWaiting = useMemo(() => hasWaitingAgentOtherThan(props.snapshot.projects, currentAgentId), [currentAgentId, props.snapshot.projects]);
  const drawerController = useMemo<MobileDrawerController>(
    () => ({ hasOtherWaitingAgent: hasOtherWaiting, isDisconnected: props.isDisconnected, onOpenDrawer: openDrawer }),
    [hasOtherWaiting, openDrawer, props.isDisconnected],
  );
  const nonWorkspace = renderNonWorkspaceView(props, navHandlers);
  if (nonWorkspace !== null) return nonWorkspace;
  const issueDetailNode = activeIssue !== null ? (
    <IssueDetailView
      locale={props.locale} apiBundle={props.apiBundle} target={activeIssue} projects={props.snapshot.projects} alertsNode={props.alertsNode}
      onClose={subpages.closeIssueDetail} onOpenAgent={handleOpenIssueAgent} onUnauthorized={subpages.onUnauthorized} onVersionMismatch={props.onVersionMismatch}
    />
  ) : null;
  if (!props.isWideViewport && (props.devicesView ?? null) === null && props.selection === null && props.activeMainPage === null && issueDetailNode === null) {
    return <NarrowListChrome main={props} navHandlers={navHandlers}><BoardProjectList {...listProps} isSidebar={false} /></NarrowListChrome>;
  }
  return (
    <MobileDrawerContext value={canRenderDrawer ? drawerController : null}>
      <div className="board-workspace" data-testid="board-workspace">
        {props.isWideViewport ? <DesktopSidebar main={props} sidebarRef={sidebarRef} navHandlers={navHandlers} listProps={listProps} /> : null}
        <div ref={stageRef} className="board-detail-stage">{renderStageBody(props, subpages, issueDetailNode)}</div>
      </div>
      {canRenderDrawer ? (
        <BoardListDrawer
          open={isDrawerOpen} onOpenChange={setIsDrawerOpen} {...sidebarHeaderProps(props, navHandlers)}
          activeEntry={toBottomNavEntry(props.activeMainPage)}
          onOpenDevices={navHandlers.onOpenDevices} onOpenIssues={navHandlers.onOpenIssues} onOpenCi={navHandlers.onOpenCi} onOpenQuota={navHandlers.onOpenQuota} onToggleLocale={props.onToggleLocale}
        >
          {renderListColumnBody(props, listProps, false)}
        </BoardListDrawer>
      ) : null}
    </MobileDrawerContext>
  );
}
