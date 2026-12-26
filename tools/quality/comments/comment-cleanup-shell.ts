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

interface ShellLineState {
  inSingleQuote: boolean;
  inDoubleQuote: boolean;
  inAnsiCQuote: boolean;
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
  escaped: boolean;
}

const WHOLE_LINE_COMMENT_RE = /^[ \t]*#/u;
const LEADING_WS_RE = /^[ \t]*/u;
const DOUBLE_BRACKET_TEST_OP_RE = /\s(?:=~|==|!=)\s/u;
const WORD_BOUNDARY_BEFORE_HASH = new Set([" ", "\t", ";", "&", "|", "("]);

export function isShellFile(filePath: string): boolean {
  return isGitHookFile(filePath) || extname(filePath).toLowerCase() === ".sh";
}

function createInitialShellState(): ShellLineState {
  return {
    inSingleQuote: false,
    inDoubleQuote: false,
    inAnsiCQuote: false,
    inBacktick: false,
    lineContinued: false,
    pendingHeredocs: [],
    activeHeredoc: null,
  };
}

function splitScriptLines(content: string): readonly string[] {
  return content.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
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

function advanceQuotedChar(state: ShellLineState, line: string, pos: number): number {
  const ch = line[pos];
  if (state.inSingleQuote) {
    if (ch === "'") {
      state.inSingleQuote = false;
    }
    return pos + 1;
  }
  if (state.inAnsiCQuote) {
    if (ch === "\\") {
      return pos + 2;
    }
    if (ch === "'") {
      state.inAnsiCQuote = false;
    }
    return pos + 1;
  }
  if (ch === "\\") {
    if (pos + 1 >= line.length) {
      state.lineContinued = true;
    }
    return pos + 2;
  }
  if (ch === '"') {
    state.inDoubleQuote = false;
  }
  return pos + 1;
}

function isCommentStartAt(line: string, pos: number): boolean {
  if (pos === 0) {
    return true;
  }
  const prev = line[pos - 1];
  return prev !== undefined && WORD_BOUNDARY_BEFORE_HASH.has(prev);
}

function advanceTopLevelChar(state: ShellLineState, line: string, pos: number): number {
  const ch = line[pos];
  if (ch === "\\") {
    if (pos + 1 >= line.length) {
      state.lineContinued = true;
    }
    return pos + 2;
  }
  if (ch === "$" && line[pos + 1] === "'") {
    state.inAnsiCQuote = true;
    return pos + 2;
  }
  if (ch === "'") {
    state.inSingleQuote = true;
    return pos + 1;
  }
  if (ch === '"') {
    state.inDoubleQuote = true;
    return pos + 1;
  }
  if (ch === "`") {
    state.inBacktick = !state.inBacktick;
    return pos + 1;
  }
  if (ch === "#" && isCommentStartAt(line, pos)) {
    return line.length;
  }
  const heredocNext = tryReadHeredocOperator(line, pos, state.pendingHeredocs);
  if (heredocNext !== null) {
    return heredocNext;
  }
  return pos + 1;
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
    const inQuoted = state.inSingleQuote || state.inDoubleQuote || state.inAnsiCQuote;
    const nextPos = inQuoted ? advanceQuotedChar(state, line, pos) : advanceTopLevelChar(state, line, pos);
    if (line[pos] === "\\" && pos + 1 >= line.length) {
      continued = true;
    }
    pos = nextPos;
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
  if (state.inSingleQuote || state.inDoubleQuote || state.inAnsiCQuote) {
    return {
      file: filePath,
      line: lineNumber,
      message: "shell 严格核对失败：不能删除跨行引号内的整行。",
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
  else if (ch === ")") scan.parenDepth -= 1;
  else if (ch === "[") scan.bracketDepth += 1;
  else if (ch === "]") scan.bracketDepth -= 1;
  else if (ch === "{") scan.braceDepth += 1;
  else if (ch === "}") scan.braceDepth -= 1;
}

function stepTopLevelPrefixChar(scan: PrefixScanState, prefix: string, pos: number): number {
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
  if (ch === "[" && prefix[pos + 1] === "[") {
    scan.inDoubleBracket = true;
    return pos + 2;
  }
  if (ch === "]" && prefix[pos + 1] === "]") {
    scan.inDoubleBracket = false;
    return pos + 2;
  }
  updatePrefixDepth(scan, ch);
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
    return "shell 严格核对失败：[[ ... =~ / == / != ... ]] 边界存在歧义，拒绝删除行尾 # 内容。";
  }
  return null;
}

function isPrefixBoundaryClosed(scan: PrefixScanState): boolean {
  return (
    !scan.escaped &&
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
    escaped: false,
  };
  let pos = 0;
  while (pos < prefix.length) {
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
    pos = stepTopLevelPrefixChar(scan, prefix, pos);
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
    state.inSingleQuote ||
    state.inDoubleQuote ||
    state.inAnsiCQuote ||
    state.inBacktick ||
    state.lineContinued
  ) {
    return {
      file: filePath,
      line: lineNumber,
      message: "shell 严格核对失败：不能在 here-doc、跨行引号或续行中删除行尾 # 内容。",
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
  const state = createInitialShellState();
  const issues: ShellCleanupIssue[] = [];
  const edits: ShellCommentEdit[] = [];

  let oldIdx = 0;
  let newIdx = 0;
  while (oldIdx < oldLines.length) {
    const oldLine = oldLines[oldIdx] ?? "";
    const newLine = newLines[newIdx];
    const lineNumber = baseLineNumber + oldIdx;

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
