import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

export interface SidebarRecentErrorsEntry {
  readonly count: number;
  readonly active: boolean;
  readonly onOpen: () => void;
}

export interface SidebarHeaderProps {
  readonly locale: Locale;
  readonly waitingAgentCount: number;
  readonly isDisconnected?: boolean;
  readonly recentErrors?: SidebarRecentErrorsEntry | undefined;
  readonly className?: string;
}

function RecentErrorsIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-3.5 shrink-0"
    >
      <circle cx="12" cy="12" r="9" />
      <line x1="12" y1="8" x2="12" y2="12" />
      <line x1="12" y1="16" x2="12.01" y2="16" />
    </svg>
  );
}

function RecentErrorsEntryButton(props: {
  readonly locale: Locale;
  readonly entry: SidebarRecentErrorsEntry;
}): ReactElement {
  const { count, active, onOpen } = props.entry;
  const hasErrors = count > 0;
  const ariaLabel = hasErrors
    ? t(props.locale, "errors.recent.entry_count_aria", { count })
    : t(props.locale, "errors.recent.entry_aria");
  return (
    <button
      type="button"
      data-testid="recent-errors-open-button"
      aria-label={ariaLabel}
      aria-pressed={active}
      title={ariaLabel}
      onClick={onOpen}
      className={mergeClassNames(
        "group inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer appearance-none items-center border-0 bg-transparent p-0 focus-visible:outline-none lg:m-0 lg:min-h-0 lg:min-w-0 lg:justify-center",
        hasErrors ? "-my-1.5 justify-end" : "-m-1.5 justify-center",
      )}
    >
      <span
        className={mergeClassNames(
          "inline-flex min-h-8 min-w-8 items-center justify-center gap-1 rounded-md border px-1.5 py-1 text-caption leading-tight font-medium whitespace-nowrap transition-colors group-focus-visible:outline-2 group-focus-visible:-outline-offset-2 group-focus-visible:outline-accent",
          active
            ? "border-accent bg-bg-selected text-accent"
            : hasErrors
              ? "border-danger-border bg-danger-bg text-danger-fg group-hover:bg-bg-raised-hover"
              : "border-transparent bg-transparent text-text-muted group-hover:border-border-strong group-hover:bg-bg-raised-hover group-hover:text-text-primary",
        )}
      >
        <RecentErrorsIcon />
        {hasErrors ? (
          <span data-testid="recent-errors-badge" className="font-mono text-compact leading-tight tabular-nums">
            {t(props.locale, "errors.recent.entry_badge", { count })}
          </span>
        ) : null}
      </span>
    </button>
  );
}

export function SidebarHeader(props: SidebarHeaderProps): ReactElement {
  const muted = props.isDisconnected === true;
  return (
    <div
      data-testid="sidebar-header"
      className={mergeClassNames(
        "flex shrink-0 items-center justify-between gap-2 px-3 py-2",
        props.className,
      )}
    >
      <span className="min-w-0 truncate text-project leading-tight font-semibold text-text-primary">
        {t(props.locale, "board.conversations_title")}
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        {props.waitingAgentCount > 0 ? (
          <span
            data-testid="waiting-count"
            className={mergeClassNames(
              "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-caption leading-tight font-medium whitespace-nowrap",
              muted
                ? "bg-bg-subtle text-text-muted"
                : "bg-status-waiting-bg text-status-waiting-fg",
            )}
          >
            <span
              aria-hidden="true"
              className={mergeClassNames(
                "size-2 shrink-0 rounded-full",
                muted ? "bg-text-muted" : "bg-status-waiting-fg",
              )}
            />
            <span>
              {t(props.locale, "board.summary_waiting", { count: props.waitingAgentCount })}
            </span>
          </span>
        ) : null}
        {props.recentErrors !== undefined ? (
          <RecentErrorsEntryButton locale={props.locale} entry={props.recentErrors} />
        ) : null}
      </div>
    </div>
  );
}
