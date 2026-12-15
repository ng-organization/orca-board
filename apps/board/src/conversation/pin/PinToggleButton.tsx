import type { TerminalId } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";

interface PinToggleButtonProps {
  readonly locale: Locale;
  readonly terminalId: TerminalId;
  readonly displayName: string;
  readonly isPinned: boolean;
  readonly focusable?: boolean;
  readonly testIdPrefix?: string;
  readonly onTogglePin: (terminalId: TerminalId, nextPinned: boolean) => void;
}

export function PinToggleButton(props: PinToggleButtonProps): ReactElement {
  const {
    locale,
    terminalId,
    displayName,
    isPinned,
    focusable = false,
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
      tabIndex={focusable ? 0 : -1}
      className={`terminal-pin-button${isPinned ? " terminal-pin-button--pinned" : ""}`}
      data-testid={`${testIdPrefix}-${terminalId}`}
      aria-label={ariaLabel}
      aria-pressed={isPinned}
      title={title}
      onClick={(event) => {
        event.stopPropagation();
        props.onTogglePin(terminalId, !isPinned);
      }}
    >
      {/* Drawn in CSS: keeps <svg> out of row prefix icon checks (#472). */}
      <span className="terminal-pin-icon" aria-hidden="true" />
    </button>
  );
}
