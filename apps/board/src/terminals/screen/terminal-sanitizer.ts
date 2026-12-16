const CHAR_TAB = 0x09;
const CHAR_LF = 0x0a;
const CHAR_CR = 0x0d;
const CHAR_BEL = 0x07;
const CHAR_ESC = 0x1b;
const CHAR_DEL = 0x7f;
const CHAR_C1_START = 0x80;
const CHAR_C1_END = 0x9f;
const CHAR_C1_CSI = 0x9b;
const CHAR_C1_ST = 0x9c;
const CHAR_C1_OSC = 0x9d;
const CHAR_BACKSLASH = 0x5c;

function isBidiControl(code: number): boolean {
  return (
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function isDisallowedControl(code: number): boolean {
  if (code === CHAR_TAB || code === CHAR_LF || code === CHAR_CR) return false;
  if (code < 0x20 || code === CHAR_DEL) return true;
  if (code >= CHAR_C1_START && code <= CHAR_C1_END) return true;
  return isBidiControl(code);
}

function skipCsiSequence(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code >= 0x40 && code <= 0x7e) return i + 1;
    if (code < 0x20 || code > 0x3f) return i;
    i += 1;
  }
  return i;
}

function skipStringSequence(
  text: string,
  start: number,
  allowBel: boolean,
): number {
  let i = start;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if ((allowBel && code === CHAR_BEL) || code === CHAR_C1_ST) {
      return i + 1;
    }
    if (
      code === CHAR_ESC &&
      i + 1 < text.length &&
      text.charCodeAt(i + 1) === CHAR_BACKSLASH
    ) {
      return i + 2;
    }
    i += 1;
  }
  return i;
}

function skipEscapeSequence(text: string, escIndex: number): number {
  const nextIndex = escIndex + 1;
  if (nextIndex >= text.length) return nextIndex;
  const next = text.charCodeAt(nextIndex);
  if (next === 0x5b) return skipCsiSequence(text, nextIndex + 1);
  if (next === 0x5d) return skipStringSequence(text, nextIndex + 1, true);
  if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
    return skipStringSequence(text, nextIndex + 1, false);
  }
  let i = nextIndex;
  while (i < text.length && text.charCodeAt(i) >= 0x20 && text.charCodeAt(i) <= 0x2f) {
    i += 1;
  }
  return Math.min(text.length, i + 1);
}

function stripEscapeAndControlChars(raw: string): string {
  const parts: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    if (code === CHAR_ESC) {
      i = skipEscapeSequence(raw, i);
      continue;
    }
    if (code === CHAR_C1_CSI) {
      i = skipCsiSequence(raw, i + 1);
      continue;
    }
    if (code === CHAR_C1_OSC) {
      i = skipStringSequence(raw, i + 1, true);
      continue;
    }
    if (!isDisallowedControl(code)) {
      parts.push(raw.charAt(i));
    }
    i += 1;
  }
  return parts.join("");
}

function normalizeBareCarriageReturns(line: string): string {
  if (!line.includes("\r")) return line;
  const segments = line.split("\r");
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const segment = segments[i];
    if (segment !== undefined && segment.length > 0) return segment;
  }
  return "";
}

/**
 * Strips ANSI escape sequences (CSI/OSC/DCS/2-byte ESC), invisible C0/C1
 * control characters, and Unicode BiDi override/isolate controls from raw
 * terminal screen text, and collapses bare carriage-return progress frames
 * line-by-line while preserving tabs and newlines.
 */
export function sanitizeTerminalScreenText(raw: string): string {
  const stripped = stripEscapeAndControlChars(raw);
  return stripped
    .replaceAll("\r\n", "\n")
    .split("\n")
    .map(normalizeBareCarriageReturns)
    .join("\n");
}
