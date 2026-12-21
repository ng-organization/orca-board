import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import type { StopAgentController } from "./ComposerStopConfirmDialog.tsx";

const TOOL_ICON_BUTTON_CLASS =
  "inline-flex size-(--size-icon-btn) shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 text-text-secondary transition-colors hover:bg-bg-raised-hover hover:text-text-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-45";

function PasteClipboardGlyph(): ReactElement {
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7.5 4.25V3.5a1.5 1.5 0 0 1 1.5-1.5h2a1.5 1.5 0 0 1 1.5 1.5v.75" />
      <path d="M7.5 4.25H6.25A1.75 1.75 0 0 0 4.5 6v8.25A1.75 1.75 0 0 0 6.25 16H7.5" />
      <path d="M12.5 4.25h1.25A1.75 1.75 0 0 1 15.5 6v2" />
      <rect x="8.5" y="7.5" width="7" height="10" rx="1.5" />
      <path d="M10.75 11h2.5M10.75 13.75h2.5" />
    </svg>
  );
}

function PaperclipGlyph(): ReactElement {
  return (
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={1.65} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M14.2 9.4l-5.3 5.3a3.25 3.25 0 0 1-4.6-4.6l5.9-5.9a2.1 2.1 0 0 1 2.97 2.97L7.3 13.05a1 1 0 0 1-1.42-1.42l4.9-4.9" />
    </svg>
  );
}

function ActionButtonGlyph(props: { readonly kind: "stop" | "sending" | "send" }): ReactElement {
  if (props.kind === "stop") {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <rect x="3" y="3" width="10" height="10" rx="2" />
      </svg>
    );
  }
  if (props.kind === "sending") {
    return (
      <svg className="animate-spin motion-reduce:animate-none" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.85} strokeLinecap="round" aria-hidden="true">
        <path d="M8 2.5A5.5 5.5 0 1 1 2.5 8" />
      </svg>
    );
  }
  return (
    <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M13.5 4.5v3.25a2.5 2.5 0 0 1-2.5 2.5H4.5" />
      <path d="M7.75 7L4.25 10.25 7.75 13.5" />
    </svg>
  );
}

function ComposerRightActionButton(props: {
  readonly locale: Locale;
  readonly showStop: boolean;
  readonly isLocked: boolean;
  readonly sending: boolean;
  readonly canSubmit: boolean;
  readonly stop: StopAgentController;
}): ReactElement {
  const { locale, showStop, isLocked, sending, canSubmit, stop } = props;
  if (showStop) {
    const stopLabel = stop.submitting ? t(locale, "conversation.stop_stopping") : t(locale, "conversation.stop_button");
    return (
      <button
        type="button" data-testid="stop-agent-button" aria-label={stopLabel} title={stopLabel}
        disabled={stop.submitting || isLocked} onClick={stop.openConfirm}
        className="inline-flex size-(--size-icon-btn) shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-text-primary p-0 text-text-on-accent transition-colors hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50"
      >
        <span className="sr-only">{stopLabel}</span>
        <ActionButtonGlyph kind="stop" />
      </button>
    );
  }

  const sendLabel = sending ? t(locale, "conversation.composer_sending") : t(locale, "conversation.composer_send");
  return (
    <button
      type="submit" data-testid="composer-send-button" aria-label={sendLabel} title={sendLabel}
      className={mergeClassNames(
        "inline-flex size-(--size-icon-btn) shrink-0 items-center justify-center rounded-full border-0 p-0 transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent",
        sending
          ? "cursor-progress bg-accent-bg text-accent"
          : canSubmit
            ? "cursor-pointer bg-accent text-text-on-accent hover:bg-accent-strong"
            : "cursor-not-allowed bg-bg-subtle text-text-muted",
      )}
      disabled={!canSubmit}
    >
      <ActionButtonGlyph kind={sending ? "sending" : "send"} />
    </button>
  );
}

export interface ComposerToolbarProps {
  readonly locale: Locale;
  readonly disabled: boolean;
  readonly showStop: boolean;
  readonly isLocked: boolean;
  readonly sending: boolean;
  readonly canSubmit: boolean;
  readonly stop: StopAgentController;
  readonly onPasteClick: () => void;
  readonly onAttachClick: () => void;
}

/**
 * Bottom action row inside the composer card: paste and attach on the left;
 * right container reserves flex space for a future voice button without rendering any empty slot.
 */
export function ComposerToolbar(props: ComposerToolbarProps): ReactElement {
  const { locale, disabled } = props;
  const pasteLabel = t(locale, "conversation.composer_paste_aria");
  const attachLabel = t(locale, "conversation.composer_attach_aria");
  return (
    <div className="flex items-center justify-between gap-2">
      <div className="flex items-center gap-1">
        <button
          type="button" disabled={disabled} aria-label={pasteLabel} title={pasteLabel}
          className={TOOL_ICON_BUTTON_CLASS} onClick={props.onPasteClick}
        >
          <PasteClipboardGlyph />
        </button>
        <button
          type="button" disabled={disabled} aria-label={attachLabel} title={attachLabel}
          className={TOOL_ICON_BUTTON_CLASS} onClick={props.onAttachClick}
        >
          <PaperclipGlyph />
        </button>
      </div>
      <div className="flex items-center gap-1.5">
        <ComposerRightActionButton
          locale={locale} showStop={props.showStop} isLocked={props.isLocked}
          sending={props.sending} canSubmit={props.canSubmit} stop={props.stop}
        />
      </div>
    </div>
  );
}
