import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { ShellDrawer, type SafeJsxChildren } from "./ShellDrawer.tsx";
import { SidebarBottomEntries } from "./SidebarBottomEntries.tsx";
import { SidebarHeader } from "./SidebarHeader.tsx";

export interface BoardListDrawerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly locale: Locale;
  readonly waitingAgentCount: number;
  readonly isDisconnected: boolean;
  readonly isDevicesOpen: boolean;
  readonly onOpenDevices: () => void;
  readonly onToggleLocale: () => void;
  readonly children: SafeJsxChildren;
}

function findMobileDrawerTrigger(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLElement>('[data-testid="mobile-drawer-trigger"]');
}

export function BoardListDrawer(props: BoardListDrawerProps): ReactElement {
  return (
    <ShellDrawer
      open={props.open}
      onOpenChange={props.onOpenChange}
      ariaLabel={t(props.locale, "board.mobile_drawer_dialog_aria")}
      finalFocus={findMobileDrawerTrigger}
      testId="mobile-drawer-content"
    >
      <SidebarHeader
        locale={props.locale}
        waitingAgentCount={props.waitingAgentCount}
        isDisconnected={props.isDisconnected}
        className="border-b border-border-subtle"
      />
      <div
        data-base-ui-swipe-ignore=""
        className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-2 py-2"
      >
        {props.children}
      </div>
      <SidebarBottomEntries
        locale={props.locale}
        isDevicesOpen={props.isDevicesOpen}
        onOpenDevices={props.onOpenDevices}
        onToggleLocale={props.onToggleLocale}
      />
    </ShellDrawer>
  );
}
