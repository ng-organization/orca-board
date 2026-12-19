export type ArrowKeyDirection = "up" | "down" | "left" | "right";

export interface TerminalInputModes {
  readonly bracketedPasteMode: boolean;
  readonly applicationCursorKeysMode: boolean;
}

export const DEFAULT_TERMINAL_INPUT_MODES: TerminalInputModes = {
  bracketedPasteMode: false,
  applicationCursorKeysMode: false,
};

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

const ARROW_KEY_MAP: Readonly<Record<string, ArrowKeyDirection>> = {
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowRight: "right",
  ArrowLeft: "left",
};

const NORMAL_ARROW_SEQUENCES: Readonly<Record<ArrowKeyDirection, string>> = {
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
};

const APPLICATION_ARROW_SEQUENCES: Readonly<Record<ArrowKeyDirection, string>> = {
  up: "\x1bOA",
  down: "\x1bOB",
  right: "\x1bOC",
  left: "\x1bOD",
};

const APPLICATION_HOME_END_SEQUENCES: Readonly<Record<string, string>> = {
  Home: "\x1bOH",
  End: "\x1bOF",
};

const SPECIAL_KEY_SEQUENCES: Readonly<Record<string, string>> = {
  Enter: "\r",
  Backspace: "\x7f",
  Tab: "\t",
  Escape: "\x1b",
  Home: "\x1b[H",
  End: "\x1b[F",
  Delete: "\x1b[3~",
  PageUp: "\x1b[5~",
  PageDown: "\x1b[6~",
};

const CTRL_SYMBOL_SEQUENCES: Readonly<Record<string, string>> = {
  "@": "\x00",
  " ": "\x00",
  "[": "\x1b",
  "\\": "\x1c",
  "]": "\x1d",
  "^": "\x1e",
  "6": "\x1e",
  "_": "\x1f",
  "-": "\x1f",
};

const BEFORE_INPUT_SEQUENCES: Readonly<Record<string, string>> = {
  deleteContentBackward: "\x7f",
  deleteContentForward: "\x1b[3~",
  insertLineBreak: "\r",
  insertParagraph: "\r",
};

export interface TerminalKeyDownDescriptor {
  readonly key: string;
  readonly keyCode?: number;
  readonly shiftKey?: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly isComposing: boolean;
  readonly stickyCtrl: boolean;
  readonly applicationCursorKeysMode?: boolean;
}

export type TerminalKeyDownDecision =
  | { readonly kind: "passthrough" }
  | { readonly kind: "send"; readonly data: string; readonly consumedStickyCtrl: boolean };

export function encodeArrowKey(
  direction: ArrowKeyDirection,
  applicationCursorKeysMode: boolean,
): string {
  return applicationCursorKeysMode
    ? APPLICATION_ARROW_SEQUENCES[direction]
    : NORMAL_ARROW_SEQUENCES[direction];
}

export function encodePastedText(text: string, bracketedPasteMode: boolean): string {
  const normalized = text.replace(/\r\n|\n/gu, "\r");
  if (!bracketedPasteMode) return normalized;
  let sanitized = normalized;
  let previous = "";
  while (sanitized !== previous) {
    previous = sanitized;
    sanitized = sanitized
      .replaceAll(BRACKETED_PASTE_START, "")
      .replaceAll(BRACKETED_PASTE_END, "");
  }
  sanitized = sanitized.replaceAll("\x1b", "");
  return `${BRACKETED_PASTE_START}${sanitized}${BRACKETED_PASTE_END}`;
}

export function encodeCtrlCharacter(ch: string): string | null {
  if (ch.length !== 1) return null;
  const code = ch.charCodeAt(0);
  if (code >= 65 && code <= 90) {
    return String.fromCharCode(code - 64);
  }
  if (code >= 97 && code <= 122) {
    return String.fromCharCode(code - 96);
  }
  return CTRL_SYMBOL_SEQUENCES[ch] ?? null;
}

export function applyStickyCtrlToText(
  text: string,
  stickyCtrl: boolean,
): { readonly encoded: string; readonly consumedStickyCtrl: boolean } {
  if (!stickyCtrl || text.length === 0) {
    return { encoded: text, consumedStickyCtrl: false };
  }
  const first = text[0];
  const ctrlByte = first !== undefined ? encodeCtrlCharacter(first) : null;
  if (ctrlByte === null) {
    return { encoded: text, consumedStickyCtrl: false };
  }
  return { encoded: `${ctrlByte}${text.slice(1)}`, consumedStickyCtrl: true };
}

function isNativePasteShortcut(input: TerminalKeyDownDescriptor): boolean {
  return (input.ctrlKey || input.metaKey) && !input.altKey && (input.key === "v" || input.key === "V");
}

function encodeCtrlShortcutKey(input: TerminalKeyDownDescriptor): TerminalKeyDownDecision {
  const ctrlByte = input.key.length === 1 ? encodeCtrlCharacter(input.key) : null;
  if (ctrlByte === null) return { kind: "passthrough" };
  return { kind: "send", data: ctrlByte, consumedStickyCtrl: input.stickyCtrl };
}

function encodeUnmodifiedKey(input: TerminalKeyDownDescriptor): TerminalKeyDownDecision {
  if (input.stickyCtrl && input.key.length === 1) {
    const ctrlByte = encodeCtrlCharacter(input.key);
    if (ctrlByte !== null) {
      return { kind: "send", data: ctrlByte, consumedStickyCtrl: true };
    }
  }
  if (input.key === "Tab" && input.shiftKey === true) {
    return { kind: "send", data: "\x1b[Z", consumedStickyCtrl: false };
  }
  const arrowDir = ARROW_KEY_MAP[input.key];
  if (arrowDir !== undefined) {
    return {
      kind: "send",
      data: encodeArrowKey(arrowDir, input.applicationCursorKeysMode === true),
      consumedStickyCtrl: false,
    };
  }
  if (input.applicationCursorKeysMode === true) {
    const appNav = APPLICATION_HOME_END_SEQUENCES[input.key];
    if (appNav !== undefined) {
      return { kind: "send", data: appNav, consumedStickyCtrl: false };
    }
  }
  const special = SPECIAL_KEY_SEQUENCES[input.key];
  if (special !== undefined) {
    return { kind: "send", data: special, consumedStickyCtrl: false };
  }
  return { kind: "passthrough" };
}

export function encodeTerminalKeyDown(input: TerminalKeyDownDescriptor): TerminalKeyDownDecision {
  if (
    input.isComposing ||
    input.keyCode === 229 ||
    input.key === "Process" ||
    isNativePasteShortcut(input) ||
    input.metaKey ||
    input.altKey
  ) {
    return { kind: "passthrough" };
  }
  if (input.ctrlKey) {
    return encodeCtrlShortcutKey(input);
  }
  return encodeUnmodifiedKey(input);
}

export function encodeBeforeInputType(inputType: string | undefined, isComposing: boolean): string | null {
  if (isComposing || inputType === undefined) return null;
  return BEFORE_INPUT_SEQUENCES[inputType] ?? null;
}
