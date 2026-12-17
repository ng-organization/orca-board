import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

export type BottomNavEntry = "devices" | "issues" | "ci";

export interface SidebarBottomEntriesProps {
  readonly locale: Locale;
  readonly activeEntry?: BottomNavEntry | null;
  readonly onOpenDevices: () => void;
  readonly onOpenIssues: () => void;
  readonly onOpenCi: () => void;
  readonly onToggleLocale: () => void;
  readonly className?: string;
}

function DevicesIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-3.5 shrink-0">
      <rect x="3" y="4" width="18" height="12" rx="2" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      <line x1="2" y1="20" x2="22" y2="20" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
    </svg>
  );
}

function IssuesIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-3.5 shrink-0">
      <rect x="5" y="3" width="14" height="18" rx="2" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      <line x1="9" y1="8" x2="15" y2="8" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
      <line x1="9" y1="12" x2="15" y2="12" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
      <line x1="9" y1="16" x2="12" y2="16" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
    </svg>
  );
}

function CiIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-3.5 shrink-0">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.9" />
      <polyline points="8.5 12.5 11 15 15.5 9.5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

const ENTRY_BASE_CLASS =
  "inline-flex cursor-pointer items-center justify-center gap-1 rounded-md border px-1.5 py-1.5 text-caption leading-tight font-medium whitespace-nowrap";
const ENTRY_ACTIVE_CLASS = "border-accent bg-bg-selected text-accent";
const ENTRY_IDLE_CLASS =
  "border-transparent bg-transparent text-text-secondary hover:border-border-strong hover:bg-bg-raised-hover hover:text-text-primary";

function entryButtonClass(active: boolean): string {
  return mergeClassNames(ENTRY_BASE_CLASS, active ? ENTRY_ACTIVE_CLASS : ENTRY_IDLE_CLASS);
}

export function SidebarBottomEntries(props: SidebarBottomEntriesProps): ReactElement {
  const activeEntry = props.activeEntry ?? null;
  const devicesActive = activeEntry === "devices";
  const issuesActive = activeEntry === "issues";
  const ciActive = activeEntry === "ci";
  return (
    <nav
      data-testid="sidebar-bottom-entries"
      aria-label={t(props.locale, "board.sidebar_bottom_nav_aria")}
      className={mergeClassNames(
        "flex shrink-0 items-center justify-between gap-1 border-t border-border-subtle px-2 py-2",
        props.className,
      )}
    >
      <button
        type="button"
        data-testid="devices-open-button"
        aria-pressed={devicesActive}
        onClick={props.onOpenDevices}
        className={entryButtonClass(devicesActive)}
      >
        <DevicesIcon />
        <span>{t(props.locale, "board.devices_entry")}</span>
      </button>
      <button
        type="button"
        data-testid="issues-open-button"
        aria-pressed={issuesActive}
        onClick={props.onOpenIssues}
        className={entryButtonClass(issuesActive)}
      >
        <IssuesIcon />
        <span>{t(props.locale, "board.issues_entry")}</span>
      </button>
      <button
        type="button"
        data-testid="ci-open-button"
        aria-pressed={ciActive}
        onClick={props.onOpenCi}
        className={entryButtonClass(ciActive)}
      >
        <CiIcon />
        <span>{t(props.locale, "board.ci_entry")}</span>
      </button>
      <button
        type="button"
        data-testid="locale-toggle"
        aria-label={t(props.locale, "board.locale_toggle_aria")}
        onClick={props.onToggleLocale}
        className={entryButtonClass(false)}
      >
        <span>{t(props.locale, "board.locale_toggle_short")}</span>
      </button>
    </nav>
  );
}
