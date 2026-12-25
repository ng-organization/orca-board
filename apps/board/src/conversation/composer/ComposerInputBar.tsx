import { ALLOWED_IMAGE_MIME_TYPES, isAgentMachineReachable, type AgentSummary } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import {
  useEffect, useLayoutEffect, useRef,
  type ClipboardEvent, type KeyboardEvent, type ReactElement, type RefObject,
} from "react";
import type { BoardApiClientBundle } from "../../shared/api/api-client.ts";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import type { ComposerComboboxBinding } from "../picker/composer-picker-shared.ts";
import { FileMentionPicker } from "../picker/FileMentionPicker.tsx";
import { SlashCommandPicker } from "../picker/SlashCommandPicker.tsx";
import { useComposerPickers } from "../picker/use-composer-pickers.ts";
import type { ComposerQuote } from "./composer-quote-format.ts";
import type { StopAgentController } from "./ComposerStopConfirmDialog.tsx";
import { ActionButtonGlyph, ComposerToolbar } from "./ComposerToolbar.tsx";
import { extractClipboardImageFiles } from "./image-attachments.ts";
import { useAutoGrowTextarea } from "./use-auto-grow-textarea.ts";
import { useComposerPasteAction, type SelectionRange } from "./use-composer-paste.ts";
import type { ComposerController } from "./use-composer.ts";

export interface ComposerInputBarProps {
  readonly locale: Locale;
  readonly apiBundle: BoardApiClientBundle;
  readonly agent: AgentSummary | null;
  readonly agentName: string;
  readonly projectName?: string | null | undefined;
  readonly isLocked: boolean;
  readonly isDisconnected?: boolean | undefined;
  readonly postDenyPrompt?: boolean;
  readonly quotes: readonly ComposerQuote[];
  readonly ctrl: ComposerController;
  readonly stop: StopAgentController;
  readonly onSubmitMessage: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

const TEXTAREA_BASE_CLASS =
  "w-full min-w-0 resize-none border-0 bg-transparent px-1 py-1 font-sans text-body leading-body text-text-primary outline-none";

function handleTextareaPaste(event: ClipboardEvent<HTMLTextAreaElement>, addFiles: (files: readonly File[]) => void): void {
  const pasted = extractClipboardImageFiles(event.clipboardData);
  if (pasted.length > 0) {
    event.preventDefault();
    addFiles(pasted);
  }
}

function useTextareaCursorAndComposition(params: {
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly text: string;
  readonly isDisabled: boolean;
  readonly isComposingRef: RefObject<boolean>;
  readonly pendingCursorRef: RefObject<number | null>;
  readonly lastSelectionRef: RefObject<SelectionRange | null>;
}): void {
  const { textareaRef, text, isDisabled, isComposingRef, pendingCursorRef, lastSelectionRef } = params;
  useEffect(() => {
    if (isDisabled) isComposingRef.current = false;
  }, [isDisabled, isComposingRef]);

  useLayoutEffect(() => {
    const pos = pendingCursorRef.current;
    if (pos === null) return;
    pendingCursorRef.current = null;
    const textarea = textareaRef.current;
    if (textarea === null) return;
    textarea.focus();
    textarea.setSelectionRange(pos, pos);
    lastSelectionRef.current = { start: pos, end: pos };
  }, [text, pendingCursorRef, textareaRef, lastSelectionRef]);
}

function buildComboboxAriaProps(enabled: boolean, combobox: ComposerComboboxBinding) {
  if (!enabled) return {};
  return {
    role: "combobox" as const,
    "aria-expanded": combobox.isOpen,
    "aria-haspopup": "listbox" as const,
    "aria-autocomplete": "list" as const,
    "aria-controls": combobox.isOpen ? combobox.listboxId : undefined,
    "aria-activedescendant": combobox.activeOptionId !== null ? combobox.activeOptionId : undefined,
  };
}

interface ComposerTextareaFieldProps {
  readonly locale: Locale;
  readonly agentName: string;
  readonly isLocked: boolean;
  readonly postDenyPrompt: boolean;
  readonly supportsSlash: boolean;
  readonly ctrl: ComposerController;
  readonly combobox: ComposerComboboxBinding;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly measureRef: RefObject<HTMLTextAreaElement | null>;
  readonly widthProbeRef: RefObject<HTMLDivElement | null>;
  readonly isComposingRef: RefObject<boolean>;
  readonly pendingCursorRef: RefObject<number | null>;
  readonly lastSelectionRef: RefObject<SelectionRange | null>;
  readonly onSubmitMessage: () => void;
  readonly onTextChange: (nextText: string, start: number, end: number) => void;
  readonly onSelectionChange: (start: number, end: number) => void;
}

function ComposerTextareaField(props: ComposerTextareaFieldProps): ReactElement {
  const {
    locale, agentName, isLocked, ctrl, combobox, textareaRef, measureRef, widthProbeRef,
    isComposingRef, pendingCursorRef, lastSelectionRef,
  } = props;
  const isDisabled = isLocked || ctrl.sending;
  useTextareaCursorAndComposition({ textareaRef, text: ctrl.text, isDisabled, isComposingRef, pendingCursorRef, lastSelectionRef });

  const syncSelection = (el: HTMLTextAreaElement): void => {
    lastSelectionRef.current = { start: el.selectionStart, end: el.selectionEnd };
    props.onSelectionChange(el.selectionStart, el.selectionEnd);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || isComposingRef.current || combobox.handleKeyDown(event)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      props.onSubmitMessage();
    }
  };
  const placeholderText = props.postDenyPrompt
    ? t(locale, "conversation.composer_after_deny_placeholder")
    : t(locale, props.supportsSlash ? "conversation.composer_placeholder_slash" : "conversation.composer_placeholder");

  return (
    <div className="relative flex w-full min-w-0">
      <div ref={widthProbeRef} className="pointer-events-none invisible absolute top-0 right-0 left-0 h-0" aria-hidden="true" />
      <textarea
        ref={measureRef} rows={1} readOnly tabIndex={-1} aria-hidden="true"
        className={mergeClassNames(TEXTAREA_BASE_CLASS, "composer-textarea--measure pointer-events-none invisible absolute top-0 left-0 -z-10 h-0 max-h-none min-h-0 flex-none overflow-y-hidden")}
      />
      <textarea
        ref={textareaRef} data-testid="composer-textarea" rows={1} value={ctrl.text} disabled={isDisabled}
        className={mergeClassNames(TEXTAREA_BASE_CLASS, "max-h-(--size-composer-max-height) min-h-(--size-composer-btn) flex-1 overflow-y-hidden select-text placeholder:text-text-muted disabled:cursor-not-allowed disabled:text-text-muted")}
        placeholder={placeholderText}
        aria-label={t(locale, "conversation.composer_aria", { name: agentName })}
        {...buildComboboxAriaProps(combobox.isSupported && !isLocked, combobox)}
        onCompositionStart={() => { isComposingRef.current = true; }}
        onCompositionEnd={(e) => { isComposingRef.current = false; syncSelection(e.currentTarget); }}
        onBlur={(e) => { isComposingRef.current = false; syncSelection(e.currentTarget); }}
        onChange={(e) => {
          lastSelectionRef.current = { start: e.currentTarget.selectionStart, end: e.currentTarget.selectionEnd };
          props.onTextChange(e.currentTarget.value, e.currentTarget.selectionStart, e.currentTarget.selectionEnd);
        }}
        onSelect={(e) => { syncSelection(e.currentTarget); }}
        onClick={(e) => { syncSelection(e.currentTarget); }}
        onKeyUp={(e) => { syncSelection(e.currentTarget); }}
        onKeyDown={onKeyDown}
        onPaste={(e) => { handleTextareaPaste(e, ctrl.addFiles); }}
      />
    </div>
  );
}

function shouldShowStopButton(props: ComposerInputBarProps): boolean {
  const { agent, isLocked, ctrl, quotes, stop } = props;
  if (agent === null) return false;
  const isIdleAndEmpty = ctrl.text.length === 0 && ctrl.images.length === 0 && quotes.length === 0 && !ctrl.sending;
  if (!isIdleAndEmpty) return false;
  return stop.submitting || (!isLocked && agent.status === "working" && isAgentMachineReachable(agent));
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
        className="inline-flex size-11 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-text-primary p-0 text-text-on-accent transition-colors hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50 lg:size-(--size-icon-btn)"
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
        "inline-flex size-11 shrink-0 items-center justify-center rounded-full border-0 p-0 transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent lg:size-(--size-icon-btn)",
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

function buildCapsuleClass(isLocked: boolean, isDisconnected: boolean): string {
  return mergeClassNames(
    "composer-capsule gap-1.5 rounded-composer border px-3 py-2 transition-colors select-none",
    isLocked
      ? "border-border-subtle bg-bg-subtle shadow-none"
      : "border-border-strong bg-bg-raised shadow-float focus-within:border-accent-border focus-within:ring-2 focus-within:ring-accent-ring",
    isDisconnected && "opacity-60",
  );
}

function useClearOnSendStart(sending: boolean, clear: () => void): void {
  const prevSendingRef = useRef<boolean>(sending);
  useEffect(() => {
    if (!prevSendingRef.current && sending) clear();
    prevSendingRef.current = sending;
  }, [sending, clear]);
}

export function ComposerInputBar(props: ComposerInputBarProps): ReactElement {
  const { locale, apiBundle, agent, agentName, isLocked, ctrl, stop } = props;
  const { textareaRef, measureRef, widthProbeRef } = useAutoGrowTextarea(ctrl.text);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const isComposingRef = useRef<boolean>(false);
  const pendingCursorRef = useRef<number | null>(null);
  const lastSelectionRef = useRef<SelectionRange | null>(null);
  const isDisabled = isLocked || ctrl.sending;
  const pickers = useComposerPickers({
    apiBundle, agent, isLocked, sending: ctrl.sending, text: ctrl.text, setText: ctrl.setText,
    isComposingRef, pendingCursorRef, onUnauthorized: props.onUnauthorized, onVersionMismatch: props.onVersionMismatch,
  });
  const paste = useComposerPasteAction({
    agentId: agent?.id ?? null, isDisabled, text: ctrl.text,
    textareaRef, lastSelectionRef, pendingCursorRef,
    addFiles: ctrl.addFiles, onTextChange: pickers.handleTextChange,
  });
  useClearOnSendStart(ctrl.sending, paste.clearPasteError);
  const handleTextChange = (nextText: string, start: number, end: number): void => {
    paste.clearPasteError();
    pickers.handleTextChange(nextText, start, end);
  };
  const handleSubmit = (): void => { paste.clearPasteError(); props.onSubmitMessage(); };

  return (
    <div data-testid="composer-input-bar" className="relative z-20 w-full min-w-0">
      <SlashCommandPicker locale={locale} picker={pickers.slashPicker} />
      <FileMentionPicker locale={locale} picker={pickers.filePicker} projectName={props.projectName} />
      <input
        ref={fileInputRef} type="file" tabIndex={-1} className="hidden" data-testid="composer-image-input"
        accept={ALLOWED_IMAGE_MIME_TYPES.join(",")} multiple disabled={isDisabled}
        onChange={(event) => {
          if (event.currentTarget.files !== null && event.currentTarget.files.length > 0) ctrl.addFiles(Array.from(event.currentTarget.files));
          event.currentTarget.value = "";
        }}
      />
      <div aria-disabled={isLocked ? "true" : undefined} className={buildCapsuleClass(isLocked, props.isDisconnected === true)}>
        <ComposerTextareaField
          locale={locale} agentName={agentName} isLocked={isLocked} postDenyPrompt={props.postDenyPrompt === true}
          supportsSlash={pickers.slashPicker.isSupported} ctrl={ctrl} combobox={pickers.combobox}
          textareaRef={textareaRef} measureRef={measureRef} widthProbeRef={widthProbeRef}
          isComposingRef={isComposingRef} pendingCursorRef={pendingCursorRef} lastSelectionRef={lastSelectionRef}
          onSubmitMessage={handleSubmit} onTextChange={handleTextChange} onSelectionChange={pickers.handleSelectionChange}
        />
        <ComposerToolbar
          locale={locale} disabled={isDisabled}
          onPasteClick={paste.handlePasteClick} onAttachClick={() => { fileInputRef.current?.click(); }}
          rightAction={<ComposerRightActionButton locale={locale} showStop={shouldShowStopButton(props)} isLocked={isLocked} sending={ctrl.sending} canSubmit={ctrl.canSubmit} stop={stop} />}
        />
      </div>
      {paste.pasteErrorKey !== null ? (
        <div className="px-1.5 pt-1 text-caption leading-body text-text-secondary" role="status" aria-live="polite">
          {t(locale, paste.pasteErrorKey)}
        </div>
      ) : null}
    </div>
  );
}
