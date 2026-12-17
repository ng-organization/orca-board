// Adapted from shadcn-ui/ui apps/v4/registry/bases/base/ui/dropdown-menu.tsx@e6e247e (MIT, Copyright (c) 2023 shadcn); modified.

import { Menu as MenuPrimitive } from "@base-ui/react/menu";
import type { AgentSummary, TerminalId } from "@orca-board/contract";
import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import { useRef, type ReactElement, type Ref } from "react";

export interface ConversationMenuProps {
  readonly ref?: Ref<HTMLButtonElement>;
  readonly locale: Locale;
  readonly agent: AgentSummary | null;
  readonly manualTerminalMode: boolean;
  readonly onToggleTerminalMode: () => void;
  readonly onToggleSessions: () => void;
  readonly onTogglePin?: (terminalId: TerminalId, nextPinned: boolean) => void;
  readonly canRename: boolean;
  readonly onOpenRename: () => void;
}

const MENU_ITEM_CLASS =
  "flex w-full cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-agent leading-tight text-text-primary outline-none select-none hover:bg-bg-hover focus:bg-bg-hover data-disabled:cursor-not-allowed data-disabled:opacity-50";

function MoreDotsIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="currentColor" className="size-4 shrink-0">
      <circle cx="4.5" cy="10" r="1.5" />
      <circle cx="10" cy="10" r="1.5" />
      <circle cx="15.5" cy="10" r="1.5" />
    </svg>
  );
}

function TerminalMenuIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="size-4 shrink-0 text-text-secondary">
      <rect x="2" y="3" width="12" height="10" rx="1.8" stroke="currentColor" strokeWidth="1.4" />
      <path d="M4.8 6.2L6.8 8L4.8 9.8M8.2 9.8H11" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function SessionsMenuIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="size-4 shrink-0 text-text-secondary">
      <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 5.2V8.2L10.2 9.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function PinMenuIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="size-4 shrink-0 text-text-secondary">
      <path d="M5.5 2.8H10.5L9.8 6.8L11.5 8.5V9.8H4.5V8.5L6.2 6.8L5.5 2.8Z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <path d="M8 9.8V13.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

function RenameMenuIcon(): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" className="size-4 shrink-0 text-text-secondary">
      <path d="M10.8 2.8L13.2 5.2L5.6 12.8H3.2V10.4L10.8 2.8Z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
    </svg>
  );
}

function ConversationMenuRow(props: {
  readonly testId: string;
  readonly label: LocalizedText;
  readonly icon: ReactElement;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}): ReactElement {
  return (
    <MenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-testid={props.testId}
      disabled={props.disabled === true}
      onClick={props.onSelect}
      className={MENU_ITEM_CLASS}
    >
      {props.icon}
      <span>{props.label}</span>
    </MenuPrimitive.Item>
  );
}

function ConversationMenuItems(props: {
  readonly locale: Locale;
  readonly agent: AgentSummary | null;
  readonly manualTerminalMode: boolean;
  readonly canRename: boolean;
  readonly onToggleTerminalMode: () => void;
  readonly onToggleSessions: () => void;
  readonly onTogglePin: ((terminalId: TerminalId, nextPinned: boolean) => void) | undefined;
  readonly onSelectRename: () => void;
}): ReactElement {
  const { locale, agent, onTogglePin } = props;
  const isPinned = agent?.pinnedAt !== undefined;
  const terminalLabel =
    agent !== null && props.manualTerminalMode
      ? t(locale, "conversation.back_to_chat")
      : t(locale, "conversation.menu_terminal_screen");
  const pinLabel = isPinned ? t(locale, "board.unpin_item_title") : t(locale, "board.pin_item_title");

  return (
    <>
      <ConversationMenuRow
        testId="conversation-menu-terminal"
        label={terminalLabel}
        icon={<TerminalMenuIcon />}
        disabled={agent === null}
        onSelect={props.onToggleTerminalMode}
      />
      <ConversationMenuRow
        testId="conversation-menu-sessions"
        label={t(locale, "conversation.previous_sessions")}
        icon={<SessionsMenuIcon />}
        onSelect={props.onToggleSessions}
      />
      <MenuPrimitive.Separator data-slot="dropdown-menu-separator" className="my-1 h-px bg-border-subtle" />
      <ConversationMenuRow
        testId="conversation-menu-pin"
        label={pinLabel}
        icon={<PinMenuIcon />}
        disabled={agent === null || onTogglePin === undefined}
        onSelect={() => {
          if (agent !== null && onTogglePin !== undefined) onTogglePin(agent.terminalId, !isPinned);
        }}
      />
      <ConversationMenuRow
        testId="conversation-menu-rename"
        label={t(locale, "conversation.rename_title")}
        icon={<RenameMenuIcon />}
        disabled={!props.canRename}
        onSelect={props.onSelectRename}
      />
    </>
  );
}

export function ConversationMenu(props: ConversationMenuProps): ReactElement {
  const {
    ref, locale, agent, manualTerminalMode, canRename,
    onToggleTerminalMode, onToggleSessions, onTogglePin, onOpenRename,
  } = props;
  const openingRenameRef = useRef<boolean>(false);
  const moreAria = t(locale, "conversation.more_actions_aria");

  return (
    <MenuPrimitive.Root>
      <MenuPrimitive.Trigger
        ref={ref}
        data-slot="dropdown-menu-trigger"
        data-testid="conversation-menu-trigger"
        aria-label={moreAria}
        title={moreAria}
        className="inline-flex size-(--size-icon-btn) shrink-0 cursor-pointer items-center justify-center rounded-md border border-transparent bg-transparent text-text-secondary hover:border-border-strong hover:bg-bg-raised-hover hover:text-text-primary"
      >
        <MoreDotsIcon />
      </MenuPrimitive.Trigger>
      <MenuPrimitive.Portal>
        <MenuPrimitive.Positioner
          data-slot="dropdown-menu-positioner"
          side="bottom"
          align="end"
          sideOffset={6}
          className="z-50 outline-none"
        >
          <MenuPrimitive.Popup
            data-slot="dropdown-menu-content"
            data-testid="conversation-menu-popup"
            finalFocus={() => {
              const skipReturn = openingRenameRef.current;
              openingRenameRef.current = false;
              return skipReturn ? false : true;
            }}
            className="max-h-80 min-w-44 overflow-y-auto overscroll-contain rounded-lg border border-border-subtle bg-bg-surface p-1 text-text-primary shadow-card outline-none"
          >
            <ConversationMenuItems
              locale={locale}
              agent={agent}
              manualTerminalMode={manualTerminalMode}
              canRename={canRename}
              onToggleTerminalMode={onToggleTerminalMode}
              onToggleSessions={onToggleSessions}
              onTogglePin={onTogglePin}
              onSelectRename={() => {
                openingRenameRef.current = true;
                onOpenRename();
              }}
            />
          </MenuPrimitive.Popup>
        </MenuPrimitive.Positioner>
      </MenuPrimitive.Portal>
    </MenuPrimitive.Root>
  );
}
