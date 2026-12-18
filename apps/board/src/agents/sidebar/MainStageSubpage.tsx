import type { ProjectGroup } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useState, type ReactElement } from "react";
import { SidebarCiPage } from "../../gh/ci/SidebarCiPage.tsx";
import {
  formatCiHeaderSummary,
  type CiHeaderCounts,
} from "../../gh/ci/ci-labels.ts";
import { SidebarIssuesPage } from "../../gh/issues/SidebarIssuesPage.tsx";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { MobileDrawerTrigger } from "../shell/MobileDrawerTrigger.tsx";
import type { SafeJsxChildren } from "../shell/ShellDrawer.tsx";
import type { BottomNavEntry } from "../shell/SidebarBottomEntries.tsx";
import { SidebarProjectFilter, listRemoteRepoProjects } from "./SidebarProjectFilter.tsx";
import type { MainSubpagesController } from "./use-sidebar-workspace.ts";

function MainStageSubpageFrame(props: {
  readonly locale: Locale;
  readonly title: LocalizedText;
  readonly subtitle?: LocalizedText | null;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly hidden?: boolean;
  readonly children: SafeJsxChildren;
}): ReactElement {
  const { subtitle = null } = props;
  return (
    <section className="main-subpage-view" hidden={props.hidden === true}>
      <header className="detail-header">
        <div className="detail-header-left">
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
      </header>
      {props.hidden === true ? null : (props.alertsNode ?? null)}
      <div className="main-subpage-scroll">{props.children}</div>
    </section>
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

export interface MainStageSubpageInput {
  readonly activeMainPage: BottomNavEntry | null;
  readonly locale: Locale;
  readonly projects: readonly ProjectGroup[];
  readonly apiBundle: BoardApiClientBundle;
  readonly referenceNowMs: number;
  readonly subpages: MainSubpagesController;
  readonly issueDetailNode: ReactElement | null;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly onVersionMismatch: () => void;
}

export function renderMainStageSubpage(input: MainStageSubpageInput): ReactElement | null {
  const { activeMainPage, locale, projects, apiBundle, referenceNowMs, subpages, issueDetailNode, alertsNode } = input;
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
            onVersionMismatch={input.onVersionMismatch}
          />
        </MainStageSubpageFrame>
        {issueDetailNode}
      </>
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
