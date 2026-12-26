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

  // 有件数时点不再单独亮；件数查不到时看不出有没有人在等，点照旧，挪到右下角给件数让位。
  const showsDot = drawer.hasOtherWaitingAgent && (overviewWaitingCount === null || overviewWaitingCount.isUnknown);

  return (
    <button
      type="button"
      data-testid="mobile-drawer-trigger"
      aria-label={t(props.locale, "board.mobile_drawer_open_aria")}
      onClick={drawer.onOpenDrawer}
      className={mergeClassNames(
        "relative inline-flex h-11 min-w-11 shrink-0 cursor-pointer rounded-md border border-transparent bg-transparent text-text-secondary hover:border-border-strong hover:bg-bg-raised-hover hover:text-text-primary lg:h-(--size-icon-btn) lg:min-w-(--size-icon-btn)",
        props.className,
      )}
    >
      {/* 三条杠钉在按钮左边的固定格里，有没有件数都不动。 */}
      <span className="absolute inset-y-0 left-0 flex w-11 items-center justify-center lg:w-(--size-icon-btn)">
        <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="size-4 shrink-0">
          <path
            d="M3 5h14M3 10h14M3 15h14"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
          />
        </svg>
        {showsDot ? (
          <span
            data-testid="mobile-drawer-waiting-dot"
            aria-hidden="true"
            className={mergeClassNames(
              "absolute right-1.5 size-2 rounded-full",
              overviewWaitingCount === null ? "top-1.5" : "bottom-1.5",
              drawer.isDisconnected ? "bg-text-muted" : "bg-status-waiting-fg",
            )}
          />
        ) : null}
      </span>
      {overviewWaitingCount !== null ? (
        <>
          {/* 短件数从图标中线起、压在右上角；长一点的往左让；再长按钮才向右变宽。 */}
          <span aria-hidden="true" className="max-w-5.5 flex-1" />
          <span
            data-testid="mobile-drawer-waiting-count"
            className={mergeClassNames(
              "relative inline-flex shrink-0 items-center self-start rounded-full px-1 py-px text-micro leading-none font-medium whitespace-nowrap tabular-nums",
              !drawer.isDisconnected && overviewWaitingCount.isLit
                ? "bg-status-waiting-bg text-status-waiting-fg"
                : "bg-bg-subtle text-text-muted",
            )}
          >
            {overviewWaitingCount.text}
          </span>
        </>
      ) : null}
    </button>
  );
}
