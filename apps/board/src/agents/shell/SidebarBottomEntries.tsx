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

/** 图标右边最窄处只放得下两个字符（320 宽英文抽屉），再长的件数就得抬到图标上面。 */
function isLongBadge(badge: OverviewWaitingBadge): boolean {
  return badge.text.length > 2;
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
  return (
    <button
      type="button" data-testid={`${props.entry}-open-button`} aria-pressed={active} onClick={props.onClick}
      className={bottomNavButtonClass(props.layout, active)}
    >
      <BottomNavIcon name={props.entry} className={bottomNavIconClass(props.layout)} />
      <span>{props.label}</span>
      {badge !== null ? (
        <span
          data-testid={`${props.entry}-waiting-badge`}
          className={mergeClassNames(
            "pointer-events-none inline-flex items-center justify-center rounded-full text-micro leading-none font-medium whitespace-nowrap tabular-nums",
            // 手机上件数不占位置：短的叠在图标右上角，长的抬到图标上面。
            props.layout === "desktop" ? "ml-0.5 px-1 py-0.5" : "absolute top-0 left-1/2",
            props.layout === "phone" && isLongBadge(badge) ? "h-2.75 -translate-x-1/2 px-1" : undefined,
            props.layout === "phone" && !isLongBadge(badge) ? "h-4 min-w-4 translate-x-2.5 px-0.5" : undefined,
            badge.isLit ? "bg-status-waiting-bg text-status-waiting-fg" : "bg-bg-subtle text-text-muted",
          )}
        >
          {badge.text}
        </span>
      ) : null}
    </button>
  );
}

const BAR_INNER_LAYOUT_CLASS: Readonly<Record<BottomNavLayout, string>> = {
  phone: "items-center gap-0.5 px-1 py-1",
  desktop: "items-center gap-1 px-1.5 py-1",
};

// 四个按钮一起加高、内容靠下，件数落在图标上面那条空里；底栏仍是 53px，图标只往下挪。
const LIFTED_BAR_CLASS = "py-0 *:h-13 *:justify-end *:pb-0.5";

export function SidebarBottomEntries(props: SidebarBottomEntriesProps): ReactElement {
  const { locale, layout, activeEntry } = props;
  const overviewWaitingBadge = useOverviewWaitingCount();
  const isLifted = layout === "phone" && props.onOpenOverview !== undefined && overviewWaitingBadge !== null && isLongBadge(overviewWaitingBadge);
  const shared = { layout, activeEntry };
  return (
    <nav
      data-testid="sidebar-bottom-entries"
      aria-label={t(locale, "board.sidebar_bottom_nav_aria")}
      className={mergeClassNames(
        "shrink-0 border-t border-border-subtle",
        // 高度就是左栏滚动时给底栏留的那一截，两处用同一个数，选中的行不会被压住。
        layout === "desktop" ? "h-(--size-sidebar-sticky-bottom)" : undefined,
        props.className,
      )}
    >
      <div className={mergeClassNames("relative flex h-full w-full", BAR_INNER_LAYOUT_CLASS[layout], isLifted ? LIFTED_BAR_CLASS : undefined)}>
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
      </div>
    </nav>
  );
}
