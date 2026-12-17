import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

export interface BoardEmptyStateProps {
  readonly locale: Locale;
  readonly className?: string;
}

export function BoardEmptyState(props: BoardEmptyStateProps): ReactElement {
  return (
    <section
      data-testid="board-empty"
      className={mergeClassNames(
        "mx-auto my-auto flex w-full max-w-md flex-col items-center justify-center px-6 py-8 text-center",
        props.className,
      )}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 24 24"
        fill="none"
        className="mb-3 size-8 shrink-0 text-text-muted"
      >
        <rect
          x="3"
          y="4.5"
          width="18"
          height="15"
          rx="2.5"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <path
          d="M7.5 9.5L10.5 12L7.5 14.5M12.5 14.5H16.5"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
      <h2 className="m-0 text-project leading-tight font-semibold text-text-primary">
        {t(props.locale, "board.empty_title")}
      </h2>
      <p className="m-0 mt-1.5 text-caption leading-body text-text-muted">
        {t(props.locale, "board.empty_body")}
      </p>
    </section>
  );
}
