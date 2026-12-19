import { t, type Locale } from "@orca-board/i18n";
import {
  useCallback,
  useEffect,
  useRef,
  type ClipboardEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type ReactElement,
  type Ref,
  type SyntheticEvent,
} from "react";
import {
  applyStickyCtrlToText,
  encodeBeforeInputType,
  encodePastedText,
  encodeTerminalKeyDown,
  type TerminalInputModes,
} from "./terminal-key-encoding.ts";

export interface TerminalInputProxyProps {
  readonly ref?: Ref<HTMLTextAreaElement>;
  readonly locale: Locale;
  readonly disabled: boolean;
  readonly ctrlActive: boolean;
  readonly getModes?: () => TerminalInputModes;
  readonly onConsumeCtrl: () => void;
  readonly onSendInput: (data: string) => void;
}

interface ProxyActionOptions {
  readonly disabled: boolean;
  readonly ctrlActive: boolean;
  readonly getModes?: (() => TerminalInputModes) | undefined;
  readonly onConsumeCtrl: () => void;
  readonly onSendInput: (data: string) => void;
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

function readImeKeyCode(nativeEvent: KeyboardEvent["nativeEvent"]): number {
  // Safari emits a post-compositionend Enter keydown with isComposing=false and keyCode=229.
  const raw: unknown = Reflect.get(nativeEvent, "keyCode");
  return typeof raw === "number" ? raw : 0;
}

function dispatchKeyDownEvent(
  event: KeyboardEvent<HTMLTextAreaElement>,
  opts: ProxyActionOptions,
  composing: boolean,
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
  if (decision.consumedStickyCtrl) opts.onConsumeCtrl();
  opts.onSendInput(decision.data);
}

function dispatchBeforeInputEvent(
  event: SyntheticEvent<HTMLTextAreaElement>,
  opts: ProxyActionOptions,
  composing: boolean,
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
  opts.onSendInput(seq);
}

function useTerminalProxyEvents(opts: ProxyActionOptions) {
  const isComposingRef = useRef<boolean>(false);
  const justCommittedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!opts.disabled) return;
    isComposingRef.current = false;
    justCommittedRef.current = null;
  }, [opts.disabled]);

  const handleInput = (event: SyntheticEvent<HTMLTextAreaElement>): void => {
    const el = event.currentTarget;
    if (opts.disabled) { el.value = ""; return; }
    const meta = readInputEventMeta(event.nativeEvent);
    if (isComposingRef.current || meta.isComposing) return;
    const raw = el.value;
    el.value = "";
    if (raw.length === 0) return;
    if (justCommittedRef.current !== null && raw === justCommittedRef.current) {
      justCommittedRef.current = null;
      return;
    }
    const text = meta.inputType === "insertLineBreak" || meta.inputType === "insertParagraph" ? "\r" : raw;
    sendEncodedText(opts, text);
  };

  const handleCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>): void => {
    isComposingRef.current = false;
    const el = event.currentTarget;
    const committed = el.value.length > 0 ? el.value : event.data;
    el.value = "";
    if (opts.disabled || committed.length === 0) return;
    justCommittedRef.current = committed;
    queueMicrotask(() => {
      if (justCommittedRef.current === committed) justCommittedRef.current = null;
    });
    sendEncodedText(opts, committed);
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    event.preventDefault();
    event.currentTarget.value = "";
    if (opts.disabled) return;
    const text = event.clipboardData.getData("text/plain");
    if (text.length === 0) return;
    const bracketed = opts.getModes?.().bracketedPasteMode === true;
    opts.onSendInput(encodePastedText(text, bracketed));
  };

  return {
    handleKeyDown: (ev: KeyboardEvent<HTMLTextAreaElement>): void => { dispatchKeyDownEvent(ev, opts, isComposingRef.current); },
    handleBeforeInput: (ev: SyntheticEvent<HTMLTextAreaElement>): void => { dispatchBeforeInputEvent(ev, opts, isComposingRef.current); },
    handleCompositionStart: (): void => { isComposingRef.current = true; justCommittedRef.current = null; },
    handleInput,
    handleCompositionEnd,
    handlePaste,
  };
}

export function TerminalInputProxy({
  ref: externalRef,
  locale,
  disabled,
  ctrlActive,
  getModes,
  onConsumeCtrl,
  onSendInput,
}: TerminalInputProxyProps): ReactElement {
  const localRef = useRef<HTMLTextAreaElement | null>(null);
  const events = useTerminalProxyEvents({
    disabled,
    ctrlActive,
    getModes,
    onConsumeCtrl,
    onSendInput,
  });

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
      onPaste={events.handlePaste}
      className="pointer-events-none absolute top-0 left-0 h-px w-px resize-none overflow-hidden border-0 bg-transparent p-0 text-body text-transparent opacity-0 outline-none"
    />
  );
}
