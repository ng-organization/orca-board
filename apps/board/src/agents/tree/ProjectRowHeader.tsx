import type { ProjectId } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import type { ProjectTreeSection } from "./terminal-tree.ts";

export function projectDisplayName(
  locale: Locale,
  project: ProjectTreeSection["project"],
): string {
  return project.kind === "other"
    ? t(locale, "board.project_other_name")
    : project.name;
}

function ProjectWaitingBadge(props: {
  readonly locale: Locale;
  readonly section: ProjectTreeSection;
}): ReactElement | null {
  const { locale, section } = props;
  if (section.waitingCount <= 0) return null;
  return (
    <span
      className="project-waiting-badge"
      data-testid={`project-waiting-mark-${section.project.id}`}
    >
      {t(locale, "board.project_waiting_badge", { count: section.waitingCount })}
    </span>
  );
}

function ProjectItemCount(props: {
  readonly locale: Locale;
  readonly section: ProjectTreeSection;
}): ReactElement {
  const { locale, section } = props;
  return (
    <span className="project-agent-count">
      {section.agentCount > 0
        ? t(locale, "board.project_agent_count", { count: section.agentCount })
        : t(locale, "board.project_terminal_count", { count: section.plainCount })}
    </span>
  );
}

export function ProjectHeader(props: {
  readonly locale: Locale;
  readonly section: ProjectTreeSection;
}): ReactElement {
  const { locale, section } = props;
  return (
    <header className="project-header">
      <div className="project-header-main">
        <h2 className="project-name">
          {t(locale, "board.project_title", { name: projectDisplayName(locale, section.project) })}
        </h2>
        <ProjectWaitingBadge locale={locale} section={section} />
      </div>
      <ProjectItemCount locale={locale} section={section} />
    </header>
  );
}

export function SidebarProjectRow(props: {
  readonly locale: Locale;
  readonly section: ProjectTreeSection;
  readonly isExpanded: boolean;
  readonly onToggleProject: (projectId: ProjectId) => void;
}): ReactElement {
  const { locale, section, isExpanded } = props;
  const displayName = projectDisplayName(locale, section.project);
  return (
    <div
      className="project-row"
      data-testid={`project-row-${section.project.id}`}
    >
      <button
        type="button"
        className="project-row-toggle"
        aria-expanded={isExpanded}
        aria-label={t(locale, "board.project_toggle_aria", { name: displayName })}
        onClick={() => { props.onToggleProject(section.project.id); }}
      >
        <span
          className={`disclosure-chevron${isExpanded ? " disclosure-chevron--open" : ""}`}
          aria-hidden="true"
        />
      </button>
      <h2 className="project-name">
        {t(locale, "board.project_title", { name: displayName })}
      </h2>
      <ProjectWaitingBadge locale={locale} section={section} />
      <ProjectItemCount locale={locale} section={section} />
    </div>
  );
}
