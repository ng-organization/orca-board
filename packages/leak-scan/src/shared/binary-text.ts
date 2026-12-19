import type { ScanSourceLine } from "./types.ts";

export type DetectedTextEncoding =
  | "utf16le-bom"
  | "utf16be-bom"
  | "utf16le-nobom"
  | "utf16be-nobom"
  | "utf8";

const ENCODING_SAMPLE_BYTES = 4096;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const OUTBOUND_UTF16_SAMPLE_PAIRS = 2048;
const ASCII_NUL_HIGH_RATIO = 0.25;
const ASCII_NUL_LOW_RATIO = 0.05;
const MIN_PLAUSIBLE_SCORE = 0.85;
const MIN_ENDIAN_SCORE_MARGIN = 0.15;
const MAX_BAD_UNIT_RATIO = 0.02;

function toBufferView(bytes: Uint8Array): Buffer {
  return Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/**
 * Checks the entire byte buffer for any NUL (0x00) byte.
 */
export function detectBinaryBytes(bytes: Uint8Array): boolean {
  return toBufferView(bytes).includes(0);
}

/**
 * Checks whether the byte buffer is strictly valid UTF-8.
 */
export function isValidUtf8Bytes(bytes: Uint8Array): boolean {
  try {
    STRICT_UTF8_DECODER.decode(bytes);
    return true;
  } catch (err: unknown) {
    if (err instanceof TypeError) return false;
    throw err;
  }
}

function classifyNoBomUtf16(bytes: Uint8Array): DetectedTextEncoding {
  const sampleLen = Math.min(bytes.length, ENCODING_SAMPLE_BYTES);
  const pairCount = Math.floor(sampleLen / 2);
  if (pairCount === 0) return "utf8";

  let evenNuls = 0;
  let oddNuls = 0;
  for (let i = 0; i < pairCount * 2; i += 2) {
    if (bytes[i] === 0) evenNuls += 1;
    if (bytes[i + 1] === 0) oddNuls += 1;
  }
  const evenRatio = evenNuls / pairCount;
  const oddRatio = oddNuls / pairCount;
  if (oddRatio >= 0.3 && evenRatio <= 0.05) return "utf16le-nobom";
  if (evenRatio >= 0.3 && oddRatio <= 0.05) return "utf16be-nobom";
  return "utf8";
}

/**
 * Detects UTF-16LE/UTF-16BE (with or without BOM) vs UTF-8.
 */
export function detectTextEncoding(bytes: Uint8Array): DetectedTextEncoding {
  if (bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf16le-bom";
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf16be-bom";
  }
  if (bytes.length < 4 || !detectBinaryBytes(bytes)) {
    return "utf8";
  }
  return classifyNoBomUtf16(bytes);
}

function decodeUtf16LeSlice(buf: Buffer, offset: number): string {
  const sliced = buf.subarray(offset);
  const evenLen = sliced.length - (sliced.length % 2);
  if (evenLen <= 0) return "";
  return sliced.subarray(0, evenLen).toString("utf16le");
}

function decodeUtf16BeSlice(buf: Buffer, offset: number): string {
  const sliced = buf.subarray(offset);
  const evenLen = sliced.length - (sliced.length % 2);
  if (evenLen <= 0) return "";
  const copy = Buffer.from(sliced.subarray(0, evenLen));
  copy.swap16();
  return copy.toString("utf16le");
}

function stripLeadingBom(text: string): string {
  return text.startsWith("\ufeff") ? text.slice(1) : text;
}

function appendDecodedView(
  text: string,
  seenViews: Set<string>,
  formatLine: (lineNumber: number) => string,
  out: ScanSourceLine[],
): void {
  const cleaned = stripLeadingBom(text);
  if (cleaned.length === 0 || seenViews.has(cleaned)) return;
  seenViews.add(cleaned);
  const trimmed = cleaned.endsWith("\n") ? cleaned.slice(0, -1) : cleaned;
  for (const [idx, line] of trimmed.split("\n").entries()) {
    out.push({
      location: formatLine(idx + 1),
      text: line.endsWith("\r") ? line.slice(0, -1) : line,
    });
  }
}

function appendUtf16Views(
  buf: Buffer,
  seenViews: Set<string>,
  formatLine: (lineNumber: number) => string,
  out: ScanSourceLine[],
): void {
  if (buf.length < 2) return;
  appendDecodedView(decodeUtf16LeSlice(buf, 0), seenViews, formatLine, out);
  appendDecodedView(decodeUtf16BeSlice(buf, 0), seenViews, formatLine, out);
  if (buf.length >= 3) {
    appendDecodedView(decodeUtf16LeSlice(buf, 1), seenViews, formatLine, out);
    appendDecodedView(decodeUtf16BeSlice(buf, 1), seenViews, formatLine, out);
  }
}

/**
 * Decodes raw file bytes into scan lines.
 * Always includes the UTF-8 view. Whenever the buffer contains NUL bytes or is not
 * valid UTF-8 (including BOM-less CJK UTF-16 and UTF-16 embedded after arbitrary
 * even/odd binary headers), also appends UTF-16LE and UTF-16BE decoded views at
 * both 0-byte and 1-byte alignment phases.
 */
export function decodeBytesToScanLines(
  bytes: Uint8Array,
  locationPrefix: string,
  options?: {
    readonly formatLine?: (lineNumber: number) => string;
  },
): readonly ScanSourceLine[] {
  if (bytes.length === 0) return [];
  const formatLine =
    options?.formatLine ?? ((line: number) => `${locationPrefix} line ${String(line)}`);
  const buf = toBufferView(bytes);
  const encoding = detectTextEncoding(bytes);
  const seenViews = new Set<string>();
  const out: ScanSourceLine[] = [];

  if (encoding === "utf16le-bom") {
    appendDecodedView(decodeUtf16LeSlice(buf, 2), seenViews, formatLine, out);
  } else if (encoding === "utf16be-bom") {
    appendDecodedView(decodeUtf16BeSlice(buf, 2), seenViews, formatLine, out);
  }

  appendDecodedView(buf.toString("utf8"), seenViews, formatLine, out);

  if (encoding !== "utf8" || detectBinaryBytes(bytes) || !isValidUtf8Bytes(bytes)) {
    appendUtf16Views(buf, seenViews, formatLine, out);
  }
  return out;
}

function hasSuspiciousC0ControlBytes(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i] ?? 0;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      return true;
    }
  }
  return false;
}

function readU16Pair(buf: Buffer, pairIndex: number, isBe: boolean): number {
  const pos = pairIndex * 2;
  const b0 = buf[pos] ?? 0;
  const b1 = buf[pos + 1] ?? 0;
  return isBe ? (b0 << 8) | b1 : b0 | (b1 << 8);
}

function isBadBmpCodeUnit(u16: number): boolean {
  if (u16 === 0x0000 || u16 === 0xfffe || u16 === 0xffff) return true;
  if (u16 < 0x20 && u16 !== 0x09 && u16 !== 0x0a && u16 !== 0x0d) return true;
  if (u16 >= 0x7f && u16 <= 0x9f) return true;
  return u16 >= 0xe000 && u16 <= 0xf8ff;
}

function isPlausibleBmpTextUnit(u16: number): boolean {
  if (u16 === 0x09 || u16 === 0x0a || u16 === 0x0d) return true;
  if (u16 >= 0x20 && u16 <= 0x7e) return true;
  if (u16 >= 0x00a0 && u16 <= 0x024f) return true;
  if (u16 >= 0x2000 && u16 <= 0x27bf) return true;
  if (u16 >= 0x3000 && u16 <= 0x312f) return true;
  if (u16 >= 0x4e00 && u16 <= 0x9fff) return true;
  return u16 >= 0xff01 && u16 <= 0xff60;
}

function scoreUtf16Plausibility(buf: Buffer, pairCount: number, isBe: boolean): number {
  let totalUnits = 0;
  let goodUnits = 0;
  let badUnits = 0;

  for (let k = 0; k < pairCount; ) {
    const u16 = readU16Pair(buf, k, isBe);
    totalUnits += 1;
    if (u16 >= 0xd800 && u16 <= 0xdbff && k + 1 < pairCount) {
      const low = readU16Pair(buf, k + 1, isBe);
      if (low >= 0xdc00 && low <= 0xdfff) {
        goodUnits += 1;
        k += 2;
        continue;
      }
    }
    if ((u16 >= 0xd800 && u16 <= 0xdfff) || isBadBmpCodeUnit(u16)) {
      badUnits += 1;
    } else if (isPlausibleBmpTextUnit(u16)) {
      goodUnits += 1;
    }
    k += 1;
  }

  if (totalUnits === 0 || badUnits / totalUnits > MAX_BAD_UNIT_RATIO) {
    return -1;
  }
  return goodUnits / totalUnits;
}

function countPairNulRatios(
  buf: Buffer,
  pairCount: number,
): { readonly evenRatio: number; readonly oddRatio: number } {
  let evenNuls = 0;
  let oddNuls = 0;
  for (let k = 0; k < pairCount; k += 1) {
    if (buf[k * 2] === 0) evenNuls += 1;
    if (buf[k * 2 + 1] === 0) oddNuls += 1;
  }
  return { evenRatio: evenNuls / pairCount, oddRatio: oddNuls / pairCount };
}

function pickEndianByCjkMargin(
  pairCount: number,
  leScore: number,
  beScore: number,
): "le" | "be" | null {
  if (pairCount < 2) return null;
  if (leScore >= MIN_PLAUSIBLE_SCORE && leScore - beScore >= MIN_ENDIAN_SCORE_MARGIN) return "le";
  if (beScore >= MIN_PLAUSIBLE_SCORE && beScore - leScore >= MIN_ENDIAN_SCORE_MARGIN) return "be";
  return null;
}

function detectBomlessUtf16Endianness(buf: Buffer): "le" | "be" | null {
  const pairCount = Math.min(Math.floor(buf.length / 2), OUTBOUND_UTF16_SAMPLE_PAIRS);
  if (pairCount === 0 || (buf.length % 2 !== 0 && pairCount < 4)) return null;

  const { evenRatio, oddRatio } = countPairNulRatios(buf, pairCount);
  const leScore = scoreUtf16Plausibility(buf, pairCount, false);
  const beScore = scoreUtf16Plausibility(buf, pairCount, true);

  if (oddRatio >= ASCII_NUL_HIGH_RATIO && evenRatio <= ASCII_NUL_LOW_RATIO && leScore >= MIN_PLAUSIBLE_SCORE) {
    return "le";
  }
  if (evenRatio >= ASCII_NUL_HIGH_RATIO && oddRatio <= ASCII_NUL_LOW_RATIO && beScore >= MIN_PLAUSIBLE_SCORE) {
    return "be";
  }
  return pickEndianByCjkMargin(pairCount, leScore, beScore);
}

/**
 * Decodes an outbound file or stdin byte buffer into text, recognizing UTF-8
 * (with or without BOM), UTF-16 LE (with or without BOM), and UTF-16 BE
 * (with or without BOM) while protecting binary buffers and odd-length inputs.
 */
export function decodeOutboundTextBytes(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  const buf = toBufferView(bytes);
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    const rest = buf.subarray(3);
    if (isValidUtf8Bytes(rest)) {
      return rest.toString("utf8");
    }
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return decodeUtf16LeSlice(buf, 2);
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return decodeUtf16BeSlice(buf, 2);
  }
  if (!detectBinaryBytes(buf) && isValidUtf8Bytes(buf) && !hasSuspiciousC0ControlBytes(buf)) {
    return buf.toString("utf8");
  }
  const endian = detectBomlessUtf16Endianness(buf);
  if (endian === "le") return decodeUtf16LeSlice(buf, 0);
  if (endian === "be") return decodeUtf16BeSlice(buf, 0);
  return buf.toString("utf8");
}
