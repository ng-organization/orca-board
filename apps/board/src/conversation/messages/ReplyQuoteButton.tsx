import { t, type Locale } from "@orca-board/i18n";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type RefObject,
} from "react";
import type { ComposerQuote } from "../composer/composer-quote-format.ts";
import {
  attachSelectionListeners,
  computeClampedQuotePosition,
  evaluateSelectionQuote,
  extractReplyQuoteFromSelection,
  getSelectionRect,
  readViewportBounds,
  trimCodeBlankEdgeLines,
  type ActiveQuoteState,
} from "./quote-selection-dom.ts";

export { computeClampedQuotePosition, getSelectionRect, trimCodeBlankEdgeLines };

export interface ReplyQuoteButtonProps {
  readonly locale: Locale;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly onQuote: ((quote: ComposerQuote) => void) | undefined;
}

const SELECTION_DEBOUNCE_MS = 150;

function QuotePillIcon(): ReactElement {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-3.5 shrink-0 text-accent"
    >
      <path d="M3 21c3 0 7-1 7-8V5c0-1.25-.756-2.017-2-2H4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2 1 0 1 0 1 1v1c0 1-1 2-2 2s-1 .008-1 1.031V20c0 1 0 1 1 1z" />
      <path d="M15 21c3 0 7-1 7-8V5c0-1.25-.757-2.017-2-2h-4c-1.25 0-2 .75-2 1.972V11c0 1.25.75 2 2 2h.75c0 2.25.25 4-2.75 4v3c0 1 0 1 1 1z" />
    </svg>
  );
}

function isTargetInsideButton(
  target: EventTarget | null,
  button: HTMLButtonElement | null,
): boolean {
  return button !== null && target instanceof Node && button.contains(target);
}

function createSelectionHandlers(params: {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly activeRef: RefObject<boolean>;
  readonly clearTimer: () => void;
  readonly scheduleSync: (delayMs: number) => void;
  readonly onUpdate: (next: ActiveQuoteState | null) => void;
}) {
  const { scrollRef, buttonRef, activeRef, clearTimer, scheduleSync, onUpdate } =
    params;
  return {
    onSelectionChange: () => {
      const sel = document.getSelection();
      if (sel === null || sel.isCollapsed || sel.rangeCount === 0) {
        clearTimer();
        onUpdate(null);
      } else {
        scheduleSync(SELECTION_DEBOUNCE_MS);
      }
    },
    onMouseUp: (event: MouseEvent) => {
      if (!isTargetInsideButton(event.target, buttonRef.current)) scheduleSync(0);
    },
    onOutsideDown: (event: Event) => {
      if (!isTargetInsideButton(event.target, buttonRef.current)) {
        clearTimer();
        onUpdate(null);
      }
    },
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        clearTimer();
        onUpdate(null);
      }
    },
    onReposition: () => {
      if (activeRef.current) {
        onUpdate(evaluateSelectionQuote(scrollRef.current, buttonRef.current));
      }
    },
  };
}

function useSelectionListeners(params: {
  readonly enabled: boolean;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly activeRef: RefObject<boolean>;
  readonly onUpdate: (next: ActiveQuoteState | null) => void;
}): void {
  const { enabled, scrollRef, buttonRef, activeRef, onUpdate } = params;
  useEffect(() => {
    if (!enabled) return;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    let scheduledDueAt: number | null = null;
    const clearTimer = (): void => {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
      scheduledDueAt = null;
    };
    const scheduleSync = (delayMs: number): void => {
      const nextDueAt = Date.now() + delayMs;
      if (
        timerId !== null &&
        scheduledDueAt !== null &&
        scheduledDueAt <= nextDueAt
      ) {
        return;
      }
      clearTimer();
      scheduledDueAt = nextDueAt;
      timerId = setTimeout(() => {
        timerId = null;
        scheduledDueAt = null;
        onUpdate(evaluateSelectionQuote(scrollRef.current, buttonRef.current));
      }, delayMs);
    };
    const detach = attachSelectionListeners(
      scrollRef.current,
      createSelectionHandlers({
        scrollRef,
        buttonRef,
        activeRef,
        clearTimer,
        scheduleSync,
        onUpdate,
      }),
    );
    return () => {
      clearTimer();
      detach();
    };
  }, [activeRef, buttonRef, enabled, onUpdate, scrollRef]);
}

function useButtonViewportClamp(
  active: ActiveQuoteState | null,
  scrollRef: RefObject<HTMLDivElement | null>,
  buttonRef: RefObject<HTMLButtonElement | null>,
): void {
  useLayoutEffect(() => {
    const button = buttonRef.current;
    const scroller = scrollRef.current;
    if (active === null || button === null || scroller === null) return;
    const btnRect = button.getBoundingClientRect();
    if (btnRect.width <= 0 || btnRect.height <= 0) return;
    const extracted = extractReplyQuoteFromSelection(
      document.getSelection(),
      scroller,
    );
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
  }, [active, buttonRef, scrollRef]);
}

export function ReplyQuoteButton(
  props: ReplyQuoteButtonProps,
): ReactElement | null {
  const { locale, scrollRef, onQuote } = props;
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [active, setActive] = useState<ActiveQuoteState | null>(null);
  const activeRef = useRef<boolean>(false);

  const handleUpdate = useCallback((next: ActiveQuoteState | null): void => {
    activeRef.current = next !== null;
    setActive(next);
  }, []);

  useSelectionListeners({
    enabled: onQuote !== undefined,
    scrollRef,
    buttonRef,
    activeRef,
    onUpdate: handleUpdate,
  });
  useButtonViewportClamp(
    onQuote !== undefined ? active : null,
    scrollRef,
    buttonRef,
  );

  if (onQuote === undefined || active === null) return null;
  const preserveSelection = (event: {
    preventDefault: () => void;
    stopPropagation: () => void;
  }): void => {
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <button
      ref={buttonRef}
      type="button"
      data-testid="reply-quote-button"
      aria-label={t(locale, "conversation.quote_selection_aria")}
      style={{
        top: `${String(active.position.top)}px`,
        left: `${String(active.position.left)}px`,
      }}
      onPointerDown={preserveSelection}
      onMouseDown={preserveSelection}
      onClick={(event) => {
        event.stopPropagation();
        onQuote(active.quote);
        document.getSelection()?.removeAllRanges();
        handleUpdate(null);
      }}
      className="fixed z-30 inline-flex min-h-(--size-quote-btn-min) min-w-(--size-quote-btn-min) cursor-pointer touch-manipulation appearance-none items-center justify-center gap-1.5 rounded-full border border-solid border-border-strong bg-bg-raised px-3 py-1.5 font-sans text-caption leading-tight font-semibold whitespace-nowrap text-text-primary shadow-float select-none hover:border-accent-border hover:bg-bg-raised-hover hover:text-accent focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      <QuotePillIcon />
      <span>{t(locale, "conversation.quote_selection")}</span>
    </button>
  );
}
