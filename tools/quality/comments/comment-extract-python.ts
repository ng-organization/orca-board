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

function skipPythonFormatExpr(content: string, start: number): number {
  let pos = start;
  let braceDepth = 1;
  while (pos < content.length && braceDepth > 0) {
    const strStart = matchStringStart(content, pos);
    if (strStart !== null) {
      pos = skipPythonString(content, strStart.quotePos, strStart.quote, strStart.isRaw, strStart.isFormat);
      continue;
    }
    const ch = content[pos];
    if (ch === "{") {
      braceDepth += 1;
    } else if (ch === "}") {
      braceDepth -= 1;
    }
    pos += 1;
  }
  return pos;
}

function advancePythonStringPos(
  content: string,
  pos: number,
  quote: string,
  isRaw: boolean,
  isFormat: boolean,
): number {
  const ch = content[pos];
  if (ch === "\\") {
    const skipEscape = !isRaw || content[pos + 1] === quote[0];
    return skipEscape ? pos + 2 : pos + 1;
  }
  if (isFormat && ch === "{") {
    return content[pos + 1] === "{" ? pos + 2 : skipPythonFormatExpr(content, pos + 1);
  }
  return pos + 1;
}

function skipPythonString(
  content: string,
  quotePos: number,
  quote: string,
  isRaw: boolean,
  isFormat: boolean,
): number {
  let pos = quotePos + quote.length;
  const isTriple = quote.length === 3;
  while (pos < content.length) {
    if (content.startsWith(quote, pos)) {
      return pos + quote.length;
    }
    if (!isTriple && content[pos] === "\n") {
      return pos;
    }
    pos = advancePythonStringPos(content, pos, quote, isRaw, isFormat);
  }
  return content.length;
}

export function extractPythonComments(content: string): readonly ExtractedComment[] {
  const lineStarts = buildLineStartOffsets(content);
  const comments: ExtractedComment[] = [];
  let pos = 0;

  const shebang = extractLeadingShebang(content, lineStarts);
  if (shebang !== null) {
    comments.push(shebang);
    pos = shebang.endOffset;
  }

  while (pos < content.length) {
    const strStart = matchStringStart(content, pos);
    if (strStart !== null) {
      pos = skipPythonString(content, strStart.quotePos, strStart.quote, strStart.isRaw, strStart.isFormat);
      continue;
    }
    if (content[pos] === "#") {
      const end = scanLineEnd(content, pos);
      comments.push(makeExtractedComment(content, lineStarts, pos, end));
      pos = end;
      continue;
    }
    pos += 1;
  }

  return comments;
}
