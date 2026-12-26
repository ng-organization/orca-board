import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { ShellCollapsibleTrigger } from "../../shared/shell/ShellCollapsible.tsx";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { StatusDotIcon } from "../../terminals/tree/TerminalTreeParts.tsx";
import type { ProjectTreeSection } from "./terminal-tree.ts";

export function projectDisplayName(
  locale: Locale,
  project: ProjectTreeSection["project"],
): string {
  if (project.kind === "other") return t(locale, "board.project_other_name");
  if (project.kind === "resolving") return t(locale, "board.project_resolving_name");
  return project.name;
}

function ProjectWaitingBadge(props: {
  readonly locale: Locale;
  readonly section: ProjectTreeSection;
}): ReactElement | null {
  const { locale, section } = props;
  if (section.waitingCount <= 0) return null;
  return (
    <span
      className="shrink-0 text-caption leading-tight font-semibold whitespace-nowrap text-status-waiting-fg"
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
  if (section.agentCount <= 0) {
    return (
      <span className="shrink-0 text-caption leading-tight whitespace-nowrap text-text-muted">
        {t(locale, "board.project_terminal_count", { count: section.plainCount })}
      </span>
    );
  }
  if (section.workingCount <= 0) {
    return (
      <span
        className="shrink-0 text-caption leading-tight whitespace-nowrap text-text-muted tabular-nums"
        aria-label={t(locale, "board.project_agent_count", { count: section.agentCount })}
      >
        {t(locale, "board.project_agent_total_value", { count: String(section.agentCount) })}
      </span>
    );
  }
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-caption leading-tight whitespace-nowrap text-text-muted tabular-nums">
      <span className="status-dot status-dot--working" aria-hidden="true">
        <StatusDotIcon kind="working" />
      </span>
      <span className="sr-only">{t(locale, "board.status_working")}</span>
      {t(locale, "board.project_agent_working_ratio", {
        active: String(section.workingCount),
        total: String(section.agentCount),
      })}
    </span>
  );
}

export function ProjectCardHeader(props: {
  readonly locale: Locale;
  readonly section: ProjectTreeSection;
  readonly isExpanded: boolean;
}): ReactElement {
  const { locale, section, isExpanded } = props;
  const displayName = projectDisplayName(locale, section.project);
  return (
    <div
      className="relative flex min-h-11 min-w-0 items-center gap-1.5 rounded-xl px-3 py-2 transition-colors hover:bg-bg-hover has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-accent lg:min-h-(--size-sidebar-row-height)"
      data-testid={`project-row-${section.project.id}`}
    >
      <span className="inline-flex size-4 shrink-0 items-center justify-center">
        <ShellCollapsibleTrigger
          ariaLabel={t(locale, "board.project_toggle_aria", { name: displayName })}
          className="absolute inset-0 inline-flex cursor-pointer items-center justify-start p-0 pl-3 text-text-muted focus-visible:outline-none lg:static lg:size-4 lg:justify-center lg:pl-0 lg:after:absolute lg:after:inset-0"
        >
          <span className="inline-flex size-4 shrink-0 items-center justify-center">
            <span
              className={mergeClassNames("disclosure-chevron", isExpanded && "disclosure-chevron--open")}
              aria-hidden="true"
            />
          </span>
        </ShellCollapsibleTrigger>
      </span>
      <h2 className="m-0 min-w-0 truncate text-project leading-tight font-semibold text-text-primary">
        {t(locale, "board.project_title", { name: displayName })}
      </h2>
      {section.hasPinned ? (
        <span data-pin-icon="true" aria-hidden="true" className="terminal-pin-icon shrink-0 text-accent" />
      ) : null}
      <span className="ml-auto flex shrink-0 items-center gap-2">
        <ProjectWaitingBadge locale={locale} section={section} />
        <ProjectItemCount locale={locale} section={section} />
      </span>
    </div>
  );
}
