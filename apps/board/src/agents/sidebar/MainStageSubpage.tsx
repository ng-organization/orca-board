import type { ProjectGroup } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useState, type ReactElement } from "react";
import { SidebarCiPage } from "../../gh/ci/SidebarCiPage.tsx";
import {
  formatCiHeaderSummary,
  type CiHeaderCounts,
} from "../../gh/ci/ci-labels.ts";
import { SidebarIssuesPage } from "../../gh/issues/SidebarIssuesPage.tsx";
import { QuotaPage } from "../../quota/QuotaPage.tsx";
import {
  formatQuotaHeaderSummary,
  formatQuotaRefreshButtonLabel,
} from "../../quota/quota-labels.ts";
import { useQuotaList } from "../../quota/use-quota-list.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { AskPageConnected } from "../../work-groups/AskPageConnected.tsx";
import { WorkOverviewPage, type WorkOverviewPageProps } from "../../work-groups/WorkOverviewPage.tsx";
import { RecentErrorsPage, RecentErrorsRefreshButton } from "../alerts/RecentErrorsPage.tsx";
import { useRecentErrorsList } from "../alerts/use-recent-errors.ts";
import type { RecentErrorsViewModel } from "../alerts/use-recent-errors-nav.ts";
import type { BottomNavEntry } from "../bottom-nav/bottom-nav-entry.ts";
import type { BoardConnectionState } from "../state/board-store.ts";
import { MainStageSubpageFrame } from "./MainStageSubpageFrame.tsx";
import { SidebarProjectFilter, listRemoteRepoProjects } from "./SidebarProjectFilter.tsx";
import type { MainSubpagesController } from "./use-sidebar-workspace.ts";

export type MainStagePage = "overview" | "asks" | "issues" | "ci" | "quota" | "devices" | "recent_errors";

export function isMainStageSubpage(page: MainStagePage | null): boolean {
  return page === "overview" || page === "asks" || page === "issues" || page === "ci" || page === "quota" || page === "recent_errors";
}

/** 底栏上该亮哪个。没开哪一页时，手机上在看对话那一块，亮「对话」；电脑的底栏没有「对话」，都不亮。 */
export function toBottomNavEntry(page: MainStagePage | null, isWideViewport: boolean): BottomNavEntry | null {
  if (page === null) return isWideViewport ? null : "conversations";
  if (page === "asks") return "overview";
  return page === "recent_errors" ? null : page;
}

function RefreshIcon(props: { readonly spinning: boolean }): ReactElement {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      className={props.spinning ? "size-3.5 shrink-0 animate-spin" : "size-3.5 shrink-0"}
    >
      <path
        d="M20 12a8 8 0 1 1-2.34-5.66L20 8.7"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <polyline
        points="20 3.5 20 8.7 14.8 8.7"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function QuotaStageSubpage(props: {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly referenceNowMs: number;
  readonly serverTimeOffsetMs: number;
  readonly subpages: MainSubpagesController;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly onVersionMismatch: () => void;
}): ReactElement {
  const { locale, apiBundle, referenceNowMs, serverTimeOffsetMs, subpages, alertsNode, onVersionMismatch } = props;
  const { state, cooldownSeconds, refresh, retry } = useQuotaList({
    apiBundle,
    serverTimeOffsetMs,
    onUnauthorized: subpages.onUnauthorized,
    onVersionMismatch,
  });

  const isRefreshing = state.status !== "loading" && state.isRefreshing;
  const isDisabled = state.status === "loading" || isRefreshing || cooldownSeconds > 0;
  const subtitle = state.status === "ready" ? formatQuotaHeaderSummary(locale, state.data) : null;
  const refreshLabel = formatQuotaRefreshButtonLabel(locale, isRefreshing, cooldownSeconds);
  const refreshAccessibleLabel = cooldownSeconds > 0 && !isRefreshing
    ? t(locale, "quota.refresh_cooldown_aria", { seconds: cooldownSeconds })
    : undefined;

  const refreshButton = (
    <button
      type="button"
      data-testid="quota-refresh-button"
      disabled={isDisabled}
      aria-label={refreshAccessibleLabel}
      title={refreshAccessibleLabel}
      onClick={refresh}
      className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-border-strong bg-bg-subtle px-3 text-caption leading-tight font-medium whitespace-nowrap text-text-primary transition-colors hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-55 lg:min-h-9 lg:min-w-0"
    >
      <RefreshIcon spinning={isRefreshing} />
      <span>{refreshLabel}</span>
    </button>
  );

  return (
    <MainStageSubpageFrame
      locale={locale}
      title={t(locale, "board.quota_entry")}
      subtitle={subtitle}
      headerAction={refreshButton}
      alertsNode={alertsNode}
    >
      <QuotaPage
        locale={locale}
        state={state}
        referenceNowMs={referenceNowMs}
        onRetry={retry}
      />
    </MainStageSubpageFrame>
  );
}

function CiStageSubpage(props: {
  readonly locale: Locale;
  readonly filterNode: ReactElement;
  readonly apiBundle: BoardApiClientBundle;
  readonly referenceNowMs: number;
  readonly subpages: MainSubpagesController;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly onVersionMismatch: () => void;
}): ReactElement {
  const { locale, filterNode, apiBundle, referenceNowMs, subpages, alertsNode, onVersionMismatch } = props;
  const [headerCounts, setHeaderCounts] = useState<CiHeaderCounts | null>(null);
  const subtitle =
    headerCounts !== null ? formatCiHeaderSummary(locale, headerCounts) : null;

  return (
    <MainStageSubpageFrame
      locale={locale}
      title={t(locale, "board.ci_entry")}
      subtitle={subtitle}
      alertsNode={alertsNode}
    >
      <SidebarCiPage
        locale={locale}
        selectedProjectId={subpages.selectedProjectId}
        projectFilter={filterNode}
        apiBundle={apiBundle}
        referenceNowMs={referenceNowMs}
        onHeaderCountsChange={setHeaderCounts}
        onUnauthorized={subpages.onUnauthorized}
        onVersionMismatch={onVersionMismatch}
      />
    </MainStageSubpageFrame>
  );
}

function RecentErrorsStageSubpage(props: {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly recentErrors?: RecentErrorsViewModel | undefined;
  readonly subpages: MainSubpagesController;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly onVersionMismatch: () => void;
}): ReactElement {
  const { locale, apiBundle, recentErrors, subpages, alertsNode, onVersionMismatch } = props;
  const { state, refresh } = useRecentErrorsList({
    apiBundle,
    refreshNonce: recentErrors?.refreshNonce,
    onCountChange: recentErrors?.onCountChange,
    onUnauthorized: subpages.onUnauthorized,
    onVersionMismatch,
  });
  const isRefreshing = state.status !== "loading" && state.isRefreshing;
  const subtitle = state.status === "ready" && state.items.length > 0
    ? t(locale, "errors.recent.subtitle", { count: state.items.length })
    : null;
  const headerAction = (
    <RecentErrorsRefreshButton
      locale={locale}
      disabled={state.status === "loading" || isRefreshing}
      spinning={isRefreshing}
      onRefresh={refresh}
    />
  );
  return (
    <MainStageSubpageFrame
      locale={locale}
      title={t(locale, "errors.recent.title")}
      subtitle={subtitle}
      headerAction={headerAction}
      alertsNode={alertsNode}
    >
      <RecentErrorsPage
        locale={locale}
        state={state}
        highlightedErrorId={recentErrors?.highlightedErrorId}
        onRetry={refresh}
      />
    </MainStageSubpageFrame>
  );
}

export interface MainStageOverviewModel {
  readonly state: WorkOverviewPageProps["state"];
  readonly onOpenAgent: WorkOverviewPageProps["onOpenAgent"];
  readonly onOpenIssue: WorkOverviewPageProps["onOpenIssue"];
  readonly onRetry: WorkOverviewPageProps["onRetry"];
  readonly onOpenAsks?: (() => void) | undefined;
}

export interface MainStageAsksModel {
  readonly approvalsCount: number;
  readonly inboxSyncTrigger?: number | undefined;
  readonly connectionState?: BoardConnectionState | undefined;
  readonly onOpenApprovals: () => void;
  readonly onBackToOverview: () => void;
}

function OverviewStageSubpage(props: {
  readonly locale: Locale;
  readonly referenceNowMs: number;
  readonly overview: MainStageOverviewModel;
  readonly alertsNode?: ReactElement | null | undefined;
}): ReactElement {
  const { locale, referenceNowMs, overview, alertsNode } = props;
  return (
    <MainStageSubpageFrame
      locale={locale}
      title={t(locale, "work_overview.title")}
      alertsNode={alertsNode}
    >
      <WorkOverviewPage
        locale={locale}
        nowMs={referenceNowMs}
        state={overview.state}
        onOpenAgent={overview.onOpenAgent}
        onOpenIssue={overview.onOpenIssue}
        onRetry={overview.onRetry}
        onOpenAsks={overview.onOpenAsks}
      />
    </MainStageSubpageFrame>
  );
}

function buildAgentNamesMap(projects: readonly ProjectGroup[]): Readonly<Record<string, string>> {
  const names: Record<string, string> = {};
  for (const group of projects) {
    for (const agent of group.agents) {
      const displayName = agent.customName ?? agent.name;
      names[agent.id] = displayName;
      names[agent.terminalId] = displayName;
      const colonIdx = agent.terminalId.indexOf(":");
      if (colonIdx >= 0) {
        names[agent.terminalId.slice(colonIdx + 1)] = displayName;
      }
    }
  }
  return names;
}

function AsksStageSubpage(props: {
  readonly locale: Locale;
  readonly projects: readonly ProjectGroup[];
  readonly apiBundle: BoardApiClientBundle;
  readonly asks: MainStageAsksModel;
  readonly subpages: MainSubpagesController;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly onVersionMismatch: () => void;
}): ReactElement {
  const { locale, projects, apiBundle, asks, subpages, alertsNode, onVersionMismatch } = props;
  const agentNames = buildAgentNamesMap(projects);
  return (
    <section className="main-subpage-view">
      <header className="detail-header">
        <div className="detail-header-left">
          <button
            type="button"
            onClick={asks.onBackToOverview}
            className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border border-border-subtle bg-transparent px-3 text-agent font-medium whitespace-nowrap text-text-secondary transition-colors hover:bg-bg-hover hover:text-text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
          >
            {t(locale, "ask_page.back_to_overview")}
          </button>
        </div>
      </header>
      {alertsNode ?? null}
      <div className="main-subpage-scroll">
        <AskPageConnected
          locale={locale}
          apiBundle={apiBundle}
          inboxSyncTrigger={asks.inboxSyncTrigger}
          connectionState={asks.connectionState}
          approvalsCount={asks.approvalsCount}
          agentNames={agentNames}
          onOpenApprovals={asks.onOpenApprovals}
          onUnauthorized={subpages.onUnauthorized}
          onVersionMismatch={onVersionMismatch}
        />
      </div>
    </section>
  );
}

export interface MainStageSubpageInput {
  readonly activeMainPage: MainStagePage | null;
  readonly locale: Locale;
  readonly projects: readonly ProjectGroup[];
  readonly apiBundle: BoardApiClientBundle;
  readonly referenceNowMs: number;
  readonly serverTimeOffsetMs?: number;
  readonly overview?: MainStageOverviewModel | undefined;
  readonly asks?: MainStageAsksModel | undefined;
  readonly recentErrors?: RecentErrorsViewModel | undefined;
  readonly subpages: MainSubpagesController;
  readonly issueDetailNode: ReactElement | null;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly onVersionMismatch: () => void;
}

function IssuesStageSubpage(props: {
  readonly locale: Locale;
  readonly projects: readonly ProjectGroup[];
  readonly filterNode: ReactElement;
  readonly apiBundle: BoardApiClientBundle;
  readonly subpages: MainSubpagesController;
  readonly issueDetailNode: ReactElement | null;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly onVersionMismatch: () => void;
}): ReactElement {
  const { locale, projects, filterNode, apiBundle, subpages, issueDetailNode, alertsNode, onVersionMismatch } = props;
  return (
    <>
      <MainStageSubpageFrame
        locale={locale}
        title={t(locale, "board.issues_entry")}
        alertsNode={alertsNode}
        hidden={issueDetailNode !== null}
      >
        <SidebarIssuesPage
          locale={locale}
          projects={listRemoteRepoProjects(projects)}
          selectedProjectId={subpages.selectedProjectId}
          projectFilter={filterNode}
          apiBundle={apiBundle}
          selectedIssue={subpages.selectedIssue}
          onSelectIssue={subpages.onSelectIssue}
          onUnauthorized={subpages.onUnauthorized}
          onVersionMismatch={onVersionMismatch}
        />
      </MainStageSubpageFrame>
      {issueDetailNode}
    </>
  );
}

export function renderMainStageSubpage(input: MainStageSubpageInput): ReactElement | null {
  const { activeMainPage, locale, projects, apiBundle, referenceNowMs, subpages, issueDetailNode, alertsNode } = input;
  if (activeMainPage === "overview") {
    return input.overview === undefined ? null : (
      <OverviewStageSubpage
        locale={locale}
        referenceNowMs={referenceNowMs}
        overview={input.overview}
        alertsNode={alertsNode}
      />
    );
  }
  if (activeMainPage === "asks") {
    return input.asks === undefined ? null : (
      <AsksStageSubpage
        locale={locale}
        projects={projects}
        apiBundle={apiBundle}
        asks={input.asks}
        subpages={subpages}
        alertsNode={alertsNode}
        onVersionMismatch={input.onVersionMismatch}
      />
    );
  }
  if (activeMainPage === "recent_errors") {
    return (
      <RecentErrorsStageSubpage
        locale={locale} apiBundle={apiBundle} recentErrors={input.recentErrors}
        subpages={subpages} alertsNode={alertsNode} onVersionMismatch={input.onVersionMismatch}
      />
    );
  }
  if (activeMainPage === "quota") {
    return (
      <QuotaStageSubpage
        locale={locale} apiBundle={apiBundle} referenceNowMs={referenceNowMs}
        serverTimeOffsetMs={input.serverTimeOffsetMs ?? 0}
        subpages={subpages} alertsNode={alertsNode} onVersionMismatch={input.onVersionMismatch}
      />
    );
  }

  if (activeMainPage !== "issues" && activeMainPage !== "ci") return null;

  const filterNode = (
    <SidebarProjectFilter
      locale={locale}
      projects={projects}
      selectedProjectId={subpages.selectedProjectId}
      onSelectProjectId={subpages.onSelectProjectId}
    />
  );

  if (activeMainPage === "issues") {
    return (
      <IssuesStageSubpage
        locale={locale}
        projects={projects}
        filterNode={filterNode}
        apiBundle={apiBundle}
        subpages={subpages}
        issueDetailNode={issueDetailNode}
        alertsNode={alertsNode}
        onVersionMismatch={input.onVersionMismatch}
      />
    );
  }

  return (
    <CiStageSubpage
      locale={locale}
      filterNode={filterNode}
      apiBundle={apiBundle}
      referenceNowMs={referenceNowMs}
      subpages={subpages}
      alertsNode={alertsNode}
      onVersionMismatch={input.onVersionMismatch}
    />
  );
}
