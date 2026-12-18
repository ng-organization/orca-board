// Adapted from shadcn-ui/ui apps/v4/registry/bases/base/ui/dropdown-menu.tsx@e6e247e (MIT, Copyright (c) 2023 shadcn); modified.

import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type { TerminalId } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ReactElement } from "react";

export interface PlainTerminalMenuProps {
  readonly locale: Locale;
  readonly terminalId: TerminalId;
  readonly isPinned: boolean;
  readonly disabled?: boolean;
  readonly onTogglePin: (terminalId: TerminalId, nextPinned: boolean) => void;
}

export function PlainTerminalMenu(props: PlainTerminalMenuProps): ReactElement {
  const { locale, terminalId, isPinned, disabled, onTogglePin } = props;
  const triggerLabel = t(locale, "conversation.more_actions_aria");
  const actionLabel = isPinned
    ? t(locale, "board.unpin_item_title")
    : t(locale, "board.pin_item_title");

  return (
    <MenuPrimitive.Root>
      <MenuPrimitive.Trigger
        data-testid="plain-terminal-menu-trigger"
        aria-label={triggerLabel}
        title={triggerLabel}
        className="inline-flex size-(--size-icon-btn) shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent bg-transparent text-text-secondary hover:border-border-strong hover:bg-bg-raised-hover hover:text-text-primary"
      >
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="currentColor" className="size-4 shrink-0">
          <circle cx="5.5" cy="12" r="1.75" />
          <circle cx="12" cy="12" r="1.75" />
          <circle cx="18.5" cy="12" r="1.75" />
        </svg>
      </MenuPrimitive.Trigger>
      <MenuPrimitive.Portal>
        <MenuPrimitive.Positioner side="bottom" align="end" sideOffset={6} className="z-50 outline-none">
          <MenuPrimitive.Popup
            data-testid="plain-terminal-menu-popup"
            className="min-w-36 overflow-y-auto overscroll-contain rounded-lg border border-border-subtle bg-bg-surface p-1 text-text-primary shadow-card outline-none"
          >
            <MenuPrimitive.Item
              data-testid="plain-terminal-menu-pin"
              disabled={disabled === true}
              onClick={() => {
                if (disabled !== true) {
                  onTogglePin(terminalId, !isPinned);
                }
              }}
              className="flex w-full cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-agent leading-tight text-text-primary outline-none select-none hover:bg-bg-hover focus:bg-bg-hover data-disabled:cursor-not-allowed data-disabled:opacity-50"
            >
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-4 shrink-0 text-text-secondary">
                <path d="M12 17v5" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
                <path
                  d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span>{actionLabel}</span>
            </MenuPrimitive.Item>
          </MenuPrimitive.Popup>
        </MenuPrimitive.Positioner>
      </MenuPrimitive.Portal>
    </MenuPrimitive.Root>
  );
}
