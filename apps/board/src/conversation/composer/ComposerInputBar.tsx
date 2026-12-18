import { isAgentMachineReachable, type AgentSummary } from "@orca-board/contract";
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
import { extractSlashQuery } from "../picker/slash-command-match.ts";
import { useComposerPickers } from "../picker/use-composer-pickers.ts";
import type { ComposerQuote } from "./composer-quote-format.ts";
import { ComposerPlusMenu } from "./ComposerPlusMenu.tsx";
import type { StopAgentController } from "./ComposerStopConfirmDialog.tsx";
import { extractClipboardImageFiles } from "./image-attachments.ts";
import { useAutoGrowTextarea } from "./use-auto-grow-textarea.ts";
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
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 12.5V3.5M4 7.25L8 3.25L12 7.25" />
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
        className="inline-flex size-(--size-composer-btn) shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-text-primary p-0 text-text-on-accent transition-colors hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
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
        "inline-flex size-(--size-composer-btn) shrink-0 items-center justify-center rounded-full border-0 p-0 transition-colors",
        sending
          ? "cursor-progress bg-accent-bg text-accent"
          : canSubmit
            ? "cursor-pointer bg-text-primary text-text-on-accent hover:opacity-90"
            : "cursor-not-allowed bg-bg-subtle text-text-muted",
      )}
      disabled={!canSubmit}
    >
      <ActionButtonGlyph kind={sending ? "sending" : "send"} />
    </button>
  );
}

function handleTextareaPaste(
  event: ClipboardEvent<HTMLTextAreaElement>,
  addFiles: (files: readonly File[]) => void,
): void {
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
}): void {
  const { textareaRef, text, isDisabled, isComposingRef, pendingCursorRef } = params;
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
  }, [text, pendingCursorRef, textareaRef]);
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
  readonly ctrl: ComposerController;
  readonly combobox: ComposerComboboxBinding;
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly measureRef: RefObject<HTMLTextAreaElement | null>;
  readonly widthProbeRef: RefObject<HTMLDivElement | null>;
  readonly isComposingRef: RefObject<boolean>;
  readonly pendingCursorRef: RefObject<number | null>;
  readonly onSubmitMessage: () => void;
  readonly onTextChange: (nextText: string, start: number, end: number) => void;
  readonly onSelectionChange: (start: number, end: number) => void;
}

function ComposerTextareaField(props: ComposerTextareaFieldProps): ReactElement {
  const { locale, agentName, isLocked, ctrl, combobox, textareaRef, measureRef, widthProbeRef, isComposingRef, pendingCursorRef } = props;
  const isDisabled = isLocked || ctrl.sending;
  useTextareaCursorAndComposition({ textareaRef, text: ctrl.text, isDisabled, isComposingRef, pendingCursorRef });

  const syncSelection = (el: HTMLTextAreaElement): void => { props.onSelectionChange(el.selectionStart, el.selectionEnd); };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || isComposingRef.current || combobox.handleKeyDown(event)) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      props.onSubmitMessage();
    }
  };
  const placeholderText = props.postDenyPrompt
    ? t(locale, "conversation.composer_after_deny_placeholder")
    : t(locale, "conversation.composer_placeholder", { name: agentName });

  return (
    <div className="relative flex min-w-0 flex-1">
      <div ref={widthProbeRef} className="pointer-events-none invisible absolute top-0 right-0 left-0 h-0" aria-hidden="true" />
      <textarea
        ref={measureRef} rows={1} readOnly tabIndex={-1} aria-hidden="true"
        className={mergeClassNames(TEXTAREA_BASE_CLASS, "composer-textarea--measure pointer-events-none invisible absolute top-0 left-0 -z-10 h-0 max-h-none min-h-0 flex-none overflow-y-hidden")}
      />
      <textarea
        ref={textareaRef} data-testid="composer-textarea" rows={1} value={ctrl.text} disabled={isDisabled}
        className={mergeClassNames(TEXTAREA_BASE_CLASS, "max-h-(--size-composer-max-height) min-h-(--size-composer-btn) flex-1 overflow-y-hidden placeholder:text-text-muted disabled:cursor-not-allowed disabled:text-text-muted")}
        placeholder={placeholderText}
        aria-label={t(locale, "conversation.composer_aria", { name: agentName })}
        {...buildComboboxAriaProps(combobox.isSupported && !isLocked, combobox)}
        onCompositionStart={() => { isComposingRef.current = true; }}
        onCompositionEnd={(e) => { isComposingRef.current = false; syncSelection(e.currentTarget); }}
        onBlur={() => { isComposingRef.current = false; }}
        onChange={(e) => { props.onTextChange(e.currentTarget.value, e.currentTarget.selectionStart, e.currentTarget.selectionEnd); }}
        onSelect={(e) => { syncSelection(e.currentTarget); }}
        onClick={(e) => { syncSelection(e.currentTarget); }}
        onKeyUp={(e) => { syncSelection(e.currentTarget); }}
        onKeyDown={onKeyDown}
        onPaste={(e) => { handleTextareaPaste(e, ctrl.addFiles); }}
      />
    </div>
  );
}

function focusTextareaAt(textareaRef: RefObject<HTMLTextAreaElement | null>, cursor: number): void {
  const applyFocus = (): void => {
    const el = textareaRef.current;
    if (el === null || el.disabled) return;
    el.focus();
    const clamped = Math.min(cursor, el.value.length);
    el.setSelectionRange(clamped, clamped);
  };
  applyFocus();
  if (typeof requestAnimationFrame !== "undefined") requestAnimationFrame(applyFocus);
}

function shouldShowStopButton(props: ComposerInputBarProps): boolean {
  const { agent, isLocked, ctrl, quotes, stop } = props;
  if (agent === null) return false;
  const isIdleAndEmpty =
    ctrl.text.length === 0 && ctrl.images.length === 0 && quotes.length === 0 && !ctrl.sending;
  if (!isIdleAndEmpty) return false;
  return stop.submitting || (!isLocked && agent.status === "working" && isAgentMachineReachable(agent));
}

export function ComposerInputBar(props: ComposerInputBarProps): ReactElement {
  const { locale, apiBundle, agent, agentName, isLocked, ctrl, stop } = props;
  const { textareaRef, measureRef, widthProbeRef } = useAutoGrowTextarea(ctrl.text);
  const isComposingRef = useRef<boolean>(false);
  const pendingCursorRef = useRef<number | null>(null);
  const pickers = useComposerPickers({
    apiBundle, agent, isLocked, sending: ctrl.sending, text: ctrl.text, setText: ctrl.setText,
    isComposingRef, pendingCursorRef, onUnauthorized: props.onUnauthorized, onVersionMismatch: props.onVersionMismatch,
  });

  const handleChooseSkill = (): void => {
    if (!pickers.slashPicker.isSupported) return;
    if (extractSlashQuery(ctrl.text) !== null) {
      pickers.slashPicker.reopen();
      focusTextareaAt(textareaRef, ctrl.text.length);
      return;
    }
    const trimmed = ctrl.text.trim();
    if (trimmed.length > 0 && /\s/u.test(trimmed)) {
      focusTextareaAt(textareaRef, 0);
      return;
    }
    pickers.slashPicker.reopen();
    const nextText = trimmed.length === 0 ? "/" : trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
    pendingCursorRef.current = nextText.length;
    pickers.handleTextChange(nextText, nextText.length, nextText.length);
    focusTextareaAt(textareaRef, nextText.length);
  };

  return (
    <div className="relative z-20 w-full min-w-0">
      <SlashCommandPicker locale={locale} picker={pickers.slashPicker} />
      <FileMentionPicker locale={locale} picker={pickers.filePicker} projectName={props.projectName} />
      <div
        aria-disabled={isLocked ? "true" : undefined}
        className={mergeClassNames(
          "composer-capsule gap-1 rounded-composer border p-1 transition-colors",
          isLocked
            ? "border-border-subtle bg-bg-subtle shadow-none"
            : "border-border-strong bg-bg-raised shadow-float focus-within:border-accent-border focus-within:ring-2 focus-within:ring-accent-ring",
          props.isDisconnected === true && "opacity-60",
        )}
      >
        <ComposerPlusMenu
          locale={locale} disabled={isLocked || ctrl.sending} canChooseSkill={pickers.slashPicker.isSupported}
          onAddFiles={ctrl.addFiles} onChooseSkill={handleChooseSkill}
        />
        <ComposerTextareaField
          locale={locale} agentName={agentName} isLocked={isLocked} postDenyPrompt={props.postDenyPrompt === true}
          ctrl={ctrl} combobox={pickers.combobox}
          textareaRef={textareaRef} measureRef={measureRef} widthProbeRef={widthProbeRef}
          isComposingRef={isComposingRef} pendingCursorRef={pendingCursorRef}
          onSubmitMessage={props.onSubmitMessage} onTextChange={pickers.handleTextChange} onSelectionChange={pickers.handleSelectionChange}
        />
        <ComposerRightActionButton
          locale={locale} showStop={shouldShowStopButton(props)} isLocked={isLocked}
          sending={ctrl.sending} canSubmit={ctrl.canSubmit} stop={stop}
        />
      </div>
    </div>
  );
}
