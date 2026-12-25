import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement, RefObject } from "react";
import { useCallback } from "react";
import { ShellDrawer, type SafeJsxChildren } from "./ShellDrawer.tsx";
import type { BottomNavEntry, BottomNavHandlers } from "../bottom-nav/bottom-nav-entry.ts";
import { SidebarBottomEntries } from "./SidebarBottomEntries.tsx";
import { SidebarHeader, type SidebarRecentErrorsEntry } from "./SidebarHeader.tsx";

export interface BoardListDrawerProps extends BottomNavHandlers {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly locale: Locale;
  readonly waitingAgentCount: number;
  readonly isDisconnected: boolean;
  readonly activeEntry: BottomNavEntry | null;
  readonly recentErrors?: SidebarRecentErrorsEntry | undefined;
  readonly onToggleLocale: () => void;
  /** 仅在由顶部等待提醒打开抽屉时记录触发按钮，用于关闭后归还焦点。 */
  readonly finalFocusElementRef?: RefObject<HTMLElement | null> | undefined;
  readonly children: SafeJsxChildren;
}

const MOBILE_DRAWER_TEST_ID = "mobile-drawer-content";
const MOBILE_DRAWER_TRIGGER_SELECTOR = '[data-testid="mobile-drawer-trigger"]';
/** 没有三条杠的页上，焦点还给页面底栏里亮着的那个；都不亮（出错记录页）就给「更多」。 */
const PAGE_BAR_LIT_SELECTOR = '.board-phone-bar button[aria-pressed="true"]';
const PAGE_BAR_MORE_SELECTOR = '.board-phone-bar [data-testid="more-open-button"]';
const OPEN_OVERLAY_SELECTOR = '[role="menu"], [role="dialog"], [role="alertdialog"]';

function isClosedOrHiddenOverlay(el: HTMLElement): boolean {
  return Boolean(el.hidden) || el.hasAttribute("data-closed") || el.getAttribute("aria-hidden") === "true";
}

function hasOpenOverlayOutsideDrawer(doc: Document, drawerPopup: HTMLElement | null): boolean {
  for (const el of doc.querySelectorAll<HTMLElement>(OPEN_OVERLAY_SELECTOR)) {
    const insideDrawer = drawerPopup !== null && (el === drawerPopup || drawerPopup.contains(el));
    if (!insideDrawer && !isClosedOrHiddenOverlay(el)) return true;
  }
  return false;
}

export function resolveMobileDrawerFinalFocus(
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
  preferredTarget: HTMLElement | null = null,
): HTMLElement | false {
  if (doc === undefined) return false;
  const preferred =
    preferredTarget !== null && preferredTarget.isConnected && preferredTarget.closest("[hidden]") === null
      ? preferredTarget
      : null;
  const trigger = preferred
    ?? doc.querySelector<HTMLElement>(MOBILE_DRAWER_TRIGGER_SELECTOR)
    ?? doc.querySelector<HTMLElement>(PAGE_BAR_LIT_SELECTOR)
    ?? doc.querySelector<HTMLElement>(PAGE_BAR_MORE_SELECTOR);
  if (trigger === null) return false;

  const drawerPopup = doc.querySelector<HTMLElement>(`[data-testid="${MOBILE_DRAWER_TEST_ID}"]`);
  if (hasOpenOverlayOutsideDrawer(doc, drawerPopup)) return false;

  const active = doc.activeElement;
  const focusStillUnclaimed =
    active === null ||
    active === doc.body ||
    active === doc.documentElement ||
    (drawerPopup !== null && (active === drawerPopup || drawerPopup.contains(active)));

  return focusStillUnclaimed ? trigger : false;
}

export function BoardListDrawer(props: BoardListDrawerProps): ReactElement {
  const { finalFocusElementRef } = props;
  const resolveDrawerCloseFocus = useCallback(
    (): HTMLElement | false => resolveMobileDrawerFinalFocus(undefined, finalFocusElementRef?.current ?? null),
    [finalFocusElementRef],
  );
  return (
    <ShellDrawer
      open={props.open}
      onOpenChange={props.onOpenChange}
      ariaLabel={t(props.locale, "board.mobile_drawer_dialog_aria")}
      finalFocus={resolveDrawerCloseFocus}
      testId={MOBILE_DRAWER_TEST_ID}
    >
      <SidebarHeader
        locale={props.locale}
        waitingAgentCount={props.waitingAgentCount}
        isDisconnected={props.isDisconnected}
        recentErrors={props.recentErrors}
        className="border-b border-border-subtle"
      />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-2 py-2">
        {props.children}
      </div>
      <SidebarBottomEntries
        layout="phone"
        locale={props.locale}
        activeEntry={props.activeEntry}
        onOpenConversations={props.onOpenConversations}
        onOpenOverview={props.onOpenOverview}
        onOpenIssues={props.onOpenIssues}
        onOpenCi={props.onOpenCi}
        onOpenQuota={props.onOpenQuota}
        onOpenDevices={props.onOpenDevices}
        onOpenRoles={props.onOpenRoles}
        onToggleLocale={props.onToggleLocale}
      />
    </ShellDrawer>
  );
}
