import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { bottomNavButtonClass, bottomNavIconClass } from "../bottom-nav/bottom-nav-button-class.ts";
import type { BottomNavEntry, BottomNavHandlers, BottomNavLayout } from "../bottom-nav/bottom-nav-entry.ts";
import { BottomNavIcon } from "../bottom-nav/BottomNavIcon.tsx";
import { SidebarMoreMenu } from "../bottom-nav/SidebarMoreMenu.tsx";
import { useOverviewWaitingCount, type OverviewWaitingBadge } from "./MobileDrawerContext.tsx";

export interface SidebarBottomEntriesProps extends BottomNavHandlers {
  readonly locale: Locale;
  readonly layout: BottomNavLayout;
  readonly activeEntry: BottomNavEntry | null;
  readonly onToggleLocale: () => void;
  readonly className?: string;
}

function BottomNavButton(props: {
  readonly entry: "conversations" | "overview" | "issues";
  readonly layout: BottomNavLayout;
  readonly activeEntry: BottomNavEntry | null;
  readonly label: LocalizedText;
  readonly badge?: OverviewWaitingBadge | null;
  readonly onClick: () => void;
}): ReactElement {
  const active = props.activeEntry === props.entry;
  const badge = props.badge ?? null;
  const isPhoneBadge = props.layout === "phone" && badge !== null;
  return (
    <button
      type="button" data-testid={`${props.entry}-open-button`} aria-pressed={active} onClick={props.onClick}
      className={bottomNavButtonClass(props.layout, active, isPhoneBadge)}
    >
      <BottomNavIcon name={props.entry} className={mergeClassNames(bottomNavIconClass(props.layout), isPhoneBadge ? "col-start-1 row-start-1" : undefined)} />
      <span className={isPhoneBadge ? "col-start-1 row-start-2" : undefined}>{props.label}</span>
      {badge !== null ? (
        <span
          data-testid={`${props.entry}-waiting-badge`}
          className={mergeClassNames(
            "pointer-events-none inline-flex items-center justify-center rounded-full px-1 py-0.5 text-micro leading-none font-medium whitespace-nowrap tabular-nums",
            // Keep label first in DOM order; on phone the badge sits beside the icon so bar height stays at 44px.
            isPhoneBadge ? "col-start-2 row-start-1 justify-self-start" : "ml-0.5",
            badge.isLit ? "bg-status-waiting-bg text-status-waiting-fg" : "bg-bg-subtle text-text-muted",
          )}
        >
          {badge.text}
        </span>
      ) : null}
    </button>
  );
}

const BAR_LAYOUT_CLASS: Readonly<Record<BottomNavLayout, string>> = {
  phone: "items-center gap-0.5 px-1 py-1",
  // 高度就是左栏滚动时给底栏留的那一截，两处用同一个数，选中的行不会被压住。
  desktop: "h-(--size-sidebar-sticky-bottom) items-center gap-1 px-1.5 py-1",
};

export function SidebarBottomEntries(props: SidebarBottomEntriesProps): ReactElement {
  const { locale, layout, activeEntry } = props;
  const overviewWaitingBadge = useOverviewWaitingCount();
  const shared = { layout, activeEntry };
  return (
    <nav
      data-testid="sidebar-bottom-entries"
      aria-label={t(locale, "board.sidebar_bottom_nav_aria")}
      className={mergeClassNames("flex shrink-0 border-t border-border-subtle", BAR_LAYOUT_CLASS[layout], props.className)}
    >
      {layout === "phone" ? (
        <BottomNavButton {...shared} entry="conversations" label={t(locale, "board.conversations_title")} onClick={props.onOpenConversations} />
      ) : null}
      {props.onOpenOverview !== undefined ? (
        <BottomNavButton {...shared} entry="overview" label={t(locale, "board.overview_entry")} badge={overviewWaitingBadge} onClick={props.onOpenOverview} />
      ) : null}
      <BottomNavButton {...shared} entry="issues" label={t(locale, "board.issues_entry")} onClick={props.onOpenIssues} />
      <SidebarMoreMenu
        {...shared} locale={locale} onOpenCi={props.onOpenCi} onOpenQuota={props.onOpenQuota} onOpenDevices={props.onOpenDevices}
        onOpenRoles={props.onOpenRoles} onToggleLocale={props.onToggleLocale}
      />
    </nav>
  );
}
