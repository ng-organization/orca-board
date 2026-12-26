import { extname } from "node:path";
import { isGitHookFile } from "./comment-extract.ts";

export interface ShellCleanupIssue {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface ShellCommentEdit {
  readonly kind: "whole-line" | "trailing";
  readonly lineIndex: number;
  readonly hashCol: number;
}

export interface ShellCleanupResult {
  readonly ok: boolean;
  readonly issues: readonly ShellCleanupIssue[];
  readonly edits: readonly ShellCommentEdit[];
}

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
}

type ShellContext =
  | { readonly kind: "double-quote" }
  | { readonly kind: "single-quote" }
  | { readonly kind: "ansi-c-quote" }
  | { readonly kind: "cmd-sub"; parenDepth: number }
  | { readonly kind: "arith"; parenDepth: number }
  | { readonly kind: "param-exp"; braceDepth: number }
  | { readonly kind: "double-bracket"; bracketDepth: number };

interface ShellLineState {
  readonly contexts: ShellContext[];
  readonly fullScript: string;
  lineStartOffset: number;
  inBacktick: boolean;
  lineContinued: boolean;
  readonly pendingHeredocs: PendingHeredoc[];
  activeHeredoc: PendingHeredoc | null;
}

interface PrefixScanState {
  inSingleQuote: boolean;
  inDoubleQuote: boolean;
  inAnsiCQuote: boolean;
  inBacktick: boolean;
  parenDepth: number;
  bracketDepth: number;
  braceDepth: number;
  inDoubleBracket: boolean;
  inComment: boolean;
  escaped: boolean;
  lastCharEscaped: boolean;
}

const WHOLE_LINE_COMMENT_RE = /^[ \t]*#/u;
const LEADING_WS_RE = /^[ \t]*/u;
const DOUBLE_BRACKET_TEST_OP_RE = /\s(?:=~|==|!=|=)\s/u;
const WORD_BOUNDARY_BEFORE_HASH = new Set([" ", "\t", ";", "&", "|", "("]);

export function isShellFile(filePath: string): boolean {
  return isGitHookFile(filePath) || extname(filePath).toLowerCase() === ".sh";
}

function createInitialShellState(fullScript: string): ShellLineState {
  return {
    contexts: [],
    fullScript,
    lineStartOffset: 0,
    inBacktick: false,
    lineContinued: false,
    pendingHeredocs: [],
    activeHeredoc: null,
  };
}

function topContext(state: ShellLineState): ShellContext | undefined {
  return state.contexts[state.contexts.length - 1];
}

function hasQuoteContext(state: ShellLineState): boolean {
  return (
    state.inBacktick ||
    state.contexts.some(
      (ctx) =>
        ctx.kind === "single-quote" ||
        ctx.kind === "double-quote" ||
        ctx.kind === "ansi-c-quote",
    )
  );
}

function hasNonCommentCompoundContext(state: ShellLineState): boolean {
  return state.contexts.some(
    (ctx) =>
      ctx.kind === "double-bracket" ||
      ctx.kind === "arith" ||
      ctx.kind === "param-exp",
  );
}

function hasOpenCompoundContext(state: ShellLineState): boolean {
  return (
    hasNonCommentCompoundContext(state) ||
    state.contexts.some((ctx) => ctx.kind === "cmd-sub")
  );
}

function splitScriptLines(content: string): readonly string[] {
  return content.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

function isPrecedingCharEscaped(line: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && line[i] === "\\"; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function isCommentStartAt(line: string, pos: number): boolean {
  if (pos === 0) {
    return true;
  }
  const prev = line[pos - 1];
  if (prev === undefined || !WORD_BOUNDARY_BEFORE_HASH.has(prev)) {
    return false;
  }
  return !isPrecedingCharEscaped(line, pos - 1);
}

function isDoubleBracketOpen(line: string, pos: number): boolean {
  if (line[pos] !== "[" || line[pos + 1] !== "[") {
    return false;
  }
  const prev = pos === 0 ? undefined : line[pos - 1];
  const prevOk = prev === undefined || /[\s;&|({]/u.test(prev);
  const next = line[pos + 2];
  const nextOk = next === undefined || /[\s\r]/u.test(next);
  return prevOk && nextOk;
}

function isStandaloneArithOpen(line: string, pos: number): boolean {
  if (line[pos] !== "(" || line[pos + 1] !== "(") {
    return false;
  }
  const prev = pos === 0 ? undefined : line[pos - 1];
  return prev === undefined || /[\s;&|{]/u.test(prev);
}

function readQuotedHeredocDelimiter(
  line: string,
  start: number,
  close: "'" | '"',
): { readonly text: string; readonly nextPos: number } {
  let pos = start + 1;
  let text = "";
  while (pos < line.length && line[pos] !== close) {
    if (close === '"' && line[pos] === "\\" && pos + 1 < line.length) {
      pos += 1;
    }
    text += line[pos] ?? "";
    pos += 1;
  }
  return { text, nextPos: line[pos] === close ? pos + 1 : pos };
}

function readHeredocToken(
  line: string,
  start: number,
): { readonly delimiter: string; readonly nextPos: number } {
  let pos = start;
  let delimiter = "";
  while (pos < line.length) {
    const ch = line[pos];
    if (ch === undefined || /[\s;&|()<>]/u.test(ch)) {
      break;
    }
    if (ch === "'" || ch === '"') {
      const part = readQuotedHeredocDelimiter(line, pos, ch);
      delimiter += part.text;
      pos = part.nextPos;
      continue;
    }
    if (ch === "\\" && pos + 1 < line.length) {
      delimiter += line[pos + 1] ?? "";
      pos += 2;
      continue;
    }
    delimiter += ch;
    pos += 1;
  }
  return { delimiter, nextPos: pos };
}

function tryReadHeredocOperator(
  line: string,
  pos: number,
  pending: PendingHeredoc[],
): number | null {
  if (line[pos] !== "<" || line[pos + 1] !== "<") {
    return null;
  }
  if (line[pos + 2] === "<") {
    return pos + 3;
  }
  let cursor = pos + 2;
  const stripTabs = line[cursor] === "-";
  if (stripTabs) {
    cursor += 1;
  }
  while (line[cursor] === " " || line[cursor] === "\t") {
    cursor += 1;
  }
  const parsed = readHeredocToken(line, cursor);
  if (parsed.delimiter.length === 0) {
    return null;
  }
  pending.push({ delimiter: parsed.delimiter, stripTabs });
  return parsed.nextPos;
}

function skipArithSingleQuoted(script: string, start: number): number {
  let pos = start + 1;
  while (pos < script.length && script[pos] !== "'") {
    pos += 1;
  }
  return pos < script.length ? pos + 1 : script.length;
}

function skipArithAnsiCQuoted(script: string, start: number): number {
  let pos = start + 2;
  while (pos < script.length) {
    if (script[pos] === "\\") {
      pos += 2;
      continue;
    }
    if (script[pos] === "'") {
      return pos + 1;
    }
    pos += 1;
  }
  return script.length;
}

function skipArithDoubleQuoted(script: string, start: number): number {
  let pos = start + 1;
  while (pos < script.length) {
    const embedded = skipArithEmbedded(script, pos, true);
    if (embedded !== null) {
      pos = embedded;
      continue;
    }
    if (script[pos] === '"') {
      return pos + 1;
    }
    pos += 1;
  }
  return script.length;
}

function skipArithBacktick(script: string, start: number): number {
  let pos = start + 1;
  while (pos < script.length) {
    const ch = script[pos];
    if (ch === "\\") {
      pos += 2;
      continue;
    }
    if (ch === "`") {
      return pos + 1;
    }
    if (ch === "'") {
      pos = skipArithSingleQuoted(script, pos);
      continue;
    }
    if (ch === '"') {
      pos = skipArithDoubleQuoted(script, pos);
      continue;
    }
    const embedded = skipArithEmbedded(script, pos, false);
    if (embedded !== null) {
      pos = embedded;
      continue;
    }
    pos += 1;
  }
  return script.length;
}

function skipArithAtom(script: string, pos: number): number | null {
  const embedded = skipArithEmbedded(script, pos, false);
  if (embedded !== null) return embedded;
  const ch = script[pos];
  if (ch === "'") return skipArithSingleQuoted(script, pos);
  if (ch === '"') return skipArithDoubleQuoted(script, pos);
  return null;
}

function skipArithDelimited(
  script: string,
  start: number,
  openChar: "{" | "(",
  closeChar: "}" | ")",
): number {
  let pos = start + 2;
  let depth = 1;
  while (pos < script.length && depth > 0) {
    const atomEnd = skipArithAtom(script, pos);
    if (atomEnd !== null) {
      pos = atomEnd;
      continue;
    }
    const ch = script[pos];
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) depth -= 1;
    pos += 1;
  }
  return pos;
}

function skipArithParamExp(script: string, start: number): number {
  return skipArithDelimited(script, start, "{", "}");
}

function skipArithCmdSub(script: string, start: number): number {
  if (script[start + 2] === "(") {
    const arithEnd = findConfirmedArithmeticEnd(script, start, true);
    if (arithEnd !== null) {
      return arithEnd;
    }
  }
  return skipArithDelimited(script, start, "(", ")");
}

function skipArithEmbedded(script: string, pos: number, inDoubleQuotes: boolean): number | null {
  const ch = script[pos];
  if (ch === "\\") {
    return pos + 2;
  }
  if (ch === "`") {
    return skipArithBacktick(script, pos);
  }
  if (ch === "$") {
    const next = script[pos + 1];
    if (next === "{") return skipArithParamExp(script, pos);
    if (next === "(") return skipArithCmdSub(script, pos);
    if (!inDoubleQuotes && next === "'") return skipArithAnsiCQuoted(script, pos);
  }
  return null;
}

function findConfirmedArithmeticEnd(
  script: string,
  startOffset: number,
  isDollar: boolean,
): number | null {
  let pos = startOffset + (isDollar ? 3 : 2);
  let depth = 2;
  while (pos < script.length && depth > 0) {
    const atomEnd = skipArithAtom(script, pos);
    if (atomEnd !== null) {
      pos = atomEnd;
      continue;
    }
    const ch = script[pos];
    pos += 1;
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      if (depth === 2) {
        return script[pos] === ")" ? pos + 1 : null;
      }
      depth -= 1;
    }
  }
  return null;
}

function tryOpenDollarConstruct(state: ShellLineState, line: string, pos: number): number | null {
  if (line[pos] !== "$") {
    return null;
  }
  const next = line[pos + 1];
  if (next === "(" && line[pos + 2] === "(") {
    if (findConfirmedArithmeticEnd(state.fullScript, state.lineStartOffset + pos, true) !== null) {
      state.contexts.push({ kind: "arith", parenDepth: 0 });
      return pos + 3;
    }
    state.contexts.push({ kind: "cmd-sub", parenDepth: 1 });
    return pos + 2;
  }
  if (next === "(") {
    state.contexts.push({ kind: "cmd-sub", parenDepth: 1 });
    return pos + 2;
  }
  if (next === "{") {
    state.contexts.push({ kind: "param-exp", braceDepth: 1 });
    return pos + 2;
  }
  return null;
}

function advanceSingleOrAnsiQuote(
  state: ShellLineState,
  ctx: { readonly kind: "single-quote" | "ansi-c-quote" },
  line: string,
  pos: number,
): number {
  const ch = line[pos];
  if (ctx.kind === "single-quote") {
    if (ch === "'") state.contexts.pop();
    return pos + 1;
  }
  if (ch === "\\") return pos + 2;
  if (ch === "'") state.contexts.pop();
  return pos + 1;
}

function advanceDoubleQuoteChar(state: ShellLineState, line: string, pos: number): number {
  const ch = line[pos];
  if (ch === "\\") return pos + 2;
  const dollarNext = tryOpenDollarConstruct(state, line, pos);
  if (dollarNext !== null) return dollarNext;
  if (ch === '"') state.contexts.pop();
  return pos + 1;
}

function tryAdvanceCommonShellAtom(
  state: ShellLineState,
  line: string,
  pos: number,
  options: { readonly allowDollar: boolean; readonly allowBacktick: boolean },
): number | null {
  const ch = line[pos];
  if (ch === "\\") return pos + 2;
  if (ch === "$" && line[pos + 1] === "'") {
    state.contexts.push({ kind: "ansi-c-quote" });
    return pos + 2;
  }
  if (options.allowDollar) {
    const dollarNext = tryOpenDollarConstruct(state, line, pos);
    if (dollarNext !== null) return dollarNext;
  }
  if (ch === "'") {
    state.contexts.push({ kind: "single-quote" });
    return pos + 1;
  }
  if (ch === '"') {
    state.contexts.push({ kind: "double-quote" });
    return pos + 1;
  }
  if (options.allowBacktick && ch === "`") {
    state.inBacktick = !state.inBacktick;
    return pos + 1;
  }
  return null;
}

function advanceArithChar(
  state: ShellLineState,
  ctx: { readonly kind: "arith"; parenDepth: number },
  line: string,
  pos: number,
): number {
  const commonNext = tryAdvanceCommonShellAtom(state, line, pos, {
    allowDollar: false,
    allowBacktick: false,
  });
  if (commonNext !== null) return commonNext;
  const ch = line[pos];
  if (ch === "(") {
    ctx.parenDepth += 1;
    return pos + 1;
  }
  if (ch === ")") {
    if (ctx.parenDepth === 0 && line[pos + 1] === ")") {
      state.contexts.pop();
      return pos + 2;
    }
    ctx.parenDepth = Math.max(0, ctx.parenDepth - 1);
  }
  return pos + 1;
}

function advanceDoubleBracketChar(
  state: ShellLineState,
  ctx: { readonly kind: "double-bracket"; bracketDepth: number },
  line: string,
  pos: number,
): number {
  const ch = line[pos];
  if (ch === "[") {
    ctx.bracketDepth += 1;
    return pos + 1;
  }
  if (ch === "]") {
    if (ctx.bracketDepth > 0) {
      ctx.bracketDepth -= 1;
      return pos + 1;
    }
    if (line[pos + 1] === "]") {
      state.contexts.pop();
      return pos + 2;
    }
  }
  return pos + 1;
}

function advanceParamExpChar(
  state: ShellLineState,
  ctx: { readonly kind: "param-exp"; braceDepth: number },
  line: string,
  pos: number,
): number {
  const ch = line[pos];
  if (ch === "{") {
    ctx.braceDepth += 1;
  } else if (ch === "}") {
    ctx.braceDepth -= 1;
    if (ctx.braceDepth === 0) {
      state.contexts.pop();
    }
  }
  return pos + 1;
}

function advanceCmdSubParen(
  state: ShellLineState,
  ctx: { readonly kind: "cmd-sub"; parenDepth: number },
  ch: string | undefined,
): boolean {
  if (ch === "(") {
    ctx.parenDepth += 1;
    return true;
  }
  if (ch === ")") {
    ctx.parenDepth -= 1;
    if (ctx.parenDepth === 0) state.contexts.pop();
    return true;
  }
  return false;
}

function advanceTopOrCmdSubChar(
  state: ShellLineState,
  ctx: { readonly kind: "cmd-sub"; parenDepth: number } | undefined,
  line: string,
  pos: number,
): number {
  const commonNext = tryAdvanceCommonShellAtom(state, line, pos, {
    allowDollar: true,
    allowBacktick: true,
  });
  if (commonNext !== null) return commonNext;
  const ch = line[pos];
  if (
    isStandaloneArithOpen(line, pos) &&
    findConfirmedArithmeticEnd(state.fullScript, state.lineStartOffset + pos, false) !== null
  ) {
    state.contexts.push({ kind: "arith", parenDepth: 0 });
    return pos + 2;
  }
  if (ctx?.kind === "cmd-sub" && advanceCmdSubParen(state, ctx, ch)) {
    return pos + 1;
  }
  if (isDoubleBracketOpen(line, pos)) {
    state.contexts.push({ kind: "double-bracket", bracketDepth: 0 });
    return pos + 2;
  }
  if (ch === "#" && isCommentStartAt(line, pos)) {
    return line.length;
  }
  const heredocNext = tryReadHeredocOperator(line, pos, state.pendingHeredocs);
  return heredocNext ?? pos + 1;
}

function advanceShellChar(state: ShellLineState, line: string, pos: number): number {
  const ctx = topContext(state);
  if (ctx?.kind === "single-quote" || ctx?.kind === "ansi-c-quote") {
    return advanceSingleOrAnsiQuote(state, ctx, line, pos);
  }
  if (ctx?.kind === "double-quote") {
    return advanceDoubleQuoteChar(state, line, pos);
  }
  if (ctx?.kind === "arith") {
    return advanceArithChar(state, ctx, line, pos);
  }
  if (ctx?.kind === "double-bracket" || ctx?.kind === "param-exp") {
    const commonNext = tryAdvanceCommonShellAtom(state, line, pos, {
      allowDollar: true,
      allowBacktick: true,
    });
    if (commonNext !== null) return commonNext;
    return ctx.kind === "double-bracket"
      ? advanceDoubleBracketChar(state, ctx, line, pos)
      : advanceParamExpChar(state, ctx, line, pos);
  }
  return advanceTopOrCmdSubChar(state, ctx, line, pos);
}

function advanceShellLineState(state: ShellLineState, line: string): void {
  if (state.activeHeredoc !== null) {
    const candidate = state.activeHeredoc.stripTabs ? line.replace(/^\t+/u, "") : line;
    if (candidate === state.activeHeredoc.delimiter) {
      state.activeHeredoc = state.pendingHeredocs.shift() ?? null;
    }
    return;
  }

  let continued = false;
  let pos = 0;
  while (pos < line.length) {
    const ctx = topContext(state);
    if (ctx?.kind !== "single-quote" && line[pos] === "\\" && pos + 1 >= line.length) {
      continued = true;
    }
    pos = advanceShellChar(state, line, pos);
  }
  state.lineContinued = continued;
  if (!continued && state.pendingHeredocs.length > 0) {
    state.activeHeredoc = state.pendingHeredocs.shift() ?? null;
  }
}

function validateWholeLineDeletion(
  state: ShellLineState,
  line: string,
  lineIndex: number,
  filePath: string,
  lineNumber: number,
): ShellCleanupIssue | null {
  if (state.activeHeredoc !== null) {
    return {
      file: filePath,
      line: lineNumber,
      message: "shell 严格核对失败：不能删除 here-doc 正文内的整行。",
    };
  }
  if (hasQuoteContext(state)) {
    return {
      file: filePath,
      line: lineNumber,
      message: "shell 严格核对失败：不能删除跨行引号内的整行。",
    };
  }
  if (hasNonCommentCompoundContext(state)) {
    return {
      file: filePath,
      line: lineNumber,
      message: "shell 严格核对失败：不能删除跨行 [[...]]、((...)) 或 ${...} 内的整行。",
    };
  }
  if (state.lineContinued) {
    return {
      file: filePath,
      line: lineNumber,
      message: "shell 严格核对失败：不能删除反斜杠续行中的整行。",
    };
  }
  if (lineIndex === 0 && line.startsWith("#!")) {
    return {
      file: filePath,
      line: lineNumber,
      message: "shell 严格核对失败：不能删除脚本首行 shebang。",
    };
  }
  if (!WHOLE_LINE_COMMENT_RE.test(line)) {
    return {
      file: filePath,
      line: lineNumber,
      message: "shell 严格核对失败：删掉的整行不是以 # 开头的注释行。",
    };
  }
  return null;
}

function matchTrailingCommentRemoval(
  oldLine: string,
  newLine: string,
): number | null {
  if (newLine.trim().length === 0 || !oldLine.startsWith(newLine)) {
    return null;
  }
  const removed = oldLine.slice(newLine.length);
  const wsLen = LEADING_WS_RE.exec(removed)?.[0].length ?? 0;
  const hashCol = newLine.length + wsLen;
  if (oldLine[hashCol] !== "#") {
    return null;
  }
  return hashCol;
}

function stepQuotedPrefixChar(scan: PrefixScanState, ch: string): void {
  if (scan.inSingleQuote) {
    if (ch === "'") {
      scan.inSingleQuote = false;
    }
    return;
  }
  if (ch === "\\") {
    scan.escaped = true;
    return;
  }
  if (scan.inAnsiCQuote && ch === "'") {
    scan.inAnsiCQuote = false;
    return;
  }
  if (scan.inDoubleQuote && ch === '"') {
    scan.inDoubleQuote = false;
  }
}

function updatePrefixDepth(scan: PrefixScanState, ch: string): void {
  if (ch === "(") scan.parenDepth += 1;
  else if (ch === ")") scan.parenDepth = Math.max(0, scan.parenDepth - 1);
  else if (ch === "[") scan.bracketDepth += 1;
  else if (ch === "]") scan.bracketDepth = Math.max(0, scan.bracketDepth - 1);
  else if (ch === "{") scan.braceDepth += 1;
  else if (ch === "}") scan.braceDepth = Math.max(0, scan.braceDepth - 1);
}

function tryStepPrefixQuoteOrEscape(
  scan: PrefixScanState,
  prefix: string,
  pos: number,
): number | null {
  const ch = prefix[pos] ?? "";
  if (ch === "\\") {
    scan.escaped = true;
    return pos + 1;
  }
  if (ch === "$" && prefix[pos + 1] === "'") {
    scan.inAnsiCQuote = true;
    return pos + 2;
  }
  if (ch === "'") {
    scan.inSingleQuote = true;
    return pos + 1;
  }
  if (ch === '"') {
    scan.inDoubleQuote = true;
    return pos + 1;
  }
  if (ch === "`") {
    scan.inBacktick = !scan.inBacktick;
    return pos + 1;
  }
  return null;
}

function stepDoubleBracketPrefixChar(
  scan: PrefixScanState,
  prefix: string,
  pos: number,
): number {
  const ch = prefix[pos] ?? "";
  if (ch === "[") {
    scan.bracketDepth += 1;
    return pos + 1;
  }
  if (ch === "]") {
    if (scan.bracketDepth > 0) {
      scan.bracketDepth -= 1;
      return pos + 1;
    }
    if (prefix[pos + 1] === "]") {
      scan.inDoubleBracket = false;
      return pos + 2;
    }
  }
  return pos + 1;
}

function isPrefixTopLevelComment(
  scan: PrefixScanState,
  prefix: string,
  pos: number,
  charEscaped: boolean,
): boolean {
  return (
    prefix[pos] === "#" &&
    !charEscaped &&
    !scan.inBacktick &&
    scan.parenDepth === 0 &&
    scan.bracketDepth === 0 &&
    scan.braceDepth === 0 &&
    isCommentStartAt(prefix, pos)
  );
}

function stepTopLevelPrefixChar(
  scan: PrefixScanState,
  prefix: string,
  pos: number,
  charEscaped: boolean,
): number {
  const quoteNext = tryStepPrefixQuoteOrEscape(scan, prefix, pos);
  if (quoteNext !== null) return quoteNext;
  if (scan.inDoubleBracket) return stepDoubleBracketPrefixChar(scan, prefix, pos);
  if (isDoubleBracketOpen(prefix, pos)) {
    scan.inDoubleBracket = true;
    return pos + 2;
  }
  if (isPrefixTopLevelComment(scan, prefix, pos, charEscaped)) {
    scan.inComment = true;
    return prefix.length;
  }
  updatePrefixDepth(scan, prefix[pos] ?? "");
  return pos + 1;
}

function checkPrefixAmbiguity(prefix: string): string | null {
  if (prefix.includes("$'")) {
    return "shell 严格核对失败：$'...' 引号边界存在歧义，拒绝删除行尾 # 内容。";
  }
  if (prefix.includes("((") || prefix.includes("))")) {
    return "shell 严格核对失败：((...)) 边界存在歧义，拒绝删除行尾 # 内容。";
  }
  if (prefix.includes("`")) {
    return "shell 严格核对失败：反引号命令替换边界存在歧义，拒绝删除行尾 # 内容。";
  }
  if (prefix.includes("[[") && DOUBLE_BRACKET_TEST_OP_RE.test(prefix)) {
    return "shell 严格核对失败：[[ ... =~ / == / != / = ... ]] 边界存在歧义，拒绝删除行尾 # 内容。";
  }
  return null;
}

function isPrefixBoundaryClosed(scan: PrefixScanState): boolean {
  return (
    !scan.escaped &&
    !scan.lastCharEscaped &&
    !scan.inComment &&
    !scan.inSingleQuote &&
    !scan.inDoubleQuote &&
    !scan.inAnsiCQuote &&
    !scan.inBacktick &&
    !scan.inDoubleBracket &&
    scan.parenDepth === 0 &&
    scan.bracketDepth === 0 &&
    scan.braceDepth === 0
  );
}

function scanTrailingHashPrefix(prefix: string): PrefixScanState {
  const scan: PrefixScanState = {
    inSingleQuote: false,
    inDoubleQuote: false,
    inAnsiCQuote: false,
    inBacktick: false,
    parenDepth: 0,
    bracketDepth: 0,
    braceDepth: 0,
    inDoubleBracket: false,
    inComment: false,
    escaped: false,
    lastCharEscaped: false,
  };
  let pos = 0;
  while (pos < prefix.length) {
    const charEscaped = scan.escaped;
    scan.lastCharEscaped = charEscaped;
    if (scan.escaped) {
      scan.escaped = false;
      pos += 1;
      continue;
    }
    const ch = prefix[pos] ?? "";
    if (scan.inSingleQuote || scan.inDoubleQuote || scan.inAnsiCQuote) {
      stepQuotedPrefixChar(scan, ch);
      pos += 1;
      continue;
    }
    pos = stepTopLevelPrefixChar(scan, prefix, pos, charEscaped);
  }
  return scan;
}

function validateTrailingCommentDeletion(
  state: ShellLineState,
  oldLine: string,
  newLine: string,
  hashCol: number,
  filePath: string,
  lineNumber: number,
): ShellCleanupIssue | null {
  if (
    state.activeHeredoc !== null ||
    hasQuoteContext(state) ||
    hasOpenCompoundContext(state) ||
    state.lineContinued
  ) {
    return {
      file: filePath,
      line: lineNumber,
      message: "shell 严格核对失败：不能在 here-doc、跨行引号、复合表达式或续行中删除行尾 # 内容。",
    };
  }
  const prefix = oldLine.slice(0, hashCol);
  const ambiguity = checkPrefixAmbiguity(prefix);
  if (ambiguity !== null) {
    return { file: filePath, line: lineNumber, message: ambiguity };
  }
  if (hashCol <= newLine.length) {
    return {
      file: filePath,
      line: lineNumber,
      message: "shell 严格核对失败：行尾 # 前缺少空白分隔，拒绝删除。",
    };
  }
  const scan = scanTrailingHashPrefix(prefix);
  if (scan.inComment) {
    return {
      file: filePath,
      line: lineNumber,
      message: "shell 严格核对失败：不能截断或改写已处于 # 注释内的保留文本。",
    };
  }
  if (scan.escaped || scan.lastCharEscaped) {
    return {
      file: filePath,
      line: lineNumber,
      message: "shell 严格核对失败：行尾 # 前的分隔空白或字符被反斜杠转义，# 不是注释起点。",
    };
  }
  if (!isPrefixBoundaryClosed(scan)) {
    return {
      file: filePath,
      line: lineNumber,
      message: "shell 严格核对失败：行尾 # 处于引号、正则或括弧边界之内，拒绝删除。",
    };
  }
  return null;
}

function checkExtraNewLine(
  filePath: string,
  newLineIndex: number,
  baseLineNumber: number,
  newLine: string,
): ShellCleanupIssue {
  return {
    file: filePath,
    line: baseLineNumber + newLineIndex,
    message: `shell 严格核对失败：出现非预期的新增或改动行「${newLine}」。`,
  };
}

function handleTrailingOrWholeDeletion(
  state: ShellLineState,
  oldLine: string,
  newLine: string | undefined,
  oldIdx: number,
  filePath: string,
  lineNumber: number,
  issues: ShellCleanupIssue[],
  edits: ShellCommentEdit[],
): boolean {
  const hashCol = newLine !== undefined ? matchTrailingCommentRemoval(oldLine, newLine) : null;
  if (hashCol !== null && newLine !== undefined) {
    const issue = validateTrailingCommentDeletion(
      state,
      oldLine,
      newLine,
      hashCol,
      filePath,
      lineNumber,
    );
    if (issue !== null) {
      issues.push(issue);
    } else {
      edits.push({ kind: "trailing", lineIndex: oldIdx, hashCol });
    }
    return true;
  }
  const wholeIssue = validateWholeLineDeletion(state, oldLine, oldIdx, filePath, lineNumber);
  if (wholeIssue !== null) {
    issues.push(wholeIssue);
  } else {
    edits.push({ kind: "whole-line", lineIndex: oldIdx, hashCol: -1 });
  }
  return false;
}

export function validateShellCommentCleanup(options: {
  readonly filePath: string;
  readonly oldContent: string;
  readonly newContent: string;
  readonly baseLineNumber?: number;
}): ShellCleanupResult {
  const baseLineNumber = options.baseLineNumber ?? 1;
  const oldLines = splitScriptLines(options.oldContent);
  const newLines = splitScriptLines(options.newContent);
  const fullScript = oldLines.join("\n");
  const lineStarts: number[] = [];
  let scriptOffset = 0;
  for (const oldLine of oldLines) {
    lineStarts.push(scriptOffset);
    scriptOffset += oldLine.length + 1;
  }
  const state = createInitialShellState(fullScript);
  const issues: ShellCleanupIssue[] = [];
  const edits: ShellCommentEdit[] = [];

  let oldIdx = 0;
  let newIdx = 0;
  while (oldIdx < oldLines.length) {
    const oldLine = oldLines[oldIdx] ?? "";
    const newLine = newLines[newIdx];
    const lineNumber = baseLineNumber + oldIdx;
    state.lineStartOffset = lineStarts[oldIdx] ?? 0;

    if (newLine !== undefined && oldLine === newLine) {
      newIdx += 1;
    } else if (
      handleTrailingOrWholeDeletion(
        state,
        oldLine,
        newLine,
        oldIdx,
        options.filePath,
        lineNumber,
        issues,
        edits,
      )
    ) {
      newIdx += 1;
    }
    advanceShellLineState(state, oldLine);
    oldIdx += 1;
  }

  if (newIdx < newLines.length) {
    issues.push(
      checkExtraNewLine(options.filePath, newIdx, baseLineNumber, newLines[newIdx] ?? ""),
    );
  }

  return {
    ok: issues.length === 0,
    issues,
    edits,
  };
}
