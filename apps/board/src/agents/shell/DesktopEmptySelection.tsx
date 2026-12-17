import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

export interface DesktopEmptySelectionProps {
  readonly locale: Locale;
  readonly className?: string;
}

export function DesktopEmptySelection(props: DesktopEmptySelectionProps): ReactElement {
  return (
    <section
      data-testid="desktop-empty-selection"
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
        <path
          d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v6a2.5 2.5 0 0 1-2.5 2.5H11l-4 3.5V15H7.5A2.5 2.5 0 0 1 5 12.5v-6Z"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      </svg>
      <h2 className="m-0 text-project leading-tight font-semibold text-text-primary">
        {t(props.locale, "board.desktop_empty_selection_title")}
      </h2>
      <p className="m-0 mt-1.5 text-caption leading-body text-text-muted">
        {t(props.locale, "board.desktop_empty_selection_body")}
      </p>
    </section>
  );
}
