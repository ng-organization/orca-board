import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import { useMobileDrawerController, useOverviewWaitingCount } from "./MobileDrawerContext.tsx";

export interface MobileDrawerTriggerProps {
  readonly locale: Locale;
  readonly className?: string;
}

export function MobileDrawerTrigger(props: MobileDrawerTriggerProps): ReactElement | null {
  const drawer = useMobileDrawerController();
  const overviewWaitingCount = useOverviewWaitingCount();
  if (drawer === null) return null;

  const hasWaitingCount = overviewWaitingCount !== null;

  return (
    <button
      type="button"
      data-testid="mobile-drawer-trigger"
      aria-label={t(props.locale, "board.mobile_drawer_open_aria")}
      onClick={drawer.onOpenDrawer}
      className={mergeClassNames(
        "relative inline-flex h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent bg-transparent text-text-secondary hover:border-border-strong hover:bg-bg-raised-hover hover:text-text-primary lg:h-(--size-icon-btn) lg:min-w-(--size-icon-btn)",
        hasWaitingCount ? "flex-col gap-0.5 px-0.5" : undefined,
        props.className,
      )}
    >
      <span
        className={mergeClassNames(
          "relative inline-flex size-4 shrink-0 items-center justify-center",
          hasWaitingCount ? "ml-1.5 self-start" : undefined,
        )}
      >
        <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="size-4 shrink-0">
          <path
            d="M3 5h14M3 10h14M3 15h14"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
        </svg>
        {!hasWaitingCount && drawer.hasOtherWaitingAgent ? (
          <span
            data-testid="mobile-drawer-waiting-dot"
            aria-hidden="true"
            className={mergeClassNames(
              "absolute -top-1 -right-1 size-2 rounded-full",
              drawer.isDisconnected ? "bg-text-muted" : "bg-status-waiting-fg",
            )}
          />
        ) : null}
      </span>
      {overviewWaitingCount !== null ? (
        <span
          data-testid="mobile-drawer-waiting-count"
          className={mergeClassNames(
            "order-first inline-flex items-center self-end rounded-full px-1 py-px text-micro leading-none font-medium whitespace-nowrap tabular-nums",
            !drawer.isDisconnected && overviewWaitingCount.isLit
              ? "bg-status-waiting-bg text-status-waiting-fg"
              : "bg-bg-subtle text-text-muted",
          )}
        >
          {overviewWaitingCount.text}
        </span>
      ) : null}
    </button>
  );
}
