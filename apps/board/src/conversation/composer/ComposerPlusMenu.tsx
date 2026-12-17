// Adapted from shadcn-ui/ui apps/v4/registry/bases/base/ui/dropdown-menu.tsx@e6e247e (MIT, Copyright (c) 2023 shadcn); modified.

import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import { ALLOWED_IMAGE_MIME_TYPES } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { useRef, useState, type ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";

interface ComposerPlusMenuProps {
  readonly locale: Locale;
  readonly disabled: boolean;
  readonly canChooseSkill: boolean;
  readonly onAddFiles: (files: readonly File[]) => void;
  readonly onChooseSkill: () => void;
}

const PLUS_ITEM_CLASS =
  "flex w-full cursor-pointer items-center justify-between gap-3 rounded-md px-3 py-2 text-agent leading-tight text-text-primary outline-none select-none hover:bg-bg-hover focus:bg-bg-hover data-disabled:cursor-not-allowed data-disabled:opacity-50";

function PlusTriggerIcon(props: { readonly open: boolean }): ReactElement {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      className={mergeClassNames("size-4 shrink-0 transition-transform", props.open && "rotate-45")}
    >
      <path d="M8 3.5V12.5M3.5 8H12.5" />
    </svg>
  );
}

function ImageMenuIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 18 18" fill="none" className="size-4 shrink-0 text-text-secondary">
      <rect x="2.25" y="3" width="13.5" height="12" rx="2.25" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="6.4" cy="7.1" r="1.15" stroke="currentColor" strokeWidth="1.3" />
      <path d="M15.75 11.4L12.3 7.95L5.25 15" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function SkillMenuIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 18 18" fill="none" className="size-4 shrink-0 text-text-secondary">
      <path
        d="M9 2.4L10.45 6.3L14.35 7.75L10.45 9.2L9 13.1L7.55 9.2L3.65 7.75L7.55 6.3L9 2.4Z"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ComposerPlusMenuPortal(props: {
  readonly locale: Locale;
  readonly canChooseSkill: boolean;
  readonly onPickImage: () => void;
  readonly onPickSkill: () => void;
  readonly resolveFinalFocus: () => boolean;
}): ReactElement {
  const { locale, canChooseSkill, onPickImage, onPickSkill, resolveFinalFocus } = props;
  return (
    <MenuPrimitive.Portal>
      <MenuPrimitive.Positioner
        data-slot="dropdown-menu-positioner"
        side="top"
        align="start"
        sideOffset={8}
        className="z-50 outline-none"
      >
        <MenuPrimitive.Popup
          data-slot="dropdown-menu-content"
          data-testid="composer-plus-menu"
          finalFocus={resolveFinalFocus}
          className="max-h-80 min-w-48 overflow-y-auto overscroll-contain rounded-lg border border-border-subtle bg-bg-surface p-1 text-text-primary shadow-card outline-none"
        >
          <MenuPrimitive.Item
            data-slot="dropdown-menu-item"
            data-testid="composer-plus-add-image"
            onClick={onPickImage}
            className={PLUS_ITEM_CLASS}
          >
            <span className="inline-flex min-w-0 items-center gap-2">
              <ImageMenuIcon />
              <span>{t(locale, "conversation.composer_add_image")}</span>
            </span>
          </MenuPrimitive.Item>
          <MenuPrimitive.Item
            data-slot="dropdown-menu-item"
            data-testid="composer-plus-choose-skill"
            disabled={!canChooseSkill}
            onClick={onPickSkill}
            className={PLUS_ITEM_CLASS}
          >
            <span className="inline-flex min-w-0 items-center gap-2">
              <SkillMenuIcon />
              <span>{t(locale, "conversation.composer_choose_skill")}</span>
            </span>
            <kbd className="rounded-sm bg-bg-subtle px-1.5 py-0.5 font-mono text-caption leading-tight text-text-muted">
              {t(locale, "conversation.composer_slash_hint")}
            </kbd>
          </MenuPrimitive.Item>
        </MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </MenuPrimitive.Portal>
  );
}

export function ComposerPlusMenu(props: ComposerPlusMenuProps): ReactElement {
  const { locale, disabled, canChooseSkill, onAddFiles, onChooseSkill } = props;
  const [open, setOpen] = useState<boolean>(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const skipReturnFocusRef = useRef<boolean>(false);
  const isOpen = open && !disabled;
  const plusAria = t(locale, "conversation.composer_plus_aria");
  if (disabled && open) setOpen(false);

  return (
    <>
      <input
        ref={fileInputRef} type="file" className="sr-only" data-testid="composer-image-input"
        accept={ALLOWED_IMAGE_MIME_TYPES.join(",")} multiple disabled={disabled}
        onChange={(event) => {
          if (event.currentTarget.files !== null && event.currentTarget.files.length > 0) onAddFiles(Array.from(event.currentTarget.files));
          event.currentTarget.value = "";
        }}
      />
      <MenuPrimitive.Root open={isOpen} onOpenChange={setOpen}>
        <MenuPrimitive.Trigger
          data-slot="dropdown-menu-trigger" data-testid="composer-plus-button" disabled={disabled} aria-label={plusAria} title={plusAria}
          className={mergeClassNames(
            "inline-flex size-(--size-composer-btn) shrink-0 cursor-pointer items-center justify-center rounded-full border-0 p-0 transition-colors disabled:cursor-not-allowed disabled:opacity-45",
            isOpen ? "bg-bg-raised-hover text-text-primary" : "bg-bg-subtle text-text-secondary hover:bg-bg-raised-hover hover:text-text-primary",
          )}
        >
          <PlusTriggerIcon open={isOpen} />
        </MenuPrimitive.Trigger>
        <ComposerPlusMenuPortal
          locale={locale}
          canChooseSkill={canChooseSkill}
          onPickImage={() => { fileInputRef.current?.click(); }}
          onPickSkill={() => {
            if (!canChooseSkill) return;
            skipReturnFocusRef.current = true;
            onChooseSkill();
          }}
          resolveFinalFocus={() => { const skip = skipReturnFocusRef.current; skipReturnFocusRef.current = false; return !skip; }}
        />
      </MenuPrimitive.Root>
    </>
  );
}
