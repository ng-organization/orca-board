import type { ScanSourceLine } from "./types.ts";

export type DetectedTextEncoding =
  | "utf16le-bom"
  | "utf16be-bom"
  | "utf16le-nobom"
  | "utf16be-nobom"
  | "utf8";

const ENCODING_SAMPLE_BYTES = 4096;
const STRICT_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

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

function collectUtf16CandidateViews(buf: Buffer, pushView: (text: string) => void): void {
  if (buf.length < 2) return;
  pushView(decodeUtf16LeSlice(buf, 0));
  pushView(decodeUtf16BeSlice(buf, 0));
  if (buf.length >= 3) {
    pushView(decodeUtf16LeSlice(buf, 1));
    pushView(decodeUtf16BeSlice(buf, 1));
  }
}

function appendOutboundCandidate(text: string, seen: Set<string>, out: string[]): void {
  const cleaned = stripLeadingBom(text);
  if (cleaned.length === 0 || seen.has(cleaned)) return;
  seen.add(cleaned);
  out.push(cleaned);
}

/**
 * Decodes an outbound file or stdin byte buffer into deduplicated text views to
 * inspect. Always retains the UTF-8 view (stripping an optional UTF-8 BOM) so
 * control characters never hide UTF-8 payloads. Whenever a UTF-16 BOM, NUL byte,
 * C0 control byte, or invalid UTF-8 sequence is present, also includes UTF-16LE
 * and UTF-16BE decoded views at 0-byte and 1-byte alignments (aligned with
 * `decodeBytesToScanLines`), while keeping clean UTF-8 inputs as a single view.
 */
export function decodeOutboundTextCandidates(bytes: Uint8Array): readonly string[] {
  if (bytes.length === 0) return [];
  const buf = toBufferView(bytes);
  const encoding = detectTextEncoding(buf);
  const seen = new Set<string>();
  const out: string[] = [];
  const pushView = (text: string): void => {
    appendOutboundCandidate(text, seen, out);
  };

  if (encoding === "utf16le-bom") {
    pushView(decodeUtf16LeSlice(buf, 2));
  } else if (encoding === "utf16be-bom") {
    pushView(decodeUtf16BeSlice(buf, 2));
  }

  const hasUtf8Bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const utf8Slice = hasUtf8Bom && isValidUtf8Bytes(buf.subarray(3)) ? buf.subarray(3) : buf;
  pushView(utf8Slice.toString("utf8"));

  if (
    encoding !== "utf8" ||
    detectBinaryBytes(utf8Slice) ||
    !isValidUtf8Bytes(utf8Slice) ||
    hasSuspiciousC0ControlBytes(utf8Slice)
  ) {
    collectUtf16CandidateViews(buf, pushView);
  }
  return out;
}

/** Labels that promise plain ASCII, although `TextDecoder` reads all of them as windows-1252. */
const ASCII_ONLY_LABELS: ReadonlySet<string> = new Set(["ansi_x3.4-1968", "ascii", "us-ascii"]);

function createStrictDecoder(label: string): TextDecoder | null {
  try {
    return new TextDecoder(label, { fatal: true });
  } catch (err: unknown) {
    if (err instanceof RangeError) return null;
    throw err;
  }
}

function decodeStrictly(decoder: TextDecoder, bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch (err: unknown) {
    if (err instanceof TypeError) return null;
    throw err;
  }
}

export type LabeledTextResult =
  | { readonly ok: true; readonly readings: readonly [string, ...string[]] }
  | { readonly ok: false; readonly reason: "unknown_encoding" | "not_ascii_compatible" | "mismatch" };

/**
 * Decodes text whose encoding is only claimed by a label written in the same bytes (none
 * means UTF-8), or says why it cannot. The first reading follows the label. A label can
 * also be wrong without any decoding error, so the other plausible readings come after it:
 * UTF-8 whenever that differs, and GB18030 when the label is a single-byte encoding, which
 * accepts any bytes at all.
 */
export function decodeLabeledText(bytes: Uint8Array, label: string | undefined): LabeledTextResult {
  const decoder = label === undefined ? STRICT_UTF8_DECODER : createStrictDecoder(label);
  if (decoder === null) return { ok: false, reason: "unknown_encoding" };
  // The label itself was read as ASCII, so an encoding that reads those bytes differently (UTF-16) cannot be right.
  if (label !== undefined && decodeStrictly(decoder, Buffer.from(label, "latin1")) !== label) {
    return { ok: false, reason: "not_ascii_compatible" };
  }
  const text = decodeStrictly(decoder, bytes);
  const breaksAsciiLabel =
    label !== undefined && ASCII_ONLY_LABELS.has(label.toLowerCase()) && bytes.some((byte) => byte > 0x7f);
  if (text === null || breaksAsciiLabel) return { ok: false, reason: "mismatch" };

  const others = new Set([toBufferView(bytes).toString("utf8")]);
  const isSingleByteText = text.length === bytes.length;
  if (isSingleByteText && !isValidUtf8Bytes(bytes)) {
    const asGb18030 = decodeStrictly(new TextDecoder("gb18030", { fatal: true }), bytes);
    if (asGb18030 !== null) others.add(asGb18030);
  }
  others.delete(text);
  return { ok: true, readings: [text, ...others] };
}
