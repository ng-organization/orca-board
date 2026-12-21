import type { ProjectGroup, RecentErrorId } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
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
import { RecentErrorsPage } from "../alerts/RecentErrorsPage.tsx";
import { useRecentErrorsList } from "../alerts/use-recent-errors.ts";
import { MobileDrawerTrigger } from "../shell/MobileDrawerTrigger.tsx";
import type { SafeJsxChildren } from "../shell/ShellDrawer.tsx";
import type { BottomNavEntry } from "../shell/SidebarBottomEntries.tsx";
import { SidebarProjectFilter, listRemoteRepoProjects } from "./SidebarProjectFilter.tsx";
import type { MainSubpagesController } from "./use-sidebar-workspace.ts";

export type MainStagePage = BottomNavEntry | "recent_errors";

export function isMainStageSubpage(page: MainStagePage | null): boolean {
  return page === "issues" || page === "ci" || page === "quota" || page === "recent_errors";
}

export function toBottomNavEntry(page: MainStagePage | null): BottomNavEntry | null {
  return page === "recent_errors" ? null : page;
}

function MainStageSubpageFrame(props: {
  readonly locale: Locale;
  readonly title: LocalizedText;
  readonly subtitle?: LocalizedText | null;
  readonly headerAction?: ReactElement | null;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly hidden?: boolean;
  readonly children: SafeJsxChildren;
}): ReactElement {
  const { subtitle = null, headerAction = null } = props;
  const headerClass = headerAction !== null ? "detail-header detail-header--nowrap" : "detail-header";
  return (
    <section className="main-subpage-view" hidden={props.hidden === true}>
      <header className={headerClass}>
        <div className={headerAction !== null ? "flex min-w-0 flex-1 flex-nowrap items-center gap-1.5" : "detail-header-left"}>
          <MobileDrawerTrigger locale={props.locale} />
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="detail-title">{props.title}</h2>
            {subtitle !== null ? (
              <>
                <span aria-hidden="true" className="hidden">
                  {t(props.locale, "conversation.header_meta_separator")}
                </span>
                <p className="m-0 min-w-0 truncate text-caption leading-tight text-text-muted">
                  {subtitle}
                </p>
              </>
            ) : null}
          </div>
        </div>
        {headerAction}
      </header>
      {props.hidden === true ? null : (props.alertsNode ?? null)}
      <div className="main-subpage-scroll">{props.children}</div>
    </section>
  );
}

function RefreshIcon(props: { readonly spinning: boolean }): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className={props.spinning ? "size-3.5 shrink-0 animate-spin" : "size-3.5 shrink-0"}>
      <path d="M20 12a8 8 0 1 1-2.34-5.66L20 8.7" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      <polyline points="20 3.5 20 8.7 14.8 8.7" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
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

  const refreshButton = (
    <button
      type="button"
      data-testid="quota-refresh-button"
      disabled={isDisabled}
      onClick={refresh}
      className="inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-border-strong bg-bg-subtle px-3 text-caption leading-tight font-medium whitespace-nowrap text-text-primary transition-colors hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-55"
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
  readonly highlightedErrorId?: RecentErrorId | null | undefined;
  readonly onCountChange?: ((count: number) => void) | undefined;
  readonly subpages: MainSubpagesController;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly onVersionMismatch: () => void;
}): ReactElement {
  const { locale, apiBundle, highlightedErrorId, onCountChange, subpages, alertsNode, onVersionMismatch } = props;
  const { state, refresh } = useRecentErrorsList({
    apiBundle, onCountChange, onUnauthorized: subpages.onUnauthorized, onVersionMismatch,
  });
  const isRefreshing = state.status !== "loading" && state.isRefreshing;
  const subtitle = state.status === "ready" && state.items.length > 0
    ? t(locale, "errors.recent.subtitle", { count: state.items.length })
    : null;
  const refreshButton = (
    <button
      type="button"
      data-testid="recent-errors-refresh-button"
      disabled={state.status === "loading" || isRefreshing}
      onClick={refresh}
      className="inline-flex min-h-9 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-border-strong bg-bg-subtle px-3 text-caption leading-tight font-medium whitespace-nowrap text-text-primary transition-colors hover:bg-bg-raised-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-55"
    >
      <RefreshIcon spinning={isRefreshing} />
      <span>{t(locale, isRefreshing ? "errors.recent.refreshing" : "errors.recent.refresh")}</span>
    </button>
  );
  return (
    <MainStageSubpageFrame
      locale={locale}
      title={t(locale, "errors.recent.title")}
      subtitle={subtitle}
      headerAction={refreshButton}
      alertsNode={alertsNode}
    >
      <RecentErrorsPage locale={locale} state={state} highlightedErrorId={highlightedErrorId} onRetry={refresh} />
    </MainStageSubpageFrame>
  );
}

export interface MainStageSubpageInput {
  readonly activeMainPage: MainStagePage | null;
  readonly locale: Locale;
  readonly projects: readonly ProjectGroup[];
  readonly apiBundle: BoardApiClientBundle;
  readonly referenceNowMs: number;
  readonly serverTimeOffsetMs?: number;
  readonly highlightedErrorId?: RecentErrorId | null | undefined;
  readonly onRecentErrorCountChange?: ((count: number) => void) | undefined;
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
  return (
    <>
      <MainStageSubpageFrame
        locale={props.locale}
        title={t(props.locale, "board.issues_entry")}
        alertsNode={props.alertsNode}
        hidden={props.issueDetailNode !== null}
      >
        <SidebarIssuesPage
          locale={props.locale}
          projects={listRemoteRepoProjects(props.projects)}
          selectedProjectId={props.subpages.selectedProjectId}
          projectFilter={props.filterNode}
          apiBundle={props.apiBundle}
          selectedIssue={props.subpages.selectedIssue}
          onSelectIssue={props.subpages.onSelectIssue}
          onUnauthorized={props.subpages.onUnauthorized}
          onVersionMismatch={props.onVersionMismatch}
        />
      </MainStageSubpageFrame>
      {props.issueDetailNode}
    </>
  );
}

export function renderMainStageSubpage(input: MainStageSubpageInput): ReactElement | null {
  const { activeMainPage, locale, projects, apiBundle, referenceNowMs, subpages, issueDetailNode, alertsNode } = input;
  if (activeMainPage === "recent_errors") {
    return (
      <RecentErrorsStageSubpage
        locale={locale} apiBundle={apiBundle} highlightedErrorId={input.highlightedErrorId}
        onCountChange={input.onRecentErrorCountChange} subpages={subpages}
        alertsNode={alertsNode} onVersionMismatch={input.onVersionMismatch}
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
      locale={locale} projects={projects}
      selectedProjectId={subpages.selectedProjectId} onSelectProjectId={subpages.onSelectProjectId}
    />
  );
  if (activeMainPage === "issues") {
    return (
      <IssuesStageSubpage
        locale={locale} projects={projects} filterNode={filterNode} apiBundle={apiBundle}
        subpages={subpages} issueDetailNode={issueDetailNode} alertsNode={alertsNode} onVersionMismatch={input.onVersionMismatch}
      />
    );
  }
  return (
    <CiStageSubpage
      locale={locale} filterNode={filterNode} apiBundle={apiBundle} referenceNowMs={referenceNowMs}
      subpages={subpages} alertsNode={alertsNode} onVersionMismatch={input.onVersionMismatch}
    />
  );
}
