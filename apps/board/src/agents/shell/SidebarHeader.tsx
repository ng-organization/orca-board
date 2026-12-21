import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

export interface SidebarHeaderProps {
  readonly locale: Locale;
  readonly waitingAgentCount: number;
  readonly isDisconnected?: boolean;
  readonly recentErrorCount?: number;
  readonly isRecentErrorsActive?: boolean;
  readonly onOpenRecentErrors?: (() => void) | undefined;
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
  readonly count: number;
  readonly active: boolean;
  readonly onOpen: () => void;
}): ReactElement {
  const hasErrors = props.count > 0;
  const ariaLabel = hasErrors
    ? t(props.locale, "errors.recent.entry_count_aria", { count: props.count })
    : t(props.locale, "errors.recent.entry_aria");
  return (
    <button
      type="button"
      data-testid="recent-errors-open-button"
      aria-label={ariaLabel}
      aria-pressed={props.active}
      title={ariaLabel}
      onClick={props.onOpen}
      className={mergeClassNames(
        "inline-flex min-h-8 min-w-8 shrink-0 cursor-pointer appearance-none items-center justify-center gap-1 rounded-md border px-1.5 py-1 text-caption leading-tight font-medium whitespace-nowrap transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent",
        props.active
          ? "border-accent bg-bg-selected text-accent"
          : hasErrors
            ? "border-danger-border bg-danger-bg text-danger-fg hover:bg-bg-raised-hover"
            : "border-transparent bg-transparent text-text-muted hover:border-border-strong hover:bg-bg-raised-hover hover:text-text-primary",
      )}
    >
      <RecentErrorsIcon />
      {hasErrors ? (
        <span data-testid="recent-errors-badge" className="font-mono text-compact leading-tight tabular-nums">
          {t(props.locale, "errors.recent.entry_badge", { count: props.count })}
        </span>
      ) : null}
    </button>
  );
}

export function SidebarHeader(props: SidebarHeaderProps): ReactElement {
  const muted = props.isDisconnected === true;
  const recentErrorCount = props.recentErrorCount ?? 0;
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
        {props.onOpenRecentErrors !== undefined ? (
          <RecentErrorsEntryButton
            locale={props.locale}
            count={recentErrorCount}
            active={props.isRecentErrorsActive === true}
            onOpen={props.onOpenRecentErrors}
          />
        ) : null}
      </div>
    </div>
  );
}
