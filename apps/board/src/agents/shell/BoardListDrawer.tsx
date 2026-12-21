import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { ShellDrawer, type SafeJsxChildren } from "./ShellDrawer.tsx";
import { SidebarBottomEntries, type BottomNavEntry } from "./SidebarBottomEntries.tsx";
import { SidebarHeader } from "./SidebarHeader.tsx";

export interface BoardListDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly locale: Locale;
  readonly waitingAgentCount: number;
  readonly isDisconnected: boolean;
  readonly activeEntry: BottomNavEntry | null;
  readonly recentErrorCount?: number;
  readonly isRecentErrorsActive?: boolean;
  readonly onOpenRecentErrors?: (() => void) | undefined;
  readonly onOpenDevices: () => void;
  readonly onOpenIssues: () => void;
  readonly onOpenCi: () => void;
  readonly onOpenQuota: () => void;
  readonly onToggleLocale: () => void;
  readonly children: SafeJsxChildren;
}

const MOBILE_DRAWER_TEST_ID = "mobile-drawer-content";
const MOBILE_DRAWER_TRIGGER_SELECTOR = '[data-testid="mobile-drawer-trigger"]';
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
): HTMLElement | false {
  if (doc === undefined) return false;
  const trigger = doc.querySelector<HTMLElement>(MOBILE_DRAWER_TRIGGER_SELECTOR);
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

function resolveDrawerCloseFocus(): HTMLElement | false {
  return resolveMobileDrawerFinalFocus();
}

export function BoardListDrawer(props: BoardListDrawerProps): ReactElement {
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
        recentErrorCount={props.recentErrorCount ?? 0}
        isRecentErrorsActive={props.isRecentErrorsActive === true}
        onOpenRecentErrors={props.onOpenRecentErrors}
        className="border-b border-border-subtle"
      />
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-2 py-2">
        {props.children}
      </div>
      <SidebarBottomEntries
        locale={props.locale}
        activeEntry={props.activeEntry}
        onOpenDevices={props.onOpenDevices}
        onOpenIssues={props.onOpenIssues}
        onOpenCi={props.onOpenCi}
        onOpenQuota={props.onOpenQuota}
        onToggleLocale={props.onToggleLocale}
      />
    </ShellDrawer>
  );
}
