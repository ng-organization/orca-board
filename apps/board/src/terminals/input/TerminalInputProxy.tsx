import { t, type Locale } from "@orca-board/i18n";
import {
  useCallback,
  useEffect,
  useRef,
  type ClipboardEvent,
  type CompositionEvent,
  type FocusEvent,
  type KeyboardEvent,
  type ReactElement,
  type Ref,
  type RefObject,
  type SyntheticEvent,
} from "react";
import {
  applyStickyCtrlToText,
  encodeBeforeInputType,
  encodePastedText,
  encodeTerminalKeyDown,
  type TerminalInputModes,
} from "./terminal-key-encoding.ts";

// Delay long enough for a tap/click that blurred the textarea to switch away and unmount it.
const HELD_COMMIT_DELAY_MS = 350;

export interface TerminalInputProxyProps {
  readonly ref?: Ref<HTMLTextAreaElement>;
  readonly flushHeldRef?: RefObject<(() => void) | null>;
  readonly locale: Locale;
  readonly disabled: boolean;
  readonly ctrlActive: boolean;
  readonly pauseCommitFlush?: boolean;
  readonly getModes?: () => TerminalInputModes;
  readonly onConsumeCtrl: () => void;
  readonly onSendInput: (data: string) => void;
}

interface ProxyActionOptions {
  readonly disabled: boolean;
  readonly ctrlActive: boolean;
  readonly pauseCommitFlush?: boolean | undefined;
  readonly getModes?: (() => TerminalInputModes) | undefined;
  readonly onConsumeCtrl: () => void;
  readonly onSendInput: (data: string) => void;
}

interface CompositionState {
  isComposing: boolean;
  blurredWhileComposing: boolean;
  discardingComposition: boolean;
  justCommitted: string | null;
  // Already encoded with sticky Ctrl state at compositionend time; only sent verbatim or discarded.
  queuedEncoded: string | null;
  queuedDelayMs: number;
  queuedTimer: ReturnType<typeof setTimeout> | null;
  pointerDown: boolean;
  unmounted: boolean;
}

function createInitialCompositionState(): CompositionState {
  return {
    isComposing: false,
    blurredWhileComposing: false,
    discardingComposition: false,
    justCommitted: null,
    queuedEncoded: null,
    queuedDelayMs: 0,
    queuedTimer: null,
    pointerDown: false,
    unmounted: false,
  };
}

function assignTextareaRef(
  externalRef: Ref<HTMLTextAreaElement> | undefined,
  node: HTMLTextAreaElement | null,
): void {
  if (typeof externalRef === "function") {
    externalRef(node);
  } else if (externalRef !== undefined && externalRef !== null) {
    externalRef.current = node;
  }
}

function readInputEventMeta(nativeEvent: Event): {
  readonly isComposing: boolean;
  readonly inputType: string | undefined;
} {
  if (typeof InputEvent !== "undefined" && nativeEvent instanceof InputEvent) {
    return { isComposing: nativeEvent.isComposing, inputType: nativeEvent.inputType };
  }
  return { isComposing: false, inputType: undefined };
}

function sendEncodedText(opts: ProxyActionOptions, raw: string): void {
  if (opts.disabled || raw.length === 0) return;
  const { encoded, consumedStickyCtrl } = applyStickyCtrlToText(raw, opts.ctrlActive);
  if (consumedStickyCtrl) opts.onConsumeCtrl();
  opts.onSendInput(encoded);
}

function clearQueuedTimer(state: CompositionState): void {
  if (state.queuedTimer === null) return;
  clearTimeout(state.queuedTimer);
  state.queuedTimer = null;
}

function clearElementValue(el: HTMLTextAreaElement | null): void {
  if (el !== null) el.value = "";
}

function discardCompositionState(state: CompositionState, node: HTMLTextAreaElement | null): void {
  clearQueuedTimer(state);
  state.isComposing = false;
  state.blurredWhileComposing = false;
  state.discardingComposition = false;
  state.queuedEncoded = null;
  state.queuedDelayMs = 0;
  state.justCommitted = null;
  clearElementValue(node);
}

const discardListeners = new Set<() => void>();

/** Drop any held IME composition in mounted terminal input proxies before leaving the screen. */
export function discardHeldTerminalComposition(): void {
  for (const listener of discardListeners) listener();
}

function canSendToElement(
  state: CompositionState,
  opts: ProxyActionOptions,
  el: HTMLTextAreaElement | null,
): boolean {
  return !state.unmounted && !opts.disabled && el !== null && !el.disabled && el.isConnected;
}

function flushQueued(
  state: CompositionState,
  opts: ProxyActionOptions,
  el: HTMLTextAreaElement | null,
): void {
  clearQueuedTimer(state);
  const queued = state.queuedEncoded;
  if (queued === null) return;
  state.queuedEncoded = null;
  state.queuedDelayMs = 0;
  if (!canSendToElement(state, opts, el)) {
    clearElementValue(el);
    return;
  }
  opts.onSendInput(queued);
}

function armQueuedTimer(
  state: CompositionState,
  optsRef: RefObject<ProxyActionOptions>,
  localElRef: RefObject<HTMLTextAreaElement | null>,
): void {
  clearQueuedTimer(state);
  if (
    state.pointerDown ||
    optsRef.current.pauseCommitFlush === true ||
    state.queuedEncoded === null ||
    !canSendToElement(state, optsRef.current, localElRef.current)
  ) {
    return;
  }
  state.queuedTimer = setTimeout(() => {
    state.queuedTimer = null;
    if (optsRef.current.pauseCommitFlush === true) return;
    flushQueued(state, optsRef.current, localElRef.current);
  }, state.queuedDelayMs);
}

function readImeKeyCode(nativeEvent: KeyboardEvent["nativeEvent"]): number {
  // Safari emits a post-compositionend Enter keydown with isComposing=false and keyCode=229.
  const raw: unknown = Reflect.get(nativeEvent, "keyCode");
  return typeof raw === "number" ? raw : 0;
}

function dispatchKeyDownEvent(
  event: KeyboardEvent<HTMLTextAreaElement>,
  opts: ProxyActionOptions,
  composing: boolean,
  flushBeforeSend: () => void,
): void {
  if (opts.disabled) {
    event.preventDefault();
    return;
  }
  const modes = opts.getModes?.();
  const decision = encodeTerminalKeyDown({
    key: event.key,
    keyCode: readImeKeyCode(event.nativeEvent),
    shiftKey: event.shiftKey,
    ctrlKey: event.ctrlKey,
    altKey: event.altKey,
    metaKey: event.metaKey,
    isComposing: composing || event.nativeEvent.isComposing,
    stickyCtrl: opts.ctrlActive,
    applicationCursorKeysMode: modes?.applicationCursorKeysMode === true,
  });
  if (decision.kind !== "send") return;
  event.preventDefault();
  if (event.key === "Escape") event.stopPropagation();
  event.currentTarget.value = "";
  flushBeforeSend();
  if (decision.consumedStickyCtrl) opts.onConsumeCtrl();
  opts.onSendInput(decision.data);
}

function dispatchBeforeInputEvent(
  event: SyntheticEvent<HTMLTextAreaElement>,
  opts: ProxyActionOptions,
  composing: boolean,
  flushBeforeSend: () => void,
): void {
  if (opts.disabled) {
    event.preventDefault();
    return;
  }
  const meta = readInputEventMeta(event.nativeEvent);
  const seq = encodeBeforeInputType(meta.inputType, composing || meta.isComposing);
  if (seq === null) return;
  event.preventDefault();
  event.currentTarget.value = "";
  flushBeforeSend();
  opts.onSendInput(seq);
}

function useTerminalProxyEvents(
  opts: ProxyActionOptions,
  localElRef: RefObject<HTMLTextAreaElement | null>,
  flushHeldRef: RefObject<(() => void) | null> | undefined,
) {
  const optsRef = useRef<ProxyActionOptions>(opts);
  const stateRef = useRef<CompositionState>(createInitialCompositionState());

  useEffect(() => {
    optsRef.current = opts;
  });

  useEffect(() => {
    if (flushHeldRef === undefined) return undefined;
    flushHeldRef.current = (): void => {
      flushQueued(stateRef.current, optsRef.current, localElRef.current);
    };
    return () => {
      flushHeldRef.current = null;
    };
  }, [flushHeldRef, localElRef]);

  useEffect(() => {
    const state = stateRef.current;
    state.unmounted = false;
    const node = localElRef.current;
    const doc = node?.ownerDocument ?? document;
    const win = doc.defaultView;
    const onPointerDown = (): void => {
      state.pointerDown = true;
      clearQueuedTimer(state);
    };
    const onPointerUp = (): void => {
      if (!state.pointerDown) return;
      state.pointerDown = false;
      armQueuedTimer(state, optsRef, localElRef);
    };
    const onDiscard = (): void => {
      const dropPendingEnd = state.isComposing || state.discardingComposition;
      discardCompositionState(state, localElRef.current);
      // Set after clearing el.value: WebKit can fire an empty compositionend synchronously on clear.
      state.discardingComposition = dropPendingEnd;
    };
    discardListeners.add(onDiscard);
    doc.addEventListener("pointerdown", onPointerDown, true);
    doc.addEventListener("pointerup", onPointerUp, true);
    doc.addEventListener("pointercancel", onPointerUp, true);
    win?.addEventListener("blur", onPointerUp);
    return () => {
      state.unmounted = true;
      state.pointerDown = false;
      discardListeners.delete(onDiscard);
      doc.removeEventListener("pointerdown", onPointerDown, true);
      doc.removeEventListener("pointerup", onPointerUp, true);
      doc.removeEventListener("pointercancel", onPointerUp, true);
      win?.removeEventListener("blur", onPointerUp);
      discardCompositionState(state, node);
    };
  }, [localElRef]);

  useEffect(() => {
    const state = stateRef.current;
    if (opts.pauseCommitFlush === true) {
      clearQueuedTimer(state);
      return;
    }
    armQueuedTimer(state, optsRef, localElRef);
  }, [opts.pauseCommitFlush, localElRef]);

  useEffect(() => {
    if (!opts.disabled) return;
    discardCompositionState(stateRef.current, localElRef.current);
  }, [opts.disabled, localElRef]);

  const flushBeforeSend = (): void => {
    flushQueued(stateRef.current, optsRef.current, localElRef.current);
  };

  const handleInput = (event: SyntheticEvent<HTMLTextAreaElement>): void => {
    const el = event.currentTarget;
    if (opts.disabled) { el.value = ""; return; }
    const state = stateRef.current;
    if (state.discardingComposition) { el.value = ""; return; }
    const meta = readInputEventMeta(event.nativeEvent);
    if (state.isComposing || meta.isComposing) return;
    const raw = el.value;
    el.value = "";
    if (raw.length === 0) return;
    if (state.justCommitted !== null && raw === state.justCommitted) {
      state.justCommitted = null;
      return;
    }
    flushBeforeSend();
    const text = meta.inputType === "insertLineBreak" || meta.inputType === "insertParagraph" ? "\r" : raw;
    sendEncodedText(opts, text);
  };

  const handleCompositionStart = (): void => {
    flushBeforeSend();
    const state = stateRef.current;
    state.isComposing = true;
    state.blurredWhileComposing = false;
    state.discardingComposition = false;
    state.justCommitted = null;
  };

  const handleCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>): void => {
    const state = stateRef.current;
    const el = event.currentTarget;
    const rawData: unknown = event.data;
    const committed = el.value.length > 0 ? el.value : typeof rawData === "string" ? rawData : "";
    el.value = "";
    const blurredBeforeEnd = state.blurredWhileComposing || el.ownerDocument.activeElement !== el;
    const wasDiscarded = state.discardingComposition;
    state.isComposing = false;
    state.blurredWhileComposing = false;
    state.discardingComposition = false;
    if (opts.disabled || committed.length === 0) return;

    // Duplicate input events only fire in the same turn; clear justCommitted on a microtask.
    state.justCommitted = committed;
    queueMicrotask(() => {
      if (state.justCommitted === committed) state.justCommitted = null;
    });
    if (wasDiscarded) return;

    if (!canSendToElement(state, optsRef.current, localElRef.current)) {
      clearElementValue(localElRef.current);
      return;
    }

    // Encode and consume sticky Ctrl right at commit time so delayed sending never sees later state.
    const { encoded, consumedStickyCtrl } = applyStickyCtrlToText(committed, optsRef.current.ctrlActive);
    if (consumedStickyCtrl) optsRef.current.onConsumeCtrl();

    state.queuedEncoded = state.queuedEncoded === null ? encoded : `${state.queuedEncoded}${encoded}`;
    if (blurredBeforeEnd) state.queuedDelayMs = HELD_COMMIT_DELAY_MS;
    armQueuedTimer(state, optsRef, localElRef);
  };

  const handleBlur = (event: FocusEvent<HTMLTextAreaElement>): void => {
    const state = stateRef.current;
    if (opts.disabled) {
      discardCompositionState(state, event.currentTarget);
      return;
    }
    if (state.queuedEncoded !== null) {
      event.currentTarget.value = "";
      state.queuedDelayMs = HELD_COMMIT_DELAY_MS;
      armQueuedTimer(state, optsRef, localElRef);
      return;
    }
    if (state.isComposing) {
      state.blurredWhileComposing = true;
      return;
    }
    event.currentTarget.value = "";
  };

  const handleFocus = (): void => {
    stateRef.current.blurredWhileComposing = false;
    if (opts.disabled) return;
    flushBeforeSend();
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    event.preventDefault();
    event.currentTarget.value = "";
    if (opts.disabled) return;
    const text = event.clipboardData.getData("text/plain");
    if (text.length === 0) return;
    flushBeforeSend();
    const bracketed = opts.getModes?.().bracketedPasteMode === true;
    opts.onSendInput(encodePastedText(text, bracketed));
  };

  return {
    handleKeyDown: (ev: KeyboardEvent<HTMLTextAreaElement>): void => {
      const composing = stateRef.current.isComposing || stateRef.current.discardingComposition;
      dispatchKeyDownEvent(ev, opts, composing, flushBeforeSend);
    },
    handleBeforeInput: (ev: SyntheticEvent<HTMLTextAreaElement>): void => {
      const composing = stateRef.current.isComposing || stateRef.current.discardingComposition;
      dispatchBeforeInputEvent(ev, opts, composing, flushBeforeSend);
    },
    handleCompositionStart,
    handleInput,
    handleCompositionEnd,
    handleBlur,
    handleFocus,
    handlePaste,
  };
}

export function TerminalInputProxy({
  ref: externalRef,
  flushHeldRef,
  locale,
  disabled,
  ctrlActive,
  pauseCommitFlush,
  getModes,
  onConsumeCtrl,
  onSendInput,
}: TerminalInputProxyProps): ReactElement {
  const localRef = useRef<HTMLTextAreaElement | null>(null);
  const events = useTerminalProxyEvents(
    { disabled, ctrlActive, pauseCommitFlush, getModes, onConsumeCtrl, onSendInput },
    localRef,
    flushHeldRef,
  );

  useEffect(() => {
    if (!disabled) return;
    const el = localRef.current;
    if (el !== null) {
      el.value = "";
      if (el.ownerDocument.activeElement === el) el.blur();
    }
  }, [disabled]);

  const setTextareaRef = useCallback(
    (node: HTMLTextAreaElement | null): void => {
      localRef.current = node;
      assignTextareaRef(externalRef, node);
    },
    [externalRef],
  );

  return (
    <textarea
      ref={setTextareaRef}
      data-testid="terminal-input-proxy"
      aria-label={t(locale, "conversation.terminal_input_aria")}
      rows={1}
      disabled={disabled}
      autoCapitalize="off"
      autoCorrect="off"
      autoComplete="off"
      spellCheck={false}
      onKeyDown={events.handleKeyDown}
      onBeforeInput={events.handleBeforeInput}
      onInput={events.handleInput}
      onCompositionStart={events.handleCompositionStart}
      onCompositionEnd={events.handleCompositionEnd}
      onBlur={events.handleBlur}
      onFocus={events.handleFocus}
      onPaste={events.handlePaste}
      className="pointer-events-none absolute top-0 left-0 h-px w-px resize-none overflow-hidden border-0 bg-transparent p-0 text-body text-transparent opacity-0 outline-none"
    />
  );
}
