import type { TerminalId } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

interface PinToggleButtonProps {
  readonly locale: Locale;
  readonly terminalId: TerminalId;
  readonly displayName: string;
  readonly isPinned: boolean;
  readonly testIdPrefix?: string;
  readonly onTogglePin: (terminalId: TerminalId, nextPinned: boolean) => void;
}

export function PinToggleButton(props: PinToggleButtonProps): ReactElement {
  const {
    locale,
    terminalId,
    displayName,
    isPinned,
    testIdPrefix = "terminal-pin",
  } = props;
  const ariaLabel = isPinned
    ? t(locale, "board.unpin_item_aria", { name: displayName })
    : t(locale, "board.pin_item_aria", { name: displayName });
  const title = isPinned
    ? t(locale, "board.unpin_item_title")
    : t(locale, "board.pin_item_title");

  return (
    <button
      type="button"
      tabIndex={-1}
      className={mergeClassNames(
        "terminal-pin-button inline-flex size-6 shrink-0 cursor-pointer appearance-none items-center justify-center rounded-sm border-0 p-0 focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-accent",
        isPinned
          ? "terminal-pin-button--pinned bg-accent-bg text-accent hover:bg-accent-bg-hover"
          : "bg-bg-raised text-text-secondary hover:bg-bg-raised-hover hover:text-text-primary",
      )}
      data-testid={`${testIdPrefix}-${terminalId}`}
      aria-label={ariaLabel}
      aria-pressed={isPinned}
      title={title}
      onClick={(event) => {
        event.stopPropagation();
        props.onTogglePin(terminalId, !isPinned);
      }}
    >
      <span className="terminal-pin-icon" aria-hidden="true" />
    </button>
  );
}
