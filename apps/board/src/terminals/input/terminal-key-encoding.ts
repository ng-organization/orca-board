const SPECIAL_KEY_SEQUENCES: Readonly<Record<string, string>> = {
  Enter: "\r",
  Backspace: "\x7f",
  Tab: "\t",
  Escape: "\x1b",
  ArrowUp: "\x1b[A",
  ArrowDown: "\x1b[B",
  ArrowRight: "\x1b[C",
  ArrowLeft: "\x1b[D",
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
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly isComposing: boolean;
  readonly stickyCtrl: boolean;
}

export type TerminalKeyDownDecision =
  | { readonly kind: "passthrough" }
  | { readonly kind: "send"; readonly data: string; readonly consumedStickyCtrl: boolean };

export function encodeCtrlCharacter(ch: string): string | null {
  if (ch.length !== 1) return null;
  const code = ch.toUpperCase().charCodeAt(0);
  if (code >= 65 && code <= 90) {
    return String.fromCharCode(code - 64);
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
  const special = SPECIAL_KEY_SEQUENCES[input.key];
  if (special !== undefined) {
    return { kind: "send", data: special, consumedStickyCtrl: false };
  }
  return { kind: "passthrough" };
}

export function encodeTerminalKeyDown(input: TerminalKeyDownDescriptor): TerminalKeyDownDecision {
  if (input.isComposing || isNativePasteShortcut(input) || input.metaKey || input.altKey) {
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
