import type { ExtractedComment } from "./comment-types.ts";
import {
  buildLineStartOffsets,
  extractLeadingShebang,
  makeExtractedComment,
  scanLineEnd,
} from "./comment-extract-shared.ts";

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

interface ShellScanState {
  readonly content: string;
  readonly lineStarts: readonly number[];
  readonly comments: ExtractedComment[];
  readonly pendingHeredocs: PendingHeredoc[];
  pos: number;
}

function isWordBoundaryBeforeHash(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === ";" ||
    ch === "&" ||
    ch === "|" ||
    ch === "(" ||
    ch === ")" ||
    ch === "{" ||
    ch === "}" ||
    ch === "`"
  );
}

function isDelimiterChar(ch: string): boolean {
  return !/[\s;&|()<>]/u.test(ch);
}

function readSingleQuoted(content: string, start: number): number {
  let pos = start + 1;
  while (pos < content.length && content[pos] !== "'") {
    pos += 1;
  }
  return pos < content.length ? pos + 1 : content.length;
}

function nextLineOffset(content: string, lineEnd: number): number {
  if (content[lineEnd] === "\r" && content[lineEnd + 1] === "\n") {
    return lineEnd + 2;
  }
  return lineEnd < content.length ? lineEnd + 1 : lineEnd;
}

function skipSingleHeredocBody(state: ShellScanState, heredoc: PendingHeredoc): void {
  while (state.pos < state.content.length) {
    const lineEnd = scanLineEnd(state.content, state.pos);
    const rawLine = state.content.slice(state.pos, lineEnd);
    const candidate = heredoc.stripTabs ? rawLine.replace(/^\t+/u, "") : rawLine;
    state.pos = nextLineOffset(state.content, lineEnd);
    if (candidate === heredoc.delimiter) {
      return;
    }
  }
}

function skipHeredocBodies(state: ShellScanState): void {
  while (state.pendingHeredocs.length > 0 && state.pos < state.content.length) {
    const heredoc = state.pendingHeredocs.shift();
    if (heredoc === undefined) break;
    skipSingleHeredocBody(state, heredoc);
  }
}

function readQuotedDelimiter(
  content: string,
  start: number,
  close: "'" | '"',
): { readonly text: string; readonly nextPos: number } {
  let pos = start + 1;
  let text = "";
  while (pos < content.length && content[pos] !== close && content[pos] !== "\n") {
    if (close === '"' && content[pos] === "\\" && pos + 1 < content.length) {
      pos += 1;
    }
    text += content[pos] ?? "";
    pos += 1;
  }
  return { text, nextPos: content[pos] === close ? pos + 1 : pos };
}

function readHeredocDelimiter(
  content: string,
  start: number,
): { readonly delimiter: string; readonly nextPos: number } {
  let pos = start;
  let delimiter = "";
  while (pos < content.length) {
    const ch = content[pos];
    if (ch === undefined || !isDelimiterChar(ch)) break;
    if (ch === "'" || ch === '"') {
      const part = readQuotedDelimiter(content, pos, ch);
      delimiter += part.text;
      pos = part.nextPos;
    } else if (ch === "\\" && pos + 1 < content.length) {
      delimiter += content[pos + 1] ?? "";
      pos += 2;
    } else {
      delimiter += ch;
      pos += 1;
    }
  }
  return { delimiter, nextPos: pos };
}

function parseHeredocOperator(state: ShellScanState): boolean {
  if (state.content[state.pos + 2] === "<") {
    state.pos += 3;
    return true;
  }
  let pos = state.pos + 2;
  const stripTabs = state.content[pos] === "-";
  if (stripTabs) {
    pos += 1;
  }
  while (pos < state.content.length && (state.content[pos] === " " || state.content[pos] === "\t")) {
    pos += 1;
  }
  const parsed = readHeredocDelimiter(state.content, pos);
  if (parsed.delimiter.length === 0) {
    return false;
  }
  state.pendingHeredocs.push({ delimiter: parsed.delimiter, stripTabs });
  state.pos = parsed.nextPos;
  return true;
}

function skipSingleQuotedInState(state: ShellScanState): void {
  state.pos = readSingleQuoted(state.content, state.pos);
}

function skipDollarExpansion(state: ShellScanState): boolean {
  const next = state.content[state.pos + 1];
  if (next === "{") {
    skipParameterExpansion(state);
    return true;
  }
  if (next === "(") {
    skipCommandSubstitution(state);
    return true;
  }
  return false;
}

function skipEmbeddedConstruct(state: ShellScanState): boolean {
  const ch = state.content[state.pos];
  if (ch === "\\") {
    state.pos += 2;
    return true;
  }
  if (ch === "$" && skipDollarExpansion(state)) {
    return true;
  }
  if (ch === "`") {
    skipBacktickSubstitution(state);
    return true;
  }
  return false;
}

function skipBacktickSubstitution(state: ShellScanState): void {
  state.pos += 1;
  while (state.pos < state.content.length) {
    const ch = state.content[state.pos];
    if (ch === "\\") {
      state.pos += 2;
      continue;
    }
    if (ch === "`") {
      state.pos += 1;
      return;
    }
    if (ch === "'") {
      skipSingleQuotedInState(state);
      continue;
    }
    if (ch === '"') {
      skipDoubleQuoted(state);
      continue;
    }
    state.pos += 1;
  }
}

function skipParameterExpansion(state: ShellScanState): void {
  state.pos += 2;
  let depth = 1;
  while (state.pos < state.content.length && depth > 0) {
    if (skipEmbeddedConstruct(state)) {
      continue;
    }
    const ch = state.content[state.pos];
    if (ch === "'") {
      skipSingleQuotedInState(state);
      continue;
    }
    if (ch === '"') {
      skipDoubleQuoted(state);
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    state.pos += 1;
  }
}

function skipArithmeticExpansion(state: ShellScanState): void {
  state.pos += 3;
  let depth = 2;
  while (state.pos < state.content.length && depth > 0) {
    const ch = state.content[state.pos];
    if (ch === "\\") {
      state.pos += 2;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    state.pos += 1;
  }
}

function skipCommandSubstitution(state: ShellScanState): void {
  if (state.content[state.pos + 2] === "(") {
    skipArithmeticExpansion(state);
    return;
  }
  state.pos += 2;
  scanShellSequence(state, true);
}

function skipDoubleQuoted(state: ShellScanState): void {
  state.pos += 1;
  while (state.pos < state.content.length) {
    if (skipEmbeddedConstruct(state)) {
      continue;
    }
    if (state.content[state.pos] === '"') {
      state.pos += 1;
      return;
    }
    state.pos += 1;
  }
}

function scanNewlineAndHeredocs(state: ShellScanState): void {
  state.pos += 1;
  if (state.pendingHeredocs.length > 0) {
    skipHeredocBodies(state);
  }
}

function skipAnsiCQuoted(state: ShellScanState): void {
  state.pos += 2;
  while (state.pos < state.content.length) {
    if (state.content[state.pos] === "\\") {
      state.pos += 2;
      continue;
    }
    if (state.content[state.pos] === "'") {
      state.pos += 1;
      return;
    }
    state.pos += 1;
  }
}

function tryConsumeShellComment(state: ShellScanState): boolean {
  if (state.content[state.pos] !== "#" || !isWordBoundaryBeforeHash(state.content[state.pos - 1])) {
    return false;
  }
  const end = scanLineEnd(state.content, state.pos);
  state.comments.push(makeExtractedComment(state.content, state.lineStarts, state.pos, end));
  state.pos = end;
  return true;
}

function tryConsumeShellToken(state: ShellScanState): boolean {
  if (skipEmbeddedConstruct(state)) {
    return true;
  }
  const ch = state.content[state.pos];
  if (ch === "\n") {
    scanNewlineAndHeredocs(state);
    return true;
  }
  if (ch === "'") {
    skipSingleQuotedInState(state);
    return true;
  }
  if (ch === '"') {
    skipDoubleQuoted(state);
    return true;
  }
  if (ch === "$" && state.content[state.pos + 1] === "'") {
    skipAnsiCQuoted(state);
    return true;
  }
  if (ch === "<" && state.content[state.pos + 1] === "<") {
    return parseHeredocOperator(state);
  }
  return tryConsumeShellComment(state);
}

function scanShellSequence(state: ShellScanState, stopAtCloseParen: boolean): void {
  let parenDepth = stopAtCloseParen ? 1 : 0;
  while (state.pos < state.content.length) {
    if (tryConsumeShellToken(state)) {
      continue;
    }
    const ch = state.content[state.pos];
    state.pos += 1;
    if (!stopAtCloseParen) {
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (parenDepth === 0) return;
    }
  }
}

export function extractShellComments(content: string): readonly ExtractedComment[] {
  const lineStarts = buildLineStartOffsets(content);
  const state: ShellScanState = {
    content,
    lineStarts,
    comments: [],
    pendingHeredocs: [],
    pos: 0,
  };
  const shebang = extractLeadingShebang(content, lineStarts);
  if (shebang !== null) {
    state.comments.push(shebang);
    state.pos = shebang.endOffset;
  }
  scanShellSequence(state, false);
  return state.comments;
}
