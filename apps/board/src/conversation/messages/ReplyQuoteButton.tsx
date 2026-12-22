import { t, type Locale } from "@orca-board/i18n";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
} from "react";
import { extractQuotePreviewLine, type ComposerQuote } from "../composer/composer-quote-format.ts";
import {
  clearReleaseTimer,
  clearTouchHoldState,
  createInitialSyncState,
  mountQuoteSelectionSync,
  type QuoteControlRefs,
  type QuoteSyncState,
} from "../quote/quote-selection-sync.ts";
import {
  computeClampedQuotePosition,
  extractReplyQuoteFromSelection,
  getSelectionRect,
  readIsCoarsePointer,
  readViewportBounds,
  scrollSelectionIntoDockedView,
  subscribeCoarsePointer,
  trimCodeBlankEdgeLines,
  type ActiveQuoteState,
} from "./quote-selection-dom.ts";

export { computeClampedQuotePosition, getSelectionRect, trimCodeBlankEdgeLines };

export interface ReplyQuoteButtonProps {
  readonly locale: Locale;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly onQuote: ((quote: ComposerQuote) => void) | undefined;
}

const QUOTE_BUTTON_BASE_CLASS =
  "cursor-pointer touch-manipulation appearance-none items-center rounded-full border border-solid border-border-strong bg-bg-raised font-sans text-caption leading-tight font-semibold text-text-primary select-none hover:border-accent-border hover:bg-bg-raised-hover hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";

function QuotePillIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" className="size-3.5 shrink-0 text-accent">
      <path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z" />
      <path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z" />
    </svg>
  );
}

function useSelectionListeners(
  enabled: boolean,
  docked: boolean,
  refs: QuoteControlRefs,
  onUpdate: (next: ActiveQuoteState | null) => void,
): void {
  const { scrollRef, buttonRef, barRef, stateRef } = refs;
  useEffect(() => {
    if (!enabled) return;
    return mountQuoteSelectionSync({ scrollRef, buttonRef, barRef, stateRef }, docked, onUpdate);
  }, [barRef, buttonRef, docked, enabled, onUpdate, scrollRef, stateRef]);
}

function useButtonViewportClamp(
  enabled: boolean,
  active: ActiveQuoteState | null,
  scrollRef: RefObject<HTMLDivElement | null>,
  buttonRef: RefObject<HTMLButtonElement | null>,
): void {
  useLayoutEffect(() => {
    if (!enabled || active === null) return;
    const button = buttonRef.current;
    const scroller = scrollRef.current;
    if (button === null || scroller === null) return;
    const btnRect = button.getBoundingClientRect();
    if (btnRect.width <= 0 || btnRect.height <= 0) return;
    const extracted = extractReplyQuoteFromSelection(document.getSelection(), scroller);
    if (extracted === null) return;
    const clamped = computeClampedQuotePosition({
      selectionRect: getSelectionRect(extracted.range),
      scrollerRect: scroller.getBoundingClientRect(),
      viewport: readViewportBounds(),
      buttonSize: { width: btnRect.width, height: btnRect.height },
    });
    if (clamped === null) return;
    button.style.top = `${String(clamped.top)}px`;
    button.style.left = `${String(clamped.left)}px`;
  }, [active, buttonRef, enabled, scrollRef]);
}

interface QuoteButtonViewProps {
  readonly locale: Locale;
  readonly active: ActiveQuoteState;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly barRef: RefObject<HTMLDivElement | null>;
  readonly onTouchStart: () => void;
  readonly onPreserveSelection: (event: { preventDefault: () => void; stopPropagation: () => void }) => void;
  readonly onClick: (event: ReactMouseEvent<HTMLButtonElement>) => void;
}

function DockedQuoteBar(props: QuoteButtonViewProps): ReactElement {
  const { locale, active, buttonRef, barRef, onTouchStart, onPreserveSelection, onClick } = props;
  const previewLine = extractQuotePreviewLine(active.quote.text);
  return (
    <div
      ref={barRef}
      data-testid="reply-quote-bar"
      onTouchStart={onTouchStart}
      onPointerDown={onPreserveSelection}
      onMouseDown={onPreserveSelection}
      className="flex w-full shrink-0 items-center border-t border-solid border-border-subtle bg-bg-surface px-3 py-1.5 select-none"
    >
      <button
        ref={buttonRef}
        type="button"
        data-testid="reply-quote-button"
        onTouchStart={onTouchStart}
        onPointerDown={onPreserveSelection}
        onMouseDown={onPreserveSelection}
        onClick={onClick}
        className={`inline-flex min-h-(--size-quote-btn-min) w-full min-w-0 gap-2 px-3 py-2 ${QUOTE_BUTTON_BASE_CLASS}`}
      >
        <QuotePillIcon />
        <span className="shrink-0 whitespace-nowrap">{t(locale, "conversation.quote_selected_text")}</span>
        {previewLine.length > 0 ? (
          <span className={`min-w-0 flex-1 truncate text-left font-normal text-text-muted ${active.quote.fromCode ? "font-mono" : "font-sans"}`}>
            {t(locale, "conversation.raw_text", { text: previewLine })}
          </span>
        ) : null}
      </button>
    </div>
  );
}

function FloatingQuotePill(props: QuoteButtonViewProps): ReactElement {
  const { locale, active, buttonRef, onTouchStart, onPreserveSelection, onClick } = props;
  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid="reply-quote-button"
      aria-label={t(locale, "conversation.quote_selection_aria")}
      style={{ top: `${String(active.position.top)}px`, left: `${String(active.position.left)}px` }}
      onTouchStart={onTouchStart}
      onPointerDown={onPreserveSelection}
      onMouseDown={onPreserveSelection}
      onClick={onClick}
      className={`fixed z-30 inline-flex min-h-(--size-quote-btn-min) min-w-(--size-quote-btn-min) justify-center gap-1.5 px-3 py-1.5 whitespace-nowrap shadow-float ${QUOTE_BUTTON_BASE_CLASS}`}
    >
      <QuotePillIcon />
      <span>{t(locale, "conversation.quote_selection")}</span>
    </button>
  );
}

function useDockedScroll(
  enabled: boolean,
  active: ActiveQuoteState | null,
  scrollRef: RefObject<HTMLDivElement | null>,
  stateRef: RefObject<QuoteSyncState>,
): void {
  useLayoutEffect(() => {
    const state = stateRef.current;
    if (!enabled || active === null || scrollRef.current === null) { state.pendingScroll = false; return; }
    if (state.touchHeld) { state.pendingScroll = true; return; }
    state.pendingScroll = false;
    scrollSelectionIntoDockedView(scrollRef.current);
  }, [active, enabled, scrollRef, stateRef]);
}

export function ReplyQuoteButton(props: ReplyQuoteButtonProps): ReactElement | null {
  const { locale, scrollRef, onQuote } = props;
  const isCoarsePointer = useSyncExternalStore(subscribeCoarsePointer, readIsCoarsePointer, () => false);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);
  const stateRef = useRef<QuoteSyncState>(createInitialSyncState());
  const [active, setActive] = useState<ActiveQuoteState | null>(null);

  const handleUpdate = useCallback((next: ActiveQuoteState | null): void => {
    const state = stateRef.current;
    state.active = next !== null;
    if (next === null) { state.pressing = false; clearReleaseTimer(state); }
    setActive(next);
  }, []);

  useSelectionListeners(onQuote !== undefined, isCoarsePointer, { scrollRef, buttonRef, barRef, stateRef }, handleUpdate);
  useDockedScroll(onQuote !== undefined && isCoarsePointer, active, scrollRef, stateRef);
  useButtonViewportClamp(onQuote !== undefined && !isCoarsePointer, active, scrollRef, buttonRef);

  if (onQuote === undefined || active === null) return null;
  const viewProps: QuoteButtonViewProps = {
    locale, active, buttonRef, barRef,
    onTouchStart: () => { stateRef.current.pressing = true; },
    onPreserveSelection: (event) => {
      stateRef.current.pressing = true;
      event.preventDefault();
      event.stopPropagation();
    },
    onClick: (event) => {
      event.stopPropagation();
      stateRef.current.pressing = false;
      clearReleaseTimer(stateRef.current);
      clearTouchHoldState(stateRef.current);
      onQuote(active.quote);
      document.getSelection()?.removeAllRanges();
      handleUpdate(null);
    },
  };
  return isCoarsePointer ? <DockedQuoteBar {...viewProps} /> : <FloatingQuotePill {...viewProps} />;
}
