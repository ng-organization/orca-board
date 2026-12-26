import type { FileSliceReaderPort } from "./local-file-slice-reader.ts";

const MAX_JSONL_LINE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_INCREMENTAL_READ_BYTES = 2 * 1024 * 1024;

export interface JsonlLineSlice {
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly oversized: boolean;
}

function stripTrailingCr(buf: Buffer): Buffer {
  return buf.length > 0 && buf[buf.length - 1] === 0x0d
    ? buf.subarray(0, buf.length - 1)
    : buf;
}

// https://jsonlines.org/
export function splitCompleteLinesFromBuffer(
  buf: Buffer,
  baseOffset: number,
): { readonly lines: readonly JsonlLineSlice[]; readonly consumedBytes: number } {
  const lines: JsonlLineSlice[] = [];
  let lineStart = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] !== 0x0a) continue;
    const rawLine = stripTrailingCr(buf.subarray(lineStart, i));
    const startOffset = baseOffset + lineStart;
    const endOffset = baseOffset + i + 1;
    lines.push(
      rawLine.length > MAX_JSONL_LINE_BYTES
        ? { text: "", startOffset, endOffset, oversized: true }
        : { text: rawLine.toString("utf8"), startOffset, endOffset, oversized: false },
    );
    lineStart = i + 1;
  }
  return { lines, consumedBytes: lineStart };
}

export async function scanWideLineForward(params: {
  readonly reader: FileSliceReaderPort;
  readonly filePath: string;
  readonly startOffset: number;
  readonly initialBytes: Buffer;
  readonly fileSizeBytes: number;
  readonly sliceBytes: number;
}): Promise<JsonlLineSlice | null> {
  const { reader, filePath, startOffset, fileSizeBytes, sliceBytes } = params;
  const parts: Buffer[] = [];
  let totalBytes = params.initialBytes.length;
  let oversized = totalBytes > MAX_JSONL_LINE_BYTES;
  if (!oversized) parts.push(params.initialBytes);
  let pos = startOffset + params.initialBytes.length;

  while (pos < fileSizeBytes) {
    const next = await reader.readRange(filePath, pos, sliceBytes);
    if (!next.exists || next.bytes.length === 0) return null;
    const nlIdx = next.bytes.indexOf(0x0a);
    if (nlIdx >= 0) {
      const tailPart = next.bytes.subarray(0, nlIdx);
      const endOffset = next.offsetBytes + nlIdx + 1;
      if (oversized || totalBytes + tailPart.length > MAX_JSONL_LINE_BYTES) {
        return { text: "", startOffset, endOffset, oversized: true };
      }
      parts.push(tailPart);
      const raw = stripTrailingCr(Buffer.concat(parts));
      return { text: raw.toString("utf8"), startOffset, endOffset, oversized: false };
    }
    totalBytes += next.bytes.length;
    if (totalBytes > MAX_JSONL_LINE_BYTES) {
      oversized = true;
      parts.length = 0;
    } else {
      parts.push(next.bytes);
    }
    pos = next.offsetBytes + next.bytes.length;
  }
  return null;
}

async function findLastNewlineBefore(
  reader: FileSliceReaderPort,
  filePath: string,
  endOffset: number,
  sliceBytes: number,
): Promise<number | null> {
  let cursor = endOffset;
  while (cursor > 0) {
    const start = Math.max(0, cursor - sliceBytes);
    const slice = await reader.readRange(filePath, start, cursor - start);
    if (!slice.exists || slice.bytes.length === 0) return null;
    const idx = slice.bytes.lastIndexOf(0x0a);
    if (idx >= 0) return slice.offsetBytes + idx;
    cursor = slice.offsetBytes;
  }
  return null;
}

async function readLineBytesRange(
  reader: FileSliceReaderPort,
  filePath: string,
  startOffset: number,
  endOffset: number,
  sliceBytes: number,
): Promise<Buffer | null> {
  const parts: Buffer[] = [];
  let pos = startOffset;
  while (pos < endOffset) {
    const need = Math.min(sliceBytes, endOffset - pos);
    const slice = await reader.readRange(filePath, pos, need);
    if (!slice.exists || slice.bytes.length === 0) return null;
    parts.push(slice.bytes);
    pos = slice.offsetBytes + slice.bytes.length;
  }
  return Buffer.concat(parts);
}

export async function scanWideLineBackward(params: {
  readonly reader: FileSliceReaderPort;
  readonly filePath: string;
  readonly clampedEnd: number;
  readonly sliceBytes: number;
}): Promise<{
  readonly chunkStartOffset: number;
  readonly chunkEndOffset: number;
  readonly lines: readonly JsonlLineSlice[];
}> {
  const { reader, filePath, clampedEnd, sliceBytes } = params;
  const endNlPos = await findLastNewlineBefore(reader, filePath, clampedEnd, sliceBytes);
  if (endNlPos === null) {
    return { chunkStartOffset: 0, chunkEndOffset: 0, lines: [] };
  }
  const lineEnd = endNlPos + 1;
  const prevNlPos = await findLastNewlineBefore(reader, filePath, endNlPos, sliceBytes);
  const lineStart = prevNlPos === null ? 0 : prevNlPos + 1;
  const payloadLen = endNlPos - lineStart;
  if (payloadLen > MAX_JSONL_LINE_BYTES) {
    return {
      chunkStartOffset: lineStart,
      chunkEndOffset: lineEnd,
      lines: [{ text: "", startOffset: lineStart, endOffset: lineEnd, oversized: true }],
    };
  }
  const raw = await readLineBytesRange(reader, filePath, lineStart, endNlPos, sliceBytes);
  if (raw === null) {
    return { chunkStartOffset: lineStart, chunkEndOffset: lineEnd, lines: [] };
  }
  return {
    chunkStartOffset: lineStart,
    chunkEndOffset: lineEnd,
    lines: [{ text: stripTrailingCr(raw).toString("utf8"), startOffset: lineStart, endOffset: lineEnd, oversized: false }],
  };
}
