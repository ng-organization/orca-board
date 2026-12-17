import type { ProjectGroup, ProjectId } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useMemo, type ChangeEvent, type ReactElement } from "react";
import type { SelectedIssueTarget } from "../../gh/issues/use-issue-detail.ts";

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

/** Collects `remote_repo` projects from the current board snapshot for GitHub page filtering. */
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

/** Shared project filter dropdown reused by Issues and CI views. */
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
