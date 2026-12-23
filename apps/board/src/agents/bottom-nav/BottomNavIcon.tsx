import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import type { BottomNavEntry } from "./bottom-nav-entry.ts";

export type BottomNavIconName = BottomNavEntry | "more" | "language";

const ICON_SHAPES: Readonly<Record<BottomNavIconName, ReactElement>> = {
  conversations: <path d="M4 5h16v11.5H10L5.5 20v-3.5H4z" />,
  overview: (
    <>
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.5" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.5" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="1.5" />
    </>
  ),
  issues: (
    <>
      <rect x="5" y="3" width="14" height="18" rx="2" />
      <path d="M9 8h6M9 12h6M9 16h3" />
    </>
  ),
  ci: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 12.5 11 15l4.5-5.5" />
    </>
  ),
  quota: (
    <>
      <path d="M5 17a8 8 0 1 1 14 0" />
      <path d="M12 13l4-4" />
    </>
  ),
  devices: (
    <>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M2 20h20" />
    </>
  ),
  roles: (
    <>
      <circle cx="12" cy="5" r="2.5" />
      <circle cx="5" cy="19" r="2.5" />
      <circle cx="19" cy="19" r="2.5" />
      <path d="M12 7.5V12M5 16.5V12h14v4.5" />
    </>
  ),
  more: <path d="M5 12h.01M12 12h.01M19 12h.01" strokeWidth="3" />,
  language: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c5 5.5 5 12.5 0 18M12 3c-5 5.5-5 12.5 0 18" />
    </>
  ),
};

export function BottomNavIcon(props: { readonly name: BottomNavIconName; readonly className?: string }): ReactElement {
  return (
    <svg
      aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"
      className={mergeClassNames("shrink-0", props.className)}
    >
      {ICON_SHAPES[props.name]}
    </svg>
  );
}
