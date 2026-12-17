import type { ProjectGroup } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { SidebarCiPage } from "../../gh/ci/SidebarCiPage.tsx";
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
  readonly hidden?: boolean;
  readonly children: SafeJsxChildren;
}): ReactElement {
  return (
    <section className="main-subpage-view" hidden={props.hidden === true}>
      <header className="detail-header">
        <div className="detail-header-left">
          <MobileDrawerTrigger locale={props.locale} />
          <h2 className="detail-title">{props.title}</h2>
        </div>
      </header>
      <div className="main-subpage-scroll">{props.children}</div>
    </section>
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
  readonly onVersionMismatch: () => void;
}

export function renderMainStageSubpage(input: MainStageSubpageInput): ReactElement | null {
  const { activeMainPage, locale, projects, apiBundle, referenceNowMs, subpages, issueDetailNode } = input;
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
        <MainStageSubpageFrame locale={locale} title={t(locale, "board.issues_entry")} hidden={issueDetailNode !== null}>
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
    <MainStageSubpageFrame locale={locale} title={t(locale, "board.ci_entry")}>
      <SidebarCiPage
        locale={locale}
        selectedProjectId={subpages.selectedProjectId}
        projectFilter={filterNode}
        apiBundle={apiBundle}
        referenceNowMs={referenceNowMs}
        onUnauthorized={subpages.onUnauthorized}
        onVersionMismatch={input.onVersionMismatch}
      />
    </MainStageSubpageFrame>
  );
}
