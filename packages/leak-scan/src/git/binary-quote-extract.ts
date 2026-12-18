import { detectBinaryBytes, isValidUtf8Bytes } from "../shared/binary-text.ts";

export interface ExtractedCandidateLine {
  readonly lineNumber: number;
  readonly text: string;
}

const MIN_CANDIDATE_CHARS = 16;
const MIN_CANDIDATE_TOKENS = 6;
const MIN_CANDIDATE_UNITS = 16;

interface RunAccumulator {
  runStart: number;
  runStartLine: number;
  runChars: number;
  tokens: number;
  units: number;
  inWord: boolean;
}

function createRunAccumulator(): RunAccumulator {
  return {
    runStart: -1,
    runStartLine: 1,
    runChars: 0,
    tokens: 0,
    units: 0,
    inWord: false,
  };
}

function resetRun(acc: RunAccumulator): void {
  acc.runStart = -1;
  acc.runChars = 0;
  acc.tokens = 0;
  acc.units = 0;
  acc.inWord = false;
}

function isAsciiAlnum(cp: number): boolean {
  return (cp >= 0x30 && cp <= 0x39) || (cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a);
}

function isHanCodePoint(cp: number): boolean {
  return cp >= 0x4e00 && cp <= 0x9fff;
}

function isSafeSymbolOrScriptCodePoint(cp: number): boolean {
  if (cp >= 0x2000 && cp <= 0x2bff) return true;
  if (cp >= 0x3000 && cp <= 0x30ff) return true;
  if (cp >= 0xff01 && cp <= 0xff60) return true;
  if (cp >= 0xffe0 && cp <= 0xffee) return true;
  if (cp >= 0xfe00 && cp <= 0xfe0f) return true;
  return cp === 0xfeff;
}

function isSafeTextCodePoint(cp: number): boolean {
  if (cp === 0x09 || cp === 0x0a || cp === 0x0d) return true;
  if (cp >= 0x20 && cp <= 0x7e) return true;
  if (isHanCodePoint(cp)) return true;
  if (cp >= 0x00a0 && cp <= 0x024f) return true;
  return isSafeSymbolOrScriptCodePoint(cp);
}

function recordSafeCodePoint(acc: RunAccumulator, pos: number, currentLine: number, cp: number): void {
  if (acc.runStart < 0) {
    acc.runStart = pos;
    acc.runStartLine = currentLine;
  }
  acc.runChars += 1;
  if (isHanCodePoint(cp)) {
    acc.units += 1;
    acc.tokens += 1;
    acc.inWord = false;
  } else if (isAsciiAlnum(cp)) {
    if (!acc.inWord) {
      acc.units += 2;
      acc.tokens += 1;
      acc.inWord = true;
    }
  } else {
    acc.inWord = false;
  }
}

function isQualifiedRun(acc: RunAccumulator): boolean {
  return (
    acc.runStart >= 0 &&
    acc.runChars >= MIN_CANDIDATE_CHARS &&
    acc.tokens >= MIN_CANDIDATE_TOKENS &&
    acc.units >= MIN_CANDIDATE_UNITS
  );
}

function appendSegmentLines(
  rawText: string,
  startLine: number,
  seenSegments: Set<string>,
  out: ExtractedCandidateLine[],
): void {
  const cleaned = rawText.startsWith("\ufeff") ? rawText.slice(1) : rawText;
  if (cleaned.length === 0 || seenSegments.has(cleaned)) return;
  seenSegments.add(cleaned);
  const trimmed = cleaned.endsWith("\n") ? cleaned.slice(0, -1) : cleaned;
  for (const [idx, line] of trimmed.split("\n").entries()) {
    out.push({
      lineNumber: startLine + idx,
      text: line.endsWith("\r") ? line.slice(0, -1) : line,
    });
  }
}

function isContByte(byte: number): boolean {
  return (byte & 0xc0) === 0x80;
}

function decodeMultiByteUtf8(
  buf: Buffer,
  i: number,
  b0: number,
): { readonly bytes: number; readonly cp: number; readonly safe: boolean } {
  const b1 = buf[i + 1] ?? 0;
  if (b0 >= 0xc2 && b0 <= 0xdf && i + 1 < buf.length && isContByte(b1)) {
    const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
    return { bytes: 2, cp, safe: isSafeTextCodePoint(cp) };
  }
  const b2 = buf[i + 2] ?? 0;
  if (b0 >= 0xe0 && b0 <= 0xef && i + 2 < buf.length && isContByte(b1) && isContByte(b2)) {
    const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
    return { bytes: 3, cp, safe: cp >= 0x0800 && isSafeTextCodePoint(cp) };
  }
  const b3 = buf[i + 3] ?? 0;
  if (b0 >= 0xf0 && b0 <= 0xf4 && i + 3 < buf.length && isContByte(b1) && isContByte(b2) && isContByte(b3)) {
    const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
    return { bytes: 4, cp, safe: cp >= 0x10000 && cp <= 0x10ffff };
  }
  return { bytes: 1, cp: -1, safe: false };
}

function decodeUtf8Step(
  buf: Buffer,
  i: number,
): { readonly bytes: number; readonly cp: number; readonly safe: boolean } {
  const b0 = buf[i] ?? 0;
  if (b0 < 0x80) {
    return { bytes: 1, cp: b0, safe: isSafeTextCodePoint(b0) };
  }
  return decodeMultiByteUtf8(buf, i, b0);
}

function scanUtf8Candidates(
  buf: Buffer,
  seenSegments: Set<string>,
  out: ExtractedCandidateLine[],
): void {
  const acc = createRunAccumulator();
  let currentLine = 1;
  const flush = (endPos: number): void => {
    if (isQualifiedRun(acc)) {
      appendSegmentLines(
        buf.subarray(acc.runStart, endPos).toString("utf8"),
        acc.runStartLine,
        seenSegments,
        out,
      );
    }
    resetRun(acc);
  };
  for (let i = 0; i < buf.length; ) {
    const step = decodeUtf8Step(buf, i);
    if (step.safe) {
      recordSafeCodePoint(acc, i, currentLine, step.cp);
      if (step.cp === 0x0a) currentLine += 1;
    } else if (acc.runStart >= 0) {
      flush(i);
    }
    i += step.bytes;
  }
  flush(buf.length);
}

function readU16(buf: Buffer, pos: number, isBe: boolean): number {
  const a = buf[pos] ?? 0;
  const b = buf[pos + 1] ?? 0;
  return isBe ? (a << 8) | b : a | (b << 8);
}

function decodeUtf16Slice(buf: Buffer, start: number, end: number, isBe: boolean): string {
  const slice = buf.subarray(start, end);
  if (!isBe) return slice.toString("utf16le");
  const copy = Buffer.from(slice);
  copy.swap16();
  return copy.toString("utf16le");
}

function scanUtf16Candidates(
  buf: Buffer,
  isBe: boolean,
  offset: 0 | 1,
  seenSegments: Set<string>,
  out: ExtractedCandidateLine[],
): void {
  const limit = buf.length - 1;
  const acc = createRunAccumulator();
  let currentLine = 1;
  const flush = (endPos: number): void => {
    if (isQualifiedRun(acc)) {
      appendSegmentLines(decodeUtf16Slice(buf, acc.runStart, endPos, isBe), acc.runStartLine, seenSegments, out);
    }
    resetRun(acc);
  };
  for (let i = offset; i < limit; ) {
    const u16 = readU16(buf, i, isBe);
    if (isSafeTextCodePoint(u16)) {
      recordSafeCodePoint(acc, i, currentLine, u16);
      if (u16 === 0x0a) currentLine += 1;
      i += 2;
      continue;
    }
    if (u16 >= 0xd800 && u16 <= 0xdbff && i + 3 < buf.length) {
      const low = readU16(buf, i + 2, isBe);
      if (low >= 0xdc00 && low <= 0xdfff) {
        recordSafeCodePoint(acc, i, currentLine, 0x10000);
        i += 4;
        continue;
      }
    }
    if (acc.runStart >= 0) flush(i);
    i += 2;
  }
  flush(buf.length - ((buf.length - offset) % 2));
}

/**
 * Extracts plausible human-language text segments from raw git blob bytes for
 * owner-quote inspection without expanding random binary files into huge
 * multi-encoding strings.
 *
 * - Valid NUL-free UTF-8 files (e.g. `.gitattributes -diff` text) keep exact
 *   1-based line numbers via a single UTF-8 pass.
 * - Binary or non-UTF-8 blobs scan bytes directly across UTF-8 and all 4
 *   UTF-16 (LE/BE x even/odd) alignments, keeping only contiguous safe-text
 *   runs long enough to approach the owner-quote threshold.
 */
export function extractBinaryQuoteCandidateLines(
  bytes: Uint8Array,
): readonly ExtractedCandidateLine[] {
  if (bytes.length === 0) return [];
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const seenSegments = new Set<string>();
  const out: ExtractedCandidateLine[] = [];

  if (!detectBinaryBytes(buf) && isValidUtf8Bytes(buf)) {
    appendSegmentLines(buf.toString("utf8"), 1, seenSegments, out);
    return out;
  }
  scanUtf8Candidates(buf, seenSegments, out);
  if (buf.length >= MIN_CANDIDATE_CHARS * 2) {
    scanUtf16Candidates(buf, false, 0, seenSegments, out);
    scanUtf16Candidates(buf, true, 0, seenSegments, out);
    scanUtf16Candidates(buf, false, 1, seenSegments, out);
    scanUtf16Candidates(buf, true, 1, seenSegments, out);
  }
  return out;
}
