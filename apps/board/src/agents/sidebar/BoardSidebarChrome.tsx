import type { Locale, LocalizedText } from "@orca-board/i18n";
import type { ReactElement, RefObject } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import type { SafeJsxChildren } from "../shell/ShellDrawer.tsx";
import type { BottomNavEntry, BottomNavHandlers } from "../bottom-nav/bottom-nav-entry.ts";
import { SidebarBottomEntries } from "../shell/SidebarBottomEntries.tsx";
import { SidebarHeader, type SidebarRecentErrorsEntry } from "../shell/SidebarHeader.tsx";

export interface SidebarChromeNavHandlers extends BottomNavHandlers {
  readonly headerRecentErrors: SidebarRecentErrorsEntry | undefined;
}

export function BoardStateCard(props: {
  readonly testId: string;
  readonly title?: LocalizedText;
  readonly body: LocalizedText;
  readonly quiet?: boolean;
}): ReactElement {
  return (
    <section
      className={mergeClassNames(
        "mx-auto my-8 w-full max-w-(--size-note-max-width) px-6 py-8 text-center",
        props.quiet === true ? "rounded-none border-0 bg-transparent" : "rounded-lg border border-border-subtle bg-bg-surface",
      )}
      data-testid={props.testId}
    >
      {props.title !== undefined ? <h2 className="m-0 mb-2 text-body leading-compact font-semibold">{props.title}</h2> : null}
      <p className="m-0 text-text-secondary">{props.body}</p>
    </section>
  );
}

/** 满屏的一列。手机上底栏在 PhoneBottomBar 里，这里只在宽屏（还没拿到列表时）自带一条。 */
export function NarrowListChrome(props: {
  readonly locale: Locale;
  readonly waitingAgentCount: number;
  readonly isDisconnected: boolean;
  readonly activeBottomEntry: BottomNavEntry | null;
  readonly alertsNode?: ReactElement | null | undefined;
  readonly navHandlers: SidebarChromeNavHandlers;
  readonly onToggleLocale: () => void;
  readonly isWideViewport: boolean;
  readonly hideHeader?: boolean;
  readonly children: SafeJsxChildren;
}): ReactElement {
  const { headerRecentErrors, ...openHandlers } = props.navHandlers;
  return (
    <div className="board-narrow-home flex min-h-0 w-full min-w-0 max-w-full flex-1 flex-col justify-between gap-2">
      {props.hideHeader === true ? null : (
        <div className="flex w-full min-w-0 shrink-0 flex-col">
          <SidebarHeader
            locale={props.locale}
            waitingAgentCount={props.waitingAgentCount}
            isDisconnected={props.isDisconnected}
            recentErrors={headerRecentErrors}
          />
          {props.alertsNode ?? null}
        </div>
      )}
      <div className="board-narrow-home-body">{props.children}</div>
      {props.isWideViewport ? (
        <SidebarBottomEntries {...openHandlers} layout="desktop" locale={props.locale} activeEntry={props.activeBottomEntry} onToggleLocale={props.onToggleLocale} />
      ) : null}
    </div>
  );
}

export function DesktopSidebarChrome(props: {
  readonly locale: Locale;
  readonly waitingAgentCount: number;
  readonly isDisconnected: boolean;
  readonly activeBottomEntry: BottomNavEntry | null;
  readonly sidebarRef: RefObject<HTMLElement | null>;
  readonly navHandlers: SidebarChromeNavHandlers;
  readonly onToggleLocale: () => void;
  readonly children: SafeJsxChildren;
}): ReactElement {
  const { locale, waitingAgentCount, isDisconnected, activeBottomEntry, sidebarRef, navHandlers, onToggleLocale, children } = props;
  const { headerRecentErrors, ...openHandlers } = navHandlers;
  return (
    <aside ref={sidebarRef} className="board-sidebar">
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-y-contain scroll-pt-(--size-sidebar-sticky-top) scroll-pb-(--size-sidebar-sticky-bottom)">
        <SidebarHeader
          locale={locale}
          waitingAgentCount={waitingAgentCount}
          isDisconnected={isDisconnected}
          recentErrors={headerRecentErrors}
          className="sticky top-0 z-20 bg-bg-page"
        />
        <div className="flex-1">{children}</div>
        <SidebarBottomEntries
          {...openHandlers}
          layout="desktop"
          locale={locale}
          activeEntry={activeBottomEntry}
          onToggleLocale={onToggleLocale}
          className="sticky bottom-0 z-20 bg-bg-page"
        />
      </div>
    </aside>
  );
}
