import { t, type Locale, type LocalizedText } from "@orca-board/i18n";
import type { MouseEvent, ReactElement } from "react";
import { mergeClassNames } from "../../shared/shell/class-names.ts";
import {
  encodeArrowKey,
  type ArrowKeyDirection,
  type TerminalInputModes,
} from "./terminal-key-encoding.ts";

export interface TerminalKeyBarProps {
  readonly locale: Locale;
  readonly ctrlActive: boolean;
  readonly safeBottom: boolean;
  readonly getModes?: () => TerminalInputModes;
  readonly onToggleCtrl: () => void;
  readonly onPressKey: (bytes: string) => void;
  readonly onRefocusInput: () => void;
}

const ARROW_POINTS: Readonly<Record<ArrowKeyDirection, string>> = {
  up: "6 15 12 9 18 15",
  down: "6 9 12 15 18 9",
  left: "15 18 9 12 15 6",
  right: "9 18 15 12 9 6",
};

const ARROW_SPECS: ReadonlyArray<{
  readonly dir: ArrowKeyDirection;
  readonly ariaKey:
    | "conversation.terminal_key_up_aria"
    | "conversation.terminal_key_down_aria"
    | "conversation.terminal_key_left_aria"
    | "conversation.terminal_key_right_aria";
}> = [
  { dir: "up", ariaKey: "conversation.terminal_key_up_aria" },
  { dir: "down", ariaKey: "conversation.terminal_key_down_aria" },
  { dir: "left", ariaKey: "conversation.terminal_key_left_aria" },
  { dir: "right", ariaKey: "conversation.terminal_key_right_aria" },
];

const DIGIT_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"] as const;

const KEY_BUTTON_BASE_CLASS =
  "inline-flex h-8 min-w-8 shrink-0 cursor-pointer touch-pan-x select-none items-center justify-center rounded-md border px-2 font-mono text-caption leading-tight font-medium transition-colors";

const KEY_BUTTON_DEFAULT_CLASS =
  "border-border-subtle bg-bg-raised text-text-primary hover:border-border-strong hover:bg-bg-raised-hover active:bg-bg-raised-hover";

const KEY_BUTTON_ACTIVE_CLASS =
  "border-accent-border bg-accent-bg text-accent hover:bg-accent-bg-hover";

function ArrowIcon(props: { readonly direction: ArrowKeyDirection }): ReactElement {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" className="size-4 shrink-0">
      <polyline
        points={ARROW_POINTS[props.direction]}
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function preventButtonFocusSteal(event: MouseEvent<HTMLButtonElement>): void {
  event.preventDefault();
}

function KeyButton(props: {
  readonly testId: string;
  readonly ariaLabel: LocalizedText;
  readonly pressed?: boolean;
  readonly active?: boolean;
  readonly onActivate: () => void;
  readonly children: LocalizedText | ReactElement;
}): ReactElement {
  return (
    <button
      type="button"
      tabIndex={-1}
      data-testid={props.testId}
      aria-label={props.ariaLabel}
      {...(props.pressed !== undefined ? { "aria-pressed": props.pressed } : {})}
      onMouseDown={preventButtonFocusSteal}
      onClick={props.onActivate}
      className={mergeClassNames(
        KEY_BUTTON_BASE_CLASS,
        props.active === true ? KEY_BUTTON_ACTIVE_CLASS : KEY_BUTTON_DEFAULT_CLASS,
      )}
    >
      {props.children}
    </button>
  );
}

export function TerminalKeyBar(props: TerminalKeyBarProps): ReactElement {
  const { locale, ctrlActive, safeBottom, getModes, onToggleCtrl, onPressKey, onRefocusInput } = props;
  const fireKey = (bytes: string): void => { onPressKey(bytes); onRefocusInput(); };
  const fireArrow = (dir: ArrowKeyDirection): void => {
    fireKey(encodeArrowKey(dir, getModes?.().applicationCursorKeysMode === true));
  };
  const fireCtrl = (): void => { onToggleCtrl(); onRefocusInput(); };

  return (
    <div
      role="toolbar"
      aria-label={t(locale, "conversation.terminal_key_bar_aria")}
      data-testid="terminal-key-bar"
      data-base-ui-swipe-ignore=""
      className={mergeClassNames(
        "w-full max-w-full min-w-0 shrink-0 border-t border-border-subtle bg-bg-surface",
        safeBottom && "pb-(--space-safe-bottom)",
      )}
    >
      <div className="flex w-full max-w-full min-w-0 touch-pan-x items-center gap-1.5 overflow-x-auto px-2 py-1.5">
        <KeyButton testId="terminal-key-esc" ariaLabel={t(locale, "conversation.terminal_key_esc_aria")} onActivate={() => { fireKey("\x1b"); }}>
          {t(locale, "conversation.terminal_key_esc")}
        </KeyButton>
        <KeyButton testId="terminal-key-tab" ariaLabel={t(locale, "conversation.terminal_key_tab_aria")} onActivate={() => { fireKey("\t"); }}>
          {t(locale, "conversation.terminal_key_tab")}
        </KeyButton>
        <KeyButton testId="terminal-key-ctrl" ariaLabel={t(locale, "conversation.terminal_key_ctrl_aria")} pressed={ctrlActive} active={ctrlActive} onActivate={fireCtrl}>
          {t(locale, "conversation.terminal_key_ctrl")}
        </KeyButton>
        {ARROW_SPECS.map((spec) => (
          <KeyButton key={spec.dir} testId={`terminal-key-${spec.dir}`} ariaLabel={t(locale, spec.ariaKey)} onActivate={() => { fireArrow(spec.dir); }}>
            <ArrowIcon direction={spec.dir} />
          </KeyButton>
        ))}
        <KeyButton testId="terminal-key-enter" ariaLabel={t(locale, "conversation.terminal_key_enter_aria")} onActivate={() => { fireKey("\r"); }}>
          {t(locale, "conversation.terminal_key_enter")}
        </KeyButton>
        {DIGIT_KEYS.map((digit) => (
          <KeyButton key={digit} testId={`terminal-key-${digit}`} ariaLabel={t(locale, "conversation.terminal_key_digit_aria", { digit })} onActivate={() => { fireKey(digit); }}>
            {t(locale, "conversation.terminal_key_digit", { digit })}
          </KeyButton>
        ))}
      </div>
    </div>
  );
}
