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

interface CaseFrame {
  phase: "header" | "pattern" | "body";
  readonly baseParenDepth: number;
}

interface ShellScanState {
  readonly content: string;
  readonly lineStarts: readonly number[];
  readonly comments: ExtractedComment[];
  readonly pendingHeredocs: PendingHeredoc[];
  operatorEnd: number;
  pos: number;
}

interface SequenceState {
  readonly stopAtCloseParen: boolean;
  readonly caseStack: CaseFrame[];
  parenDepth: number;
  atCommandPosition: boolean;
}

const COMMAND_KEYWORDS_KEEP_POS = new Set(["then", "do", "else", "elif", "if", "while", "until", "time"]);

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
    ch === "("
  );
}

function isDelimiterChar(ch: string): boolean {
  return !/[\s;&|()<>]/u.test(ch);
}

function isWordStopChar(ch: string | undefined): boolean {
  return ch === undefined || /[\s;&|()<>'"\\$`#]/u.test(ch);
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_-]/u.test(ch);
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

function scanCommentEnd(content: string, startOffset: number, stopAtBacktick: boolean): number {
  if (!stopAtBacktick) {
    return scanLineEnd(content, startOffset);
  }
  let pos = startOffset;
  while (pos < content.length) {
    const ch = content[pos];
    if (ch === "\n" || ch === "\r" || ch === "`") {
      break;
    }
    pos += 1;
  }
  return pos;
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

function skipDollarExpansion(state: ShellScanState, inDoubleQuotes: boolean): boolean {
  const next = state.content[state.pos + 1];
  if (next === "{") {
    skipParameterExpansion(state, inDoubleQuotes);
    return true;
  }
  if (next === "(") {
    skipCommandSubstitution(state);
    return true;
  }
  if (!inDoubleQuotes && next === "'") {
    skipAnsiCQuoted(state);
    return true;
  }
  return false;
}

function skipEmbeddedConstruct(state: ShellScanState, inDoubleQuotes: boolean): boolean {
  const ch = state.content[state.pos];
  if (ch === "\\") {
    state.pos += 2;
    return true;
  }
  if (ch === "$" && skipDollarExpansion(state, inDoubleQuotes)) {
    return true;
  }
  if (ch === "`") {
    skipBacktickSubstitution(state);
    return true;
  }
  return false;
}

function tryConsumeShellComment(state: ShellScanState, stopAtBacktick: boolean): boolean {
  if (
    state.content[state.pos] !== "#" ||
    !(state.operatorEnd === state.pos || isWordBoundaryBeforeHash(state.content[state.pos - 1]))
  ) {
    return false;
  }
  const end = scanCommentEnd(state.content, state.pos, stopAtBacktick);
  state.comments.push(makeExtractedComment(state.content, state.lineStarts, state.pos, end));
  state.pos = end;
  return true;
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
    if (ch === "$" && skipDollarExpansion(state, false)) {
      continue;
    }
    if (ch === "'") {
      skipSingleQuotedInState(state);
      continue;
    }
    if (ch === '"') {
      skipDoubleQuoted(state);
      continue;
    }
    if (tryConsumeShellComment(state, true)) {
      continue;
    }
    state.pos += 1;
  }
}

function isPatternParameterExpansion(content: string, pos: number): boolean {
  const snippet = content.slice(pos, pos + 200);
  return /^\$\{!?(?:[A-Za-z0-9_]+|[@*#?$!-])(?:\[[^\]]*\])?[#%/^,]/u.test(snippet);
}

function skipParameterExpansion(state: ShellScanState, inDoubleQuotes: boolean): void {
  const singleQuotes = !inDoubleQuotes || isPatternParameterExpansion(state.content, state.pos);
  state.pos += 2;
  while (state.pos < state.content.length) {
    if (skipEmbeddedConstruct(state, inDoubleQuotes)) {
      continue;
    }
    const ch = state.content[state.pos];
    if (singleQuotes && ch === "'") {
      skipSingleQuotedInState(state);
      continue;
    }
    if (ch === '"') {
      skipDoubleQuoted(state);
      continue;
    }
    if (ch === "}") {
      state.pos += 1;
      return;
    }
    state.pos += 1;
  }
}

function skipQuotedToken(state: ShellScanState): boolean {
  const ch = state.content[state.pos];
  if (ch === "'") {
    skipSingleQuotedInState(state);
    return true;
  }
  if (ch === '"') {
    skipDoubleQuoted(state);
    return true;
  }
  return false;
}

interface SavedShellCursor {
  readonly pos: number;
  readonly commentsLen: number;
  readonly heredocsLen: number;
}

function saveShellCursor(state: ShellScanState): SavedShellCursor {
  return {
    pos: state.pos,
    commentsLen: state.comments.length,
    heredocsLen: state.pendingHeredocs.length,
  };
}

function restoreShellCursor(state: ShellScanState, saved: SavedShellCursor): void {
  state.pos = saved.pos;
  state.comments.length = saved.commentsLen;
  state.pendingHeredocs.length = saved.heredocsLen;
}

function failArithmeticBody(state: ShellScanState, saved: SavedShellCursor): boolean {
  restoreShellCursor(state, saved);
  return false;
}

function advanceArithmeticChar(state: ShellScanState, depth: number): number {
  const ch = state.content[state.pos];
  state.pos += 1;
  if (ch === "(") return depth + 1;
  if (ch === ")") return depth - 1;
  return depth;
}

function skipArithmeticBody(state: ShellScanState, requireAdjacentClose: boolean): boolean {
  const saved = saveShellCursor(state);
  state.pos += requireAdjacentClose ? 2 : 3;
  let depth = 2;

  while (state.pos < state.content.length && depth > 0) {
    if (skipEmbeddedConstruct(state, false) || skipQuotedToken(state)) {
      continue;
    }
    const nextDepth = advanceArithmeticChar(state, depth);
    if (requireAdjacentClose && depth === 2 && nextDepth === 1) {
      if (state.content[state.pos] !== ")") return failArithmeticBody(state, saved);
      state.pos += 1;
      return true;
    }
    depth = nextDepth;
  }

  return requireAdjacentClose ? failArithmeticBody(state, saved) : true;
}

function skipCommandSubstitution(state: ShellScanState): void {
  if (state.content[state.pos + 2] === "(") {
    skipArithmeticBody(state, false);
    return;
  }
  state.pos += 2;
  scanShellSequence(state, true);
}

function skipDoubleQuoted(state: ShellScanState): void {
  state.pos += 1;
  while (state.pos < state.content.length) {
    if (skipEmbeddedConstruct(state, true)) {
      continue;
    }
    if (state.content[state.pos] === '"') {
      state.pos += 1;
      return;
    }
    state.pos += 1;
  }
}

function skipDoubleBracket(state: ShellScanState): void {
  state.pos += 2;
  while (state.pos < state.content.length) {
    if (skipEmbeddedConstruct(state, false) || skipQuotedToken(state)) {
      continue;
    }
    if (/\s/u.test(state.content[state.pos - 1] ?? "") && tryConsumeShellComment(state, false)) {
      continue;
    }
    if (
      state.content[state.pos] === "]" &&
      state.content[state.pos + 1] === "]" &&
      isWordStopChar(state.content[state.pos + 2])
    ) {
      state.pos += 2;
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

function handleCaseSeparator(state: ShellScanState, seq: SequenceState): void {
  const top = seq.caseStack[seq.caseStack.length - 1];
  const next = state.content[state.pos + 1];
  const next2 = state.content[state.pos + 2];
  let len = 1;
  if (next === ";" && next2 === "&") {
    len = 3;
  } else if (next === ";" || next === "&") {
    len = 2;
  }
  if (len > 1 && top !== undefined && top.phase === "body" && seq.parenDepth === top.baseParenDepth) {
    top.phase = "pattern";
  }
  state.pos += len;
  seq.atCommandPosition = true;
}

function handleParen(state: ShellScanState, seq: SequenceState, ch: "(" | ")"): boolean {
  const top = seq.caseStack[seq.caseStack.length - 1];
  const inCasePattern = top !== undefined && top.phase === "pattern" && seq.parenDepth === top.baseParenDepth;
  if (ch === "(") {
    if (
      isWordBoundaryBeforeHash(state.content[state.pos - 1]) &&
      state.content[state.pos + 1] === "(" &&
      !inCasePattern &&
      skipArithmeticBody(state, true)
    ) {
      seq.atCommandPosition = false;
      return false;
    }
    state.pos += 1;
    if (!inCasePattern) {
      seq.parenDepth += 1;
      seq.atCommandPosition = true;
    }
    return false;
  }
  state.pos += 1;
  state.operatorEnd = state.pos;
  if (inCasePattern) {
    top.phase = "body";
    seq.atCommandPosition = true;
    return false;
  }
  if (!seq.stopAtCloseParen) {
    return false;
  }
  seq.parenDepth -= 1;
  if (seq.parenDepth === 0) state.operatorEnd = -1;
  return seq.parenDepth === 0;
}

function handleWord(state: ShellScanState, seq: SequenceState): void {
  let end = state.pos;
  while (end < state.content.length && isWordChar(state.content[end])) {
    end += 1;
  }
  const word = state.content.slice(state.pos, end);
  const cleanlyBounded = isWordStopChar(state.content[end]);
  state.pos = end;
  if (!cleanlyBounded) {
    seq.atCommandPosition = false;
    return;
  }
  const top = seq.caseStack[seq.caseStack.length - 1];
  if (word === "case" && seq.atCommandPosition) {
    seq.caseStack.push({ phase: "header", baseParenDepth: seq.parenDepth });
    seq.atCommandPosition = false;
    return;
  }
  if (word === "in" && top !== undefined && top.phase === "header" && seq.parenDepth === top.baseParenDepth) {
    top.phase = "pattern";
    seq.atCommandPosition = true;
    return;
  }
  if (
    word === "esac" &&
    top !== undefined &&
    seq.parenDepth === top.baseParenDepth &&
    (top.phase === "pattern" || (top.phase === "body" && seq.atCommandPosition))
  ) {
    seq.caseStack.pop();
    seq.atCommandPosition = false;
    return;
  }
  seq.atCommandPosition = seq.atCommandPosition && COMMAND_KEYWORDS_KEEP_POS.has(word);
}

function tryHandleSpecialDelimiter(state: ShellScanState, seq: SequenceState, ch: string): boolean {
  if (ch === ";") {
    handleCaseSeparator(state, seq);
    return true;
  }
  if (ch === "&" || ch === "|") {
    state.pos += 1;
    seq.atCommandPosition = true;
    return true;
  }
  if (ch === "<" && state.content[state.pos + 1] === "<" && parseHeredocOperator(state)) {
    seq.atCommandPosition = false;
    return true;
  }
  if (
    seq.atCommandPosition &&
    ch === "[" &&
    state.content[state.pos + 1] === "[" &&
    isWordStopChar(state.content[state.pos + 2])
  ) {
    skipDoubleBracket(state);
    seq.atCommandPosition = false;
    return true;
  }
  return false;
}

function stepShellSequence(state: ShellScanState, seq: SequenceState): boolean {
  if (skipEmbeddedConstruct(state, false) || skipQuotedToken(state)) {
    seq.atCommandPosition = false;
    return false;
  }
  const ch = state.content[state.pos];
  if (ch === undefined) return true;
  if (ch === "\n") {
    scanNewlineAndHeredocs(state);
    seq.atCommandPosition = true;
    return false;
  }
  if (ch === " " || ch === "\t" || ch === "\r") {
    state.pos += 1;
    return false;
  }
  if (tryConsumeShellComment(state, false) || tryHandleSpecialDelimiter(state, seq, ch)) {
    return false;
  }
  if (ch === "(" || ch === ")") {
    return handleParen(state, seq, ch);
  }
  if (ch === "{" && seq.atCommandPosition && isWordStopChar(state.content[state.pos + 1])) {
    state.pos += 1;
    return false;
  }
  if (isWordChar(ch)) {
    handleWord(state, seq);
    return false;
  }
  seq.atCommandPosition = ch === "!" && seq.atCommandPosition;
  state.pos += 1;
  return false;
}

function scanShellSequence(state: ShellScanState, stopAtCloseParen: boolean): void {
  const seq: SequenceState = {
    stopAtCloseParen,
    caseStack: [],
    parenDepth: stopAtCloseParen ? 1 : 0,
    atCommandPosition: true,
  };
  while (state.pos < state.content.length) {
    if (stepShellSequence(state, seq)) {
      return;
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
    operatorEnd: -1,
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
