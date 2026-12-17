import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

export interface SidebarBottomEntriesProps {
  readonly locale: Locale;
  readonly isDevicesOpen?: boolean;
  readonly onOpenDevices: () => void;
  readonly onToggleLocale: () => void;
  readonly className?: string;
}

function DevicesIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="size-4 shrink-0">
      <rect x="2.5" y="4" width="11" height="8.5" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M1.5 14.5h11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <rect x="13" y="7.5" width="4.5" height="8" rx="1" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function GlobeIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="size-4 shrink-0">
      <circle cx="10" cy="10" r="7" stroke="currentColor" strokeWidth="1.5" />
      <path d="M3.5 10h13M10 3c2 2 3 4.3 3 7s-1 5-3 7c-2-2-3-4.3-3-7s1-5 3-7Z" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

export function SidebarBottomEntries(props: SidebarBottomEntriesProps): ReactElement {
  const devicesActive = props.isDevicesOpen === true;
  return (
    <nav
      data-testid="sidebar-bottom-entries"
      aria-label={t(props.locale, "board.sidebar_bottom_nav_aria")}
      className={mergeClassNames(
        "flex shrink-0 items-center justify-between gap-2 border-t border-border-subtle px-2 py-2",
        props.className,
      )}
    >
      <button
        type="button"
        data-testid="devices-open-button"
        aria-pressed={devicesActive}
        onClick={props.onOpenDevices}
        className={mergeClassNames(
          "inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1.5 text-caption leading-tight font-medium whitespace-nowrap",
          devicesActive
            ? "border-accent bg-bg-selected text-accent"
            : "border-transparent bg-transparent text-text-secondary hover:border-border-strong hover:bg-bg-raised-hover hover:text-text-primary",
        )}
      >
        <DevicesIcon />
        <span>{t(props.locale, "board.devices_entry")}</span>
      </button>
      <button
        type="button"
        data-testid="locale-toggle"
        aria-label={t(props.locale, "board.locale_toggle_aria")}
        onClick={props.onToggleLocale}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-transparent bg-transparent px-2 py-1.5 text-caption leading-tight font-medium whitespace-nowrap text-text-secondary hover:border-border-strong hover:bg-bg-raised-hover hover:text-text-primary"
      >
        <GlobeIcon />
        <span>{t(props.locale, "board.locale_toggle_short")}</span>
      </button>
    </nav>
  );
}
