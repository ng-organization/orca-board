import type { ExtractedComment } from "./comment-types.ts";
import {
  buildLineStartOffsets,
  extractLeadingShebang,
  makeExtractedComment,
  scanLineEnd,
} from "./comment-extract-shared.ts";

const VALID_PREFIXES = new Set([
  "r",
  "u",
  "b",
  "f",
  "rb",
  "br",
  "rf",
  "fr",
]);

interface PythonScanState {
  readonly content: string;
  readonly lineStarts: readonly number[];
  readonly comments: ExtractedComment[];
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/u.test(ch);
}

function matchStringStart(
  content: string,
  pos: number,
): { readonly quotePos: number; readonly quote: string; readonly isRaw: boolean; readonly isFormat: boolean } | null {
  const ch = content[pos];
  if (ch === "'" || ch === '"') {
    const triple = content.slice(pos, pos + 3);
    const quote = triple === "'''" || triple === '"""' ? triple : ch;
    return { quotePos: pos, quote, isRaw: false, isFormat: false };
  }
  if (isIdentChar(content[pos - 1])) {
    return null;
  }
  for (const len of [2, 1] as const) {
    const prefix = content.slice(pos, pos + len).toLowerCase();
    if (!VALID_PREFIXES.has(prefix)) continue;
    const quotePos = pos + len;
    const qch = content[quotePos];
    if (qch !== "'" && qch !== '"') continue;
    const triple = content.slice(quotePos, quotePos + 3);
    const quote = triple === "'''" || triple === '"""' ? triple : qch;
    return {
      quotePos,
      quote,
      isRaw: prefix.includes("r"),
      isFormat: prefix.includes("f"),
    };
  }
  return null;
}

function consumePythonComment(state: PythonScanState, pos: number): number {
  const end = scanLineEnd(state.content, pos);
  state.comments.push(makeExtractedComment(state.content, state.lineStarts, pos, end));
  return end;
}

interface FormatExprDepths {
  brace: number;
  paren: number;
  bracket: number;
  inFormatSpec: boolean;
}

function updateFormatExprDepths(depths: FormatExprDepths, ch: string | undefined): void {
  if (ch === "(") depths.paren += 1;
  else if (ch === ")" && depths.paren > 0) depths.paren -= 1;
  else if (ch === "[") depths.bracket += 1;
  else if (ch === "]" && depths.bracket > 0) depths.bracket -= 1;
  else if (ch === "{") depths.brace += 1;
  else if (ch === "}") depths.brace -= 1;
  else if (ch === ":" && depths.brace === 1 && depths.paren === 0 && depths.bracket === 0) {
    depths.inFormatSpec = true;
  }
}

function skipPythonFormatExpr(state: PythonScanState, start: number): number {
  const { content } = state;
  let pos = start;
  const depths: FormatExprDepths = {
    brace: 1,
    paren: 0,
    bracket: 0,
    inFormatSpec: false,
  };

  while (pos < content.length && depths.brace > 0) {
    const ch = content[pos];
    if (depths.inFormatSpec) {
      if (ch === "}") return pos + 1;
      pos = ch === "{" ? skipPythonFormatExpr(state, pos + 1) : pos + 1;
      continue;
    }
    const strStart = matchStringStart(content, pos);
    if (strStart !== null) {
      pos = skipPythonString(state, strStart.quotePos, strStart.quote, strStart.isRaw, strStart.isFormat);
      continue;
    }
    if (ch === "#") {
      pos = consumePythonComment(state, pos);
      continue;
    }
    updateFormatExprDepths(depths, ch);
    pos += 1;
  }
  return pos;
}

function advancePythonStringPos(
  state: PythonScanState,
  pos: number,
  isRaw: boolean,
  isFormat: boolean,
): number {
  const { content } = state;
  const ch = content[pos];
  if (ch === "\\") {
    return isRaw && isFormat && content[pos + 1] === "{" ? pos + 1 : pos + 2;
  }
  if (isFormat && ch === "{") {
    return content[pos + 1] === "{" ? pos + 2 : skipPythonFormatExpr(state, pos + 1);
  }
  return pos + 1;
}

function skipPythonString(
  state: PythonScanState,
  quotePos: number,
  quote: string,
  isRaw: boolean,
  isFormat: boolean,
): number {
  const { content } = state;
  let pos = quotePos + quote.length;
  const isTriple = quote.length === 3;
  while (pos < content.length) {
    if (content.startsWith(quote, pos)) {
      return pos + quote.length;
    }
    if (!isTriple && content[pos] === "\n") {
      return pos;
    }
    pos = advancePythonStringPos(state, pos, isRaw, isFormat);
  }
  return content.length;
}

export function extractPythonComments(content: string): readonly ExtractedComment[] {
  const lineStarts = buildLineStartOffsets(content);
  const state: PythonScanState = {
    content,
    lineStarts,
    comments: [],
  };
  let pos = 0;

  const shebang = extractLeadingShebang(content, lineStarts);
  if (shebang !== null) {
    state.comments.push(shebang);
    pos = shebang.endOffset;
  }

  while (pos < content.length) {
    const strStart = matchStringStart(content, pos);
    if (strStart !== null) {
      pos = skipPythonString(state, strStart.quotePos, strStart.quote, strStart.isRaw, strStart.isFormat);
      continue;
    }
    if (content[pos] === "#") {
      pos = consumePythonComment(state, pos);
      continue;
    }
    pos += 1;
  }

  return state.comments;
}
