import type { RefObject } from "react";
import {
  evaluateSelectionQuote,
  isReleaseOutsideButton,
  isTargetInsideQuoteControl,
  scrollSelectionIntoDockedView,
  type ActiveQuoteState,
} from "../messages/quote-selection-dom.ts";
import {
  attachSelectionListeners,
  attachTouchHoldListeners,
  type SelectionHandlers,
  type TouchHoldHandlers,
} from "./quote-selection-listeners.ts";

const SELECTION_DEBOUNCE_MS = 150;
const TOUCH_RELEASE_MOUNT_DELAY_MS = 72;
const TOUCH_SILENCE_FALLBACK_MS = 480;
const TOUCH_SILENCE_MIN_CHANGES = 2;
const CLICK_FALLBACK_RELEASE_MS = 400;

interface RangeSnapshot {
  readonly startContainer: Node;
  readonly startOffset: number;
  readonly endContainer: Node;
  readonly endOffset: number;
}

export interface QuoteSyncState {
  active: boolean;
  pressing: boolean;
  touchHeld: boolean;
  touchSelectionChanges: number;
  lastTouchRange: RangeSnapshot | null;
  readonly touchPointers: Set<number>;
  pendingScroll: boolean;
  deferredMount: boolean;
  resyncAfterRelease: boolean;
  releaseTimer: ReturnType<typeof setTimeout> | null;
  silenceTimer: ReturnType<typeof setTimeout> | null;
  collapseTimer: ReturnType<typeof setTimeout> | null;
}

export interface QuoteControlRefs {
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly buttonRef: RefObject<HTMLButtonElement | null>;
  readonly barRef: RefObject<HTMLDivElement | null>;
  readonly stateRef: RefObject<QuoteSyncState>;
}

interface SyncScheduler {
  readonly clear: () => void;
  readonly schedule: (delayMs: number) => void;
}

export function clearReleaseTimer(state: QuoteSyncState): void {
  if (state.releaseTimer !== null) clearTimeout(state.releaseTimer);
  state.releaseTimer = null;
}

function clearSilenceTimer(state: QuoteSyncState): void {
  if (state.silenceTimer !== null) clearTimeout(state.silenceTimer);
  state.silenceTimer = null;
}

function clearCollapseTimer(state: QuoteSyncState): void {
  if (state.collapseTimer !== null) clearTimeout(state.collapseTimer);
  state.collapseTimer = null;
}

export function clearTouchHoldState(state: QuoteSyncState): void {
  clearSilenceTimer(state);
  clearCollapseTimer(state);
  state.touchHeld = false;
  state.touchSelectionChanges = 0;
  state.lastTouchRange = null;
  state.touchPointers.clear();
}

export function createInitialSyncState(): QuoteSyncState {
  return {
    active: false, pressing: false, touchHeld: false, touchSelectionChanges: 0, lastTouchRange: null,
    touchPointers: new Set<number>(), pendingScroll: false, deferredMount: false,
    resyncAfterRelease: false, releaseTimer: null, silenceTimer: null, collapseTimer: null,
  };
}

function isSameRangeSnapshot(prev: RangeSnapshot | null, range: Range): boolean {
  return (
    prev !== null &&
    prev.startContainer === range.startContainer &&
    prev.startOffset === range.startOffset &&
    prev.endContainer === range.endContainer &&
    prev.endOffset === range.endOffset
  );
}

function snapshotRange(range: Range): RangeSnapshot {
  return {
    startContainer: range.startContainer,
    startOffset: range.startOffset,
    endContainer: range.endContainer,
    endOffset: range.endOffset,
  };
}

function createSyncScheduler(runSync: () => void, deferWhilePressing: () => boolean): SyncScheduler {
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let dueAt: number | null = null;
  const clear = (): void => {
    if (timerId !== null) clearTimeout(timerId);
    timerId = null;
    dueAt = null;
  };
  const schedule = (delayMs: number): void => {
    const nextDue = Date.now() + delayMs;
    if (timerId !== null && dueAt !== null && dueAt <= nextDue) return;
    clear();
    dueAt = nextDue;
    timerId = setTimeout(() => {
      timerId = null;
      dueAt = null;
      if (!deferWhilePressing()) runSync();
    }, delayMs);
  };
  return { clear, schedule };
}

function shouldKeepOnOutsideDown(target: EventTarget | null, refs: QuoteControlRefs, docked: boolean): boolean {
  if (isTargetInsideQuoteControl(target, refs.buttonRef.current, refs.barRef.current)) return true;
  return docked && evaluateSelectionQuote(refs.scrollRef.current, refs.buttonRef.current, true) !== null;
}

function flushPendingDockedScroll(refs: QuoteControlRefs): void {
  const state = refs.stateRef.current;
  if (!state.pendingScroll) return;
  state.pendingScroll = false;
  if (state.active && refs.scrollRef.current !== null) scrollSelectionIntoDockedView(refs.scrollRef.current);
}

function flushTouchHoldRelease(refs: QuoteControlRefs, scheduler: SyncScheduler): void {
  const state = refs.stateRef.current;
  clearTouchHoldState(state);
  if (state.deferredMount && !state.pressing) {
    state.deferredMount = false;
    scheduler.clear();
    scheduler.schedule(TOUCH_RELEASE_MOUNT_DELAY_MS);
    return;
  }
  flushPendingDockedScroll(refs);
}

function resetTransientSyncState(state: QuoteSyncState): void {
  clearReleaseTimer(state);
  clearTouchHoldState(state);
  state.pendingScroll = false;
  state.deferredMount = false;
  state.resyncAfterRelease = false;
}

function handleQuoteRelease(event: Event, refs: QuoteControlRefs, releaseAndSync: () => void): void {
  if (isReleaseOutsideButton(event, refs.buttonRef.current, refs.barRef.current)) { releaseAndSync(); return; }
  const state = refs.stateRef.current;
  if (!state.pressing) return;
  clearReleaseTimer(state);
  state.releaseTimer = setTimeout(() => { state.releaseTimer = null; releaseAndSync(); }, CLICK_FALLBACK_RELEASE_MS);
}

function scheduleCollapsedHoldReset(state: QuoteSyncState): void {
  clearCollapseTimer(state);
  state.collapseTimer = setTimeout(() => {
    state.collapseTimer = null;
    const sel = document.getSelection();
    if (sel === null || sel.isCollapsed || sel.rangeCount === 0) clearTouchHoldState(state);
  }, 0);
}

function createTouchHoldHandlers(
  refs: QuoteControlRefs,
  scheduler: SyncScheduler,
  refreshSilence: () => void,
): TouchHoldHandlers {
  const state = refs.stateRef.current;
  const beginHold = (target: EventTarget | null, resetCycle: boolean): boolean => {
    if (isTargetInsideQuoteControl(target, refs.buttonRef.current, refs.barRef.current)) return false;
    clearCollapseTimer(state);
    if (!state.touchHeld || resetCycle) {
      clearSilenceTimer(state);
      state.touchSelectionChanges = 0;
      state.lastTouchRange = null;
      state.touchHeld = true;
    }
    return true;
  };
  return {
    onTouchStart: (target, isFirstTouch) => { beginHold(target, isFirstTouch); },
    onTouchPointerDown: (target, pointerId, isPrimary) => {
      if (!beginHold(target, isPrimary)) return;
      if (isPrimary) state.touchPointers.clear();
      state.touchPointers.add(pointerId);
    },
    onTouchMove: refreshSilence,
    onTouchPointerEnd: (pointerId) => {
      state.touchPointers.delete(pointerId);
      if (state.touchPointers.size === 0 && state.touchHeld) flushTouchHoldRelease(refs, scheduler);
    },
    onTouchAllReleased: () => { flushTouchHoldRelease(refs, scheduler); },
  };
}

function recordTouchHoldSelection(
  state: QuoteSyncState,
  range: Range,
  scheduler: SyncScheduler,
  refreshSilence: () => void,
): void {
  clearCollapseTimer(state);
  if (!isSameRangeSnapshot(state.lastTouchRange, range)) {
    state.lastTouchRange = snapshotRange(range);
    state.touchSelectionChanges += 1;
  }
  if (!state.active) {
    state.deferredMount = true;
    scheduler.clear();
  } else {
    scheduler.schedule(SELECTION_DEBOUNCE_MS);
  }
  refreshSilence();
}

function scheduleSilenceTimer(refs: QuoteControlRefs, scheduler: SyncScheduler, syncNow: () => void): void {
  const state = refs.stateRef.current;
  if (!state.touchHeld || state.touchSelectionChanges < TOUCH_SILENCE_MIN_CHANGES) return;
  clearSilenceTimer(state);
  state.silenceTimer = setTimeout(() => {
    const shouldSync = state.deferredMount || !state.active;
    clearTouchHoldState(state);
    if (state.pressing) { state.resyncAfterRelease = true; return; }
    if (shouldSync) { state.deferredMount = false; scheduler.clear(); syncNow(); return; }
    flushPendingDockedScroll(refs);
  }, TOUCH_SILENCE_FALLBACK_MS);
}

/** Delays docked bar mount until touches end or selection settles on coarse pointers (Decisions #97, #111, #1174). */
export function mountQuoteSelectionSync(
  refs: QuoteControlRefs,
  docked: boolean,
  onUpdate: (next: ActiveQuoteState | null) => void,
): () => void {
  const state = refs.stateRef.current;
  const shouldDeferMount = (): boolean => docked && !state.active && state.touchHeld;
  const syncNow = (): void => { onUpdate(evaluateSelectionQuote(refs.scrollRef.current, refs.buttonRef.current, docked)); };
  const scheduler = createSyncScheduler(syncNow, () => {
    if (state.pressing) { state.resyncAfterRelease = true; return true; }
    if (shouldDeferMount()) { state.deferredMount = true; return true; }
    return false;
  });
  const refreshSilence = (): void => { scheduleSilenceTimer(refs, scheduler, syncNow); };
  const resetAndHide = (clearHoldNow: boolean): void => {
    const hadHoldSelection = state.touchSelectionChanges > 0 || state.deferredMount;
    state.pressing = false;
    state.resyncAfterRelease = false;
    state.deferredMount = false;
    clearReleaseTimer(state);
    clearSilenceTimer(state);
    scheduler.clear();
    if (clearHoldNow) clearTouchHoldState(state);
    else if (state.touchHeld && hadHoldSelection) scheduleCollapsedHoldReset(state);
    onUpdate(null);
  };
  const releaseAndSync = (): void => {
    clearReleaseTimer(state);
    const shouldSync = state.pressing || state.resyncAfterRelease;
    state.pressing = false;
    state.resyncAfterRelease = false;
    if (shouldSync) { scheduler.clear(); syncNow(); }
  };
  const handlers: SelectionHandlers = {
    onSelectionChange: () => {
      const sel = document.getSelection();
      if (sel === null || sel.isCollapsed || sel.rangeCount === 0) {
        if (state.pressing) state.resyncAfterRelease = true;
        else resetAndHide(false);
      } else if (docked && state.touchHeld) recordTouchHoldSelection(state, sel.getRangeAt(0), scheduler, refreshSilence);
      else scheduler.schedule(SELECTION_DEBOUNCE_MS);
    },
    onMouseUp: (event) => { if (!isTargetInsideQuoteControl(event.target, refs.buttonRef.current, refs.barRef.current)) scheduler.schedule(0); },
    onOutsideDown: (event) => { if (!shouldKeepOnOutsideDown(event.target, refs, docked)) resetAndHide(true); },
    onRelease: (event) => { handleQuoteRelease(event, refs, releaseAndSync); },
    onKeyDown: (event) => { if (event.key === "Escape") resetAndHide(true); },
    onReposition: () => { if (!docked && state.active) onUpdate(evaluateSelectionQuote(refs.scrollRef.current, refs.buttonRef.current, false)); },
  };
  const detachSelection = attachSelectionListeners(refs.scrollRef.current, handlers);
  const detachTouch = docked ? attachTouchHoldListeners(createTouchHoldHandlers(refs, scheduler, refreshSilence)) : undefined;
  return () => { scheduler.clear(); resetTransientSyncState(state); detachTouch?.(); detachSelection(); };
}
