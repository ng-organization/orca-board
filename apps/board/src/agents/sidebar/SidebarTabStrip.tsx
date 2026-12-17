import type { ProjectGroup, ProjectId } from "@orca-board/contract";
import {
  t,
  type EnMessages,
  type Locale,
  type MessageKey,
  type MessageParamsForEntry,
  type ZhCnMessages,
} from "@orca-board/i18n";
import { useId, useMemo, useRef, type ChangeEvent, type KeyboardEvent, type ReactElement } from "react";
import { SidebarCiPage } from "../../gh/ci/SidebarCiPage.tsx";
import { SidebarIssuesPage } from "../../gh/issues/SidebarIssuesPage.tsx";
import type { SelectedIssueTarget } from "../../gh/issues/use-issue-detail.ts";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";

export type SidebarTabId = "conversations" | "issues" | "ci";

type ParameterlessMessageKey = {
  [K in MessageKey]: MessageParamsForEntry<ZhCnMessages[K], EnMessages[K]> extends undefined
    ? K
    : never;
}[MessageKey];

const ALL_PROJECTS_VALUE = "";

export interface RemoteRepoProjectOption {
  readonly id: ProjectId;
  readonly name: string;
}

export interface SidebarProjectFilterProps {
  readonly locale: Locale;
  readonly projects: readonly ProjectGroup[];
  readonly selectedProjectId: ProjectId | null;
  readonly onSelectProjectId: (projectId: ProjectId | null) => void;
}

function compareRepoOptions(a: RemoteRepoProjectOption, b: RemoteRepoProjectOption): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/** Collects `remote_repo` projects from the current board snapshot for sidebar filtering. */
export function listRemoteRepoProjects(
  projects: readonly ProjectGroup[],
): readonly RemoteRepoProjectOption[] {
  return projects
    .filter((project) => project.kind === "remote_repo")
    .map((project) => ({ id: project.id, name: project.name }))
    .sort(compareRepoOptions);
}

/** Returns `selectedProjectId` when it still matches a `remote_repo` project in `projects`, otherwise `null`. */
export function resolveEffectiveProjectId(
  projects: readonly ProjectGroup[],
  selectedProjectId: ProjectId | null,
): ProjectId | null {
  if (selectedProjectId === null) return null;
  return projects.some(
    (project) => project.kind === "remote_repo" && project.id === selectedProjectId,
  )
    ? selectedProjectId
    : null;
}

/** Checks whether `target` belongs to a `remote_repo` in `projects` and matches `selectedProjectId` (or `"All"`). */
export function isIssueTargetInScope(
  projects: readonly ProjectGroup[],
  selectedProjectId: ProjectId | null,
  target: SelectedIssueTarget,
): boolean {
  if (selectedProjectId !== null && target.projectId !== selectedProjectId) return false;
  return projects.some(
    (project) => project.kind === "remote_repo" && project.id === target.projectId,
  );
}

/** Shared project filter dropdown reused by sidebar views such as Issues and CI. */
export function SidebarProjectFilter(props: SidebarProjectFilterProps): ReactElement {
  const options = useMemo(() => listRemoteRepoProjects(props.projects), [props.projects]);
  const selectedValue =
    resolveEffectiveProjectId(props.projects, props.selectedProjectId) ?? ALL_PROJECTS_VALUE;

  const handleChange = (event: ChangeEvent<HTMLSelectElement>): void => {
    const rawValue = event.currentTarget.value;
    if (rawValue === ALL_PROJECTS_VALUE) {
      props.onSelectProjectId(null);
      return;
    }
    const matched = options.find((opt) => opt.id === rawValue);
    props.onSelectProjectId(matched !== undefined ? matched.id : null);
  };

  return (
    <div className="sidebar-project-filter">
      <select
        className="sidebar-project-filter-select"
        data-testid="sidebar-project-filter"
        aria-label={t(props.locale, "board.sidebar_project_filter_aria")}
        value={selectedValue}
        onChange={handleChange}
      >
        <option value={ALL_PROJECTS_VALUE}>
          {t(props.locale, "board.sidebar_project_filter_all")}
        </option>
        {options.map((opt) => (
          <option key={opt.id} value={opt.id}>
            {t(props.locale, "board.project_title", { name: opt.name })}
          </option>
        ))}
      </select>
    </div>
  );
}

interface SidebarTabPageContext {
  readonly locale: Locale;
  readonly projects: readonly ProjectGroup[];
  readonly selectedProjectId: ProjectId | null;
  readonly onSelectProjectId: (projectId: ProjectId | null) => void;
  readonly selectedIssue?: SelectedIssueTarget | null;
  readonly onSelectIssue?: (target: SelectedIssueTarget) => void;
  readonly apiBundle: BoardApiClientBundle;
  readonly referenceNowMs: number;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly renderConversations: () => ReactElement;
}

export interface SidebarTabsPanelProps extends SidebarTabPageContext {
  readonly activeTab: SidebarTabId;
  readonly onSelectTab: (tabId: SidebarTabId) => void;
}

interface SidebarTabSpec {
  readonly id: SidebarTabId;
  readonly labelKey: ParameterlessMessageKey;
  readonly renderPage: (context: SidebarTabPageContext) => ReactElement;
}

function renderProjectFilter(context: SidebarTabPageContext): ReactElement {
  return (
    <SidebarProjectFilter
      locale={context.locale}
      projects={context.projects}
      selectedProjectId={context.selectedProjectId}
      onSelectProjectId={context.onSelectProjectId}
    />
  );
}

const SIDEBAR_TABS: readonly SidebarTabSpec[] = [
  {
    id: "conversations",
    labelKey: "board.sidebar_tab_conversations",
    renderPage: (context) => context.renderConversations(),
  },
  {
    id: "issues",
    labelKey: "board.sidebar_tab_issues",
    renderPage: (context) => (
      <SidebarIssuesPage
        locale={context.locale}
        projects={listRemoteRepoProjects(context.projects)}
        selectedProjectId={context.selectedProjectId}
        projectFilter={renderProjectFilter(context)}
        apiBundle={context.apiBundle}
        selectedIssue={context.selectedIssue ?? null}
        {...(context.onSelectIssue !== undefined ? { onSelectIssue: context.onSelectIssue } : {})}
        onUnauthorized={context.onUnauthorized}
        onVersionMismatch={context.onVersionMismatch}
      />
    ),
  },
  {
    id: "ci",
    labelKey: "board.sidebar_tab_ci",
    renderPage: (context) => (
      <SidebarCiPage
        locale={context.locale}
        selectedProjectId={context.selectedProjectId}
        projectFilter={renderProjectFilter(context)}
        apiBundle={context.apiBundle}
        referenceNowMs={context.referenceNowMs}
        onUnauthorized={context.onUnauthorized}
        onVersionMismatch={context.onVersionMismatch}
      />
    ),
  },
];

function tabDomId(prefix: string, tabId: SidebarTabId): string {
  return `${prefix}-tab-${tabId}`;
}

function panelDomId(prefix: string, tabId: SidebarTabId): string {
  return `${prefix}-panel-${tabId}`;
}

function resolveTargetTabIndex(key: string, currentIndex: number, count: number): number | null {
  if (count <= 0) return null;
  if (key === "ArrowRight") return (currentIndex + 1) % count;
  if (key === "ArrowLeft") return (currentIndex - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}

function focusTabAtIndex(tabList: HTMLDivElement | null, index: number): void {
  const target = tabList?.querySelectorAll('[role="tab"]').item(index);
  if (target instanceof HTMLElement) target.focus();
}

function SidebarTabStrip(props: {
  readonly locale: Locale;
  readonly idPrefix: string;
  readonly activeTab: SidebarTabId;
  readonly onSelectTab: (tabId: SidebarTabId) => void;
}): ReactElement {
  const tabListRef = useRef<HTMLDivElement>(null);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number): void => {
    const nextIndex = resolveTargetTabIndex(event.key, index, SIDEBAR_TABS.length);
    if (nextIndex === null) return;
    const nextTab = SIDEBAR_TABS[nextIndex];
    if (nextTab === undefined) return;
    event.preventDefault();
    props.onSelectTab(nextTab.id);
    focusTabAtIndex(tabListRef.current, nextIndex);
  };

  return (
    <div
      ref={tabListRef}
      className="sidebar-tabs"
      role="tablist"
      aria-label={t(props.locale, "board.sidebar_tabs_aria")}
    >
      {SIDEBAR_TABS.map((tab, index) => {
        const isSelected = tab.id === props.activeTab;
        return (
          <button
            key={tab.id}
            id={tabDomId(props.idPrefix, tab.id)}
            type="button"
            role="tab"
            aria-selected={isSelected}
            aria-controls={panelDomId(props.idPrefix, tab.id)}
            tabIndex={isSelected ? 0 : -1}
            className={`sidebar-tab${isSelected ? " sidebar-tab--active" : ""}`}
            data-sidebar-tab={tab.id}
            onClick={() => { props.onSelectTab(tab.id); }}
            onKeyDown={(event) => { handleTabKeyDown(event, index); }}
          >
            {t(props.locale, tab.labelKey)}
          </button>
        );
      })}
    </div>
  );
}

/** Table-driven sidebar tab strip and associated WAI-ARIA tabpanels. */
export function SidebarTabsPanel(props: SidebarTabsPanelProps): ReactElement {
  const baseId = useId();
  return (
    <>
      <SidebarTabStrip
        locale={props.locale}
        idPrefix={baseId}
        activeTab={props.activeTab}
        onSelectTab={props.onSelectTab}
      />
      {SIDEBAR_TABS.map((tab) => {
        const isSelected = tab.id === props.activeTab;
        return (
          <div
            key={tab.id}
            id={panelDomId(baseId, tab.id)}
            role="tabpanel"
            className="sidebar-tabpanel"
            aria-labelledby={tabDomId(baseId, tab.id)}
            hidden={!isSelected}
          >
            {isSelected ? tab.renderPage(props) : null}
          </div>
        );
      })}
    </>
  );
}
