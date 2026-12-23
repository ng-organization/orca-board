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

const ENTRY_BASE_CLASS =
  "inline-flex flex-auto cursor-pointer items-center justify-center rounded-md border px-px py-1.5 text-caption leading-tight font-medium whitespace-nowrap";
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
        "flex shrink-0 flex-wrap items-center border-t border-border-subtle px-px py-2",
        props.className,
      )}
    >
      <BottomNavButton testId="devices-open-button" active={activeEntry === "devices"} onClick={props.onOpenDevices} label={t(props.locale, "board.devices_entry")} />
      <BottomNavButton testId="issues-open-button" active={activeEntry === "issues"} onClick={props.onOpenIssues} label={t(props.locale, "board.issues_entry")} />
      <BottomNavButton testId="ci-open-button" active={activeEntry === "ci"} onClick={props.onOpenCi} label={t(props.locale, "board.ci_entry")} />
      <BottomNavButton testId="quota-open-button" active={activeEntry === "quota"} onClick={props.onOpenQuota} label={t(props.locale, "board.quota_entry")} />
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
