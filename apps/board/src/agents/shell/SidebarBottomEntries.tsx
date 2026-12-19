import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

export type BottomNavEntry = "devices" | "issues" | "ci" | "quota";

export interface SidebarBottomEntriesProps {
  readonly locale: Locale;
  readonly activeEntry?: BottomNavEntry | null;
  readonly onOpenDevices: () => void;
  readonly onOpenIssues: () => void;
  readonly onOpenCi: () => void;
  readonly onOpenQuota: () => void;
  readonly onToggleLocale: () => void;
  readonly className?: string;
}

function DevicesIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-3 shrink-0">
      <rect x="3" y="4" width="18" height="12" rx="2" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      <line x1="2" y1="20" x2="22" y2="20" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
    </svg>
  );
}

function IssuesIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-3 shrink-0">
      <rect x="5" y="3" width="14" height="18" rx="2" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
      <line x1="9" y1="8" x2="15" y2="8" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
      <line x1="9" y1="12" x2="15" y2="12" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
      <line x1="9" y1="16" x2="12" y2="16" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
    </svg>
  );
}

function CiIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-3 shrink-0">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.9" />
      <polyline points="8.5 12.5 11 15 15.5 9.5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function QuotaIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-3 shrink-0">
      <path d="M5 17a8 8 0 1 1 14 0" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
      <line x1="12" y1="13" x2="16" y2="9" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
      <circle cx="12" cy="13" r="1.4" fill="currentColor" />
    </svg>
  );
}

const ENTRY_BASE_CLASS =
  "inline-flex min-w-0 cursor-pointer items-center justify-center gap-0.5 rounded-md border px-1 py-1.5 text-caption leading-tight font-medium whitespace-nowrap";
const ENTRY_ACTIVE_CLASS = "border-accent bg-bg-selected text-accent";
const ENTRY_IDLE_CLASS =
  "border-transparent bg-transparent text-text-secondary hover:border-border-strong hover:bg-bg-raised-hover hover:text-text-primary";

function entryButtonClass(active: boolean): string {
  return mergeClassNames(ENTRY_BASE_CLASS, active ? ENTRY_ACTIVE_CLASS : ENTRY_IDLE_CLASS);
}

function BottomNavButton(props: {
  readonly testId: string;
  readonly active: boolean;
  readonly onClick: () => void;
  readonly icon: ReactElement;
  readonly label: ReturnType<typeof t>;
}): ReactElement {
  return (
    <button
      type="button"
      data-testid={props.testId}
      aria-pressed={props.active}
      onClick={props.onClick}
      className={entryButtonClass(props.active)}
    >
      {props.icon}
      <span>{props.label}</span>
    </button>
  );
}

export function SidebarBottomEntries(props: SidebarBottomEntriesProps): ReactElement {
  const activeEntry = props.activeEntry ?? null;
  return (
    <nav
      data-testid="sidebar-bottom-entries"
      aria-label={t(props.locale, "board.sidebar_bottom_nav_aria")}
      className={mergeClassNames(
        "flex shrink-0 items-center justify-between gap-0.5 border-t border-border-subtle px-1.5 py-2",
        props.className,
      )}
    >
      <BottomNavButton testId="devices-open-button" active={activeEntry === "devices"} onClick={props.onOpenDevices} icon={<DevicesIcon />} label={t(props.locale, "board.devices_entry")} />
      <BottomNavButton testId="issues-open-button" active={activeEntry === "issues"} onClick={props.onOpenIssues} icon={<IssuesIcon />} label={t(props.locale, "board.issues_entry")} />
      <BottomNavButton testId="ci-open-button" active={activeEntry === "ci"} onClick={props.onOpenCi} icon={<CiIcon />} label={t(props.locale, "board.ci_entry")} />
      <BottomNavButton testId="quota-open-button" active={activeEntry === "quota"} onClick={props.onOpenQuota} icon={<QuotaIcon />} label={t(props.locale, "board.quota_entry")} />
      <button
        type="button"
        data-testid="locale-toggle"
        aria-label={t(props.locale, "board.locale_toggle_aria")}
        onClick={props.onToggleLocale}
        className={mergeClassNames(entryButtonClass(false), "shrink-0")}
      >
        <span>{t(props.locale, "board.locale_toggle_short")}</span>
      </button>
    </nav>
  );
}
