import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

export interface SidebarHeaderProps {
  readonly locale: Locale;
  readonly waitingAgentCount: number;
  readonly isDisconnected?: boolean;
  readonly className?: string;
}

export function SidebarHeader(props: SidebarHeaderProps): ReactElement {
  const muted = props.isDisconnected === true;
  return (
    <div
      data-testid="sidebar-header"
      className={mergeClassNames(
        "flex shrink-0 items-center justify-between gap-2 px-3 py-2",
        props.className,
      )}
    >
      <span className="text-project leading-tight font-semibold text-text-primary">
        {t(props.locale, "board.sidebar_tab_conversations")}
      </span>
      {props.waitingAgentCount > 0 ? (
        <span
          data-testid="waiting-count"
          className={mergeClassNames(
            "inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-caption leading-tight font-medium whitespace-nowrap",
            muted
              ? "bg-bg-subtle text-text-muted"
              : "bg-status-waiting-bg text-status-waiting-fg",
          )}
        >
          <span
            aria-hidden="true"
            className={mergeClassNames(
              "size-2 shrink-0 rounded-full",
              muted ? "bg-text-muted" : "bg-status-waiting-fg",
            )}
          />
          <span>
            {t(props.locale, "board.summary_waiting", { count: props.waitingAgentCount })}
          </span>
        </span>
      ) : null}
    </div>
  );
}
