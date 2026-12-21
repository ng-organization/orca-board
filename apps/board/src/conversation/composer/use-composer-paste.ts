import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  classifyClipboardError,
  insertTextAtSelection,
  readClipboardForComposer,
  type ComposerClipboardResult,
  type ComposerPasteErrorKey,
} from "./composer-clipboard.ts";

export interface SelectionRange { readonly start: number; readonly end: number }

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
  readonly selection: SelectionRange;
  readonly latestTextRef: RefObject<string>;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly lastSelectionRef: RefObject<SelectionRange>;
  readonly pendingCursorRef: RefObject<number | null>;
  readonly addFiles: (files: readonly File[]) => void;
  readonly onTextChange: (nextText: string, start: number, end: number) => void;
  readonly setPasteErrorState: (next: { readonly agentId: string | null; readonly key: ComposerPasteErrorKey } | null) => void;
}): void {
  const { result, startAgentId, selection, latestTextRef, textareaRef, lastSelectionRef, pendingCursorRef } = params;
  if (result.kind === "error") {
    params.setPasteErrorState({ agentId: startAgentId, key: result.key });
    return;
  }
  params.setPasteErrorState(null);
  if (result.kind === "images") {
    params.addFiles(result.files);
    return;
  }
  const currentText = latestTextRef.current;
  const inserted = insertTextAtSelection(currentText, selection.start, selection.end, result.text);
  lastSelectionRef.current = { start: inserted.cursor, end: inserted.cursor };
  pendingCursorRef.current = inserted.cursor;
  params.onTextChange(inserted.text, inserted.cursor, inserted.cursor);
  if (inserted.text === currentText) {
    pendingCursorRef.current = null;
    focusTextareaAt(textareaRef, inserted.cursor);
  }
}

export function useComposerPasteAction(params: {
  readonly agentId: string | null;
  readonly isDisabled: boolean;
  readonly text: string;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly lastSelectionRef: RefObject<SelectionRange>;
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
  const latestTextRef = useRef<string>(text);
  const latestDisabledRef = useRef<boolean>(isDisabled);
  const latestAgentIdRef = useRef<string | null>(agentId);

  useLayoutEffect(() => {
    latestTextRef.current = text;
    latestDisabledRef.current = isDisabled;
    latestAgentIdRef.current = agentId;
  });

  const pasteErrorKey = pasteErrorState !== null && pasteErrorState.agentId === agentId ? pasteErrorState.key : null;
  const clearPasteError = (): void => { setPasteErrorState(null); };

  const handlePasteClick = (): void => {
    if (isDisabled) return;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const el = textareaRef.current;
    const selection: SelectionRange = active === el && el !== null
      ? { start: el.selectionStart, end: el.selectionEnd }
      : lastSelectionRef.current;
    const startAgentId = agentId;

    // Must be called synchronously inside the click handler for iOS Safari user gesture activation.
    void readClipboardForComposer().then(
      (result) => {
        if (latestAgentIdRef.current !== startAgentId || latestDisabledRef.current) return;
        applyClipboardResult({
          result, startAgentId, selection, latestTextRef, textareaRef,
          lastSelectionRef, pendingCursorRef, addFiles, onTextChange, setPasteErrorState,
        });
      },
      (err: unknown) => {
        if (latestAgentIdRef.current === startAgentId && !latestDisabledRef.current) {
          setPasteErrorState({ agentId: startAgentId, key: classifyClipboardError(err) });
        }
      },
    );
  };

  return { pasteErrorKey, clearPasteError, handlePasteClick };
}
