// Adapted from shadcn-ui/ui apps/v4/registry/bases/base/ui/dialog.tsx@e6e247e (MIT, Copyright (c) 2023 shadcn); modified.

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { MAX_AGENT_NAME_LENGTH } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useRef, type KeyboardEvent, type ReactElement, type Ref } from "react";

export interface ConversationRenameDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly locale: Locale;
  readonly displayName: string;
  readonly draft: string;
  readonly saving: boolean;
  readonly finalFocus: () => HTMLElement | null;
  readonly onChangeDraft: (value: string) => void;
  readonly onSubmit: () => void;
}

function ClearInputIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="size-4 shrink-0">
      <path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function RenameInputField(props: {
  readonly ref: Ref<HTMLInputElement>;
  readonly locale: Locale;
  readonly displayName: string;
  readonly draft: string;
  readonly saving: boolean;
  readonly onChangeDraft: (value: string) => void;
  readonly onClearDraft: () => void;
  readonly onSubmit: () => void;
}): ReactElement {
  const { ref, locale, displayName, draft, saving, onChangeDraft, onClearDraft, onSubmit } = props;
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      onSubmit();
    }
  };

  return (
    <div className="flex items-center gap-1.5 rounded-lg border border-border-strong bg-bg-subtle px-3 py-2 focus-within:border-accent">
      <input
        ref={ref}
        type="text"
        data-testid="conversation-rename-input"
        maxLength={MAX_AGENT_NAME_LENGTH}
        value={draft}
        readOnly={saving}
        placeholder={t(locale, "board.rename_input_placeholder")}
        aria-label={t(locale, "board.rename_input_aria", { name: displayName })}
        onChange={(event) => { onChangeDraft(event.currentTarget.value); }}
        onKeyDown={handleKeyDown}
        className="min-w-0 flex-1 border-0 bg-transparent p-0 text-body leading-tight text-text-primary placeholder:text-text-muted focus:outline-none"
      />
      {draft.length > 0 && !saving ? (
        <button
          type="button"
          data-testid="conversation-rename-clear"
          aria-label={t(locale, "conversation.rename_clear_aria")}
          onClick={onClearDraft}
          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-text-muted hover:bg-bg-raised-hover hover:text-text-primary"
        >
          <ClearInputIcon />
        </button>
      ) : null}
    </div>
  );
}

function RenameDialogBody(props: {
  readonly inputRef: Ref<HTMLInputElement>;
  readonly locale: Locale;
  readonly displayName: string;
  readonly draft: string;
  readonly saving: boolean;
  readonly onChangeDraft: (value: string) => void;
  readonly onClearDraft: () => void;
  readonly onCancel: () => void;
  readonly onSubmit: () => void;
}): ReactElement {
  const { inputRef, locale, displayName, draft, saving, onChangeDraft, onClearDraft, onCancel, onSubmit } = props;
  return (
    <div className="flex flex-col gap-3 p-4">
      <DialogPrimitive.Title
        data-slot="dialog-title"
        className="m-0 text-project leading-tight font-semibold text-text-primary"
      >
        {t(locale, "conversation.rename_title")}
      </DialogPrimitive.Title>
      <RenameInputField
        ref={inputRef}
        locale={locale}
        displayName={displayName}
        draft={draft}
        saving={saving}
        onChangeDraft={onChangeDraft}
        onClearDraft={onClearDraft}
        onSubmit={onSubmit}
      />
      <DialogPrimitive.Description
        data-slot="dialog-description"
        className="m-0 text-caption leading-tight text-text-muted"
      >
        {t(locale, "conversation.rename_empty_hint")}
      </DialogPrimitive.Description>
      <div className="flex items-center justify-end gap-2 pt-1">
        <button
          type="button"
          data-testid="conversation-rename-cancel"
          disabled={saving}
          onClick={onCancel}
          className="inline-flex cursor-pointer items-center justify-center rounded-md border border-border-subtle bg-bg-raised px-3 py-1.5 text-agent leading-tight font-medium text-text-primary hover:border-border-strong hover:bg-bg-raised-hover disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t(locale, "conversation.rename_cancel")}
        </button>
        <button
          type="button"
          data-testid="conversation-rename-save"
          disabled={saving}
          onClick={onSubmit}
          className="inline-flex cursor-pointer items-center justify-center rounded-md border border-accent bg-accent px-3 py-1.5 text-agent leading-tight font-semibold text-text-on-accent hover:border-accent-strong hover:bg-accent-strong disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t(locale, "conversation.rename_save")}
        </button>
      </div>
    </div>
  );
}

export function ConversationRenameDialog(props: ConversationRenameDialogProps): ReactElement {
  const inputRef = useRef<HTMLInputElement | null>(null);

  return (
    <DialogPrimitive.Root
      open={props.open}
      onOpenChange={(nextOpen) => {
        if (!props.saving || nextOpen) props.onOpenChange(nextOpen);
      }}
      modal
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop data-slot="dialog-backdrop" className="fixed inset-0 z-40 bg-shadow" />
        <DialogPrimitive.Viewport
          data-slot="dialog-viewport"
          className="fixed inset-0 z-50 flex items-end justify-center lg:items-center lg:p-6"
        >
          <DialogPrimitive.Popup
            data-slot="dialog-content"
            data-testid="conversation-rename-dialog"
            initialFocus={inputRef}
            finalFocus={props.finalFocus}
            className="w-full max-w-full rounded-t-xl border-t border-border-subtle bg-bg-surface pb-(--space-safe-bottom) text-text-primary shadow-card outline-none lg:max-w-md lg:rounded-xl lg:border lg:pb-0"
          >
            <RenameDialogBody
              inputRef={inputRef}
              locale={props.locale}
              displayName={props.displayName}
              draft={props.draft}
              saving={props.saving}
              onChangeDraft={props.onChangeDraft}
              onClearDraft={() => {
                props.onChangeDraft("");
                inputRef.current?.focus();
              }}
              onCancel={() => { props.onOpenChange(false); }}
              onSubmit={props.onSubmit}
            />
          </DialogPrimitive.Popup>
        </DialogPrimitive.Viewport>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
