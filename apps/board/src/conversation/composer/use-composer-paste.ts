import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  classifyClipboardError,
  insertTextAtSelection,
  readClipboardForComposer,
  type ComposerClipboardResult,
  type ComposerPasteErrorKey,
} from "./composer-clipboard.ts";

export interface SelectionRange { readonly start: number; readonly end: number }

interface LatestPasteContext {
  readonly agentId: string | null;
  readonly isDisabled: boolean;
  readonly text: string;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly addFiles: (files: readonly File[]) => void;
  readonly onTextChange: (nextText: string, start: number, end: number) => void;
}

export function focusTextareaAt(textareaRef: RefObject<HTMLTextAreaElement | null>, cursor: number): void {
  const el = textareaRef.current;
  if (el === null || el.disabled) return;
  el.focus();
  const clamped = Math.min(cursor, el.value.length);
  el.setSelectionRange(clamped, clamped);
}

function applyClipboardResult(params: {
  readonly result: ComposerClipboardResult;
  readonly startAgentId: string | null;
  readonly selection: SelectionRange | null;
  readonly latestRef: RefObject<LatestPasteContext>;
  readonly lastSelectionRef: RefObject<SelectionRange | null>;
  readonly pendingCursorRef: RefObject<number | null>;
  readonly setPasteErrorState: (next: { readonly agentId: string | null; readonly key: ComposerPasteErrorKey } | null) => void;
}): void {
  const { result, startAgentId, selection, latestRef, lastSelectionRef, pendingCursorRef } = params;
  if (result.kind === "error") {
    params.setPasteErrorState({ agentId: startAgentId, key: result.key });
    return;
  }
  params.setPasteErrorState(null);
  const latest = latestRef.current;
  if (result.kind === "images") {
    latest.addFiles(result.files);
    return;
  }
  const currentText = latest.text;
  const effectiveSelection = selection ?? { start: currentText.length, end: currentText.length };
  const inserted = insertTextAtSelection(currentText, effectiveSelection.start, effectiveSelection.end, result.text);
  lastSelectionRef.current = { start: inserted.cursor, end: inserted.cursor };
  pendingCursorRef.current = inserted.cursor;
  latest.onTextChange(inserted.text, inserted.cursor, inserted.cursor);
  if (inserted.text === currentText) {
    pendingCursorRef.current = null;
    focusTextareaAt(latest.textareaRef, inserted.cursor);
  }
}

function usePasteRequestGuard(
  context: LatestPasteContext,
  lastSelectionRef: RefObject<SelectionRange | null>,
) {
  const latestRef = useRef<LatestPasteContext>(context);
  const mountedRef = useRef<boolean>(true);
  const requestSeqRef = useRef<number>(0);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestSeqRef.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    const prev = latestRef.current;
    if (prev.agentId !== context.agentId) {
      requestSeqRef.current += 1;
      lastSelectionRef.current = null;
    } else if (!prev.isDisabled && context.isDisabled) {
      requestSeqRef.current += 1;
    }
    latestRef.current = context;
  });

  return { latestRef, mountedRef, requestSeqRef };
}

export function useComposerPasteAction(params: {
  readonly agentId: string | null;
  readonly isDisabled: boolean;
  readonly text: string;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly lastSelectionRef: RefObject<SelectionRange | null>;
  readonly pendingCursorRef: RefObject<number | null>;
  readonly addFiles: (files: readonly File[]) => void;
  readonly onTextChange: (nextText: string, start: number, end: number) => void;
}): {
  readonly pasteErrorKey: ComposerPasteErrorKey | null;
  readonly clearPasteError: () => void;
  readonly handlePasteClick: () => void;
} {
  const { agentId, isDisabled, text, textareaRef, lastSelectionRef, pendingCursorRef, addFiles, onTextChange } = params;
  const [pasteErrorState, setPasteErrorState] = useState<{ readonly agentId: string | null; readonly key: ComposerPasteErrorKey } | null>(null);
  const { latestRef, mountedRef, requestSeqRef } = usePasteRequestGuard(
    { agentId, isDisabled, text, textareaRef, addFiles, onTextChange },
    lastSelectionRef,
  );

  const pasteErrorKey = pasteErrorState !== null && pasteErrorState.agentId === agentId ? pasteErrorState.key : null;
  const clearPasteError = useCallback((): void => { setPasteErrorState(null); }, []);

  const handlePasteClick = (): void => {
    if (isDisabled || latestRef.current.isDisabled) return;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const el = latestRef.current.textareaRef.current;
    const selection: SelectionRange | null = active === el && el !== null
      ? { start: el.selectionStart, end: el.selectionEnd }
      : lastSelectionRef.current;
    const startAgentId = agentId;
    requestSeqRef.current += 1;
    const requestSeq = requestSeqRef.current;

    const isStillCurrent = (): boolean =>
      mountedRef.current
      && requestSeqRef.current === requestSeq
      && latestRef.current.agentId === startAgentId
      && !latestRef.current.isDisabled;

    // Must be called synchronously inside the click handler for iOS Safari user gesture activation.
    void readClipboardForComposer().then(
      (result) => {
        if (!isStillCurrent()) return;
        applyClipboardResult({
          result, startAgentId, selection, latestRef,
          lastSelectionRef, pendingCursorRef, setPasteErrorState,
        });
      },
      (err: unknown) => {
        if (isStillCurrent()) setPasteErrorState({ agentId: startAgentId, key: classifyClipboardError(err) });
      },
    );
  };

  return { pasteErrorKey, clearPasteError, handlePasteClick };
}
