import { createHash } from "node:crypto";
import {
  DEFAULT_INCREMENTAL_READ_BYTES,
  scanWideLineBackward,
  scanWideLineForward,
  splitCompleteLinesFromBuffer,
  type JsonlLineSlice,
} from "./jsonl-line-scanner.ts";
import type { FileSliceReaderPort } from "./local-file-slice-reader.ts";

export { splitCompleteLinesFromBuffer, type JsonlLineSlice };

const FINGERPRINT_WINDOW_BYTES = 4096;

export interface JsonlTailCursor {
  readonly inode: string;
  readonly byteOffset: number;
  readonly fingerprintHex: string;
  readonly fingerprintLength: number;
}

export interface IncrementalJsonlResult {
  readonly exists: boolean;
  readonly rotated: boolean;
  readonly lines: readonly JsonlLineSlice[];
  readonly nextCursor: JsonlTailCursor | null;
  readonly fileSizeBytes: number;
}

export interface BackwardJsonlChunk {
  readonly exists: boolean;
  readonly inode: string;
  readonly fileSizeBytes: number;
  readonly chunkStartOffset: number;
  readonly chunkEndOffset: number;
  readonly lines: readonly JsonlLineSlice[];
}

export interface InitializedTailCursor {
  readonly exists: boolean;
  readonly cursor: JsonlTailCursor | null;
  readonly eofCompleteOffset: number;
  readonly warmupLines: readonly JsonlLineSlice[];
}

function sha256BufferHex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

async function computeFingerprintAt(
  reader: FileSliceReaderPort,
  filePath: string,
  byteOffset: number,
): Promise<{ readonly hex: string; readonly length: number } | null> {
  if (byteOffset <= 0) {
    return { hex: "", length: 0 };
  }
  const winLen = Math.min(FINGERPRINT_WINDOW_BYTES, byteOffset);
  const slice = await reader.readRange(filePath, byteOffset - winLen, winLen);
  if (!slice.exists || slice.bytes.length !== winLen) {
    return null;
  }
  return { hex: sha256BufferHex(slice.bytes), length: winLen };
}

export async function createTailCursorAtOffset(
  reader: FileSliceReaderPort,
  filePath: string,
  byteOffset: number,
): Promise<JsonlTailCursor | null> {
  const info = await reader.statFile(filePath);
  if (!info.exists) return null;
  const clamped = Math.max(0, Math.min(info.sizeBytes, Math.floor(byteOffset)));
  const fp = await computeFingerprintAt(reader, filePath, clamped);
  return {
    inode: info.inode,
    byteOffset: clamped,
    fingerprintHex: fp?.hex ?? "",
    fingerprintLength: fp?.length ?? 0,
  };
}

export async function initTailCursorAtEof(
  reader: FileSliceReaderPort,
  filePath: string,
  warmupBytes = 256 * 1024,
): Promise<InitializedTailCursor> {
  const tail = await reader.readTail(filePath, warmupBytes);
  if (!tail.exists) {
    return { exists: false, cursor: null, eofCompleteOffset: 0, warmupLines: [] };
  }
  if (tail.sizeBytes === 0 || tail.bytes.length === 0) {
    return {
      exists: true,
      cursor: { inode: tail.inode, byteOffset: 0, fingerprintHex: "", fingerprintLength: 0 },
      eofCompleteOffset: 0,
      warmupLines: [],
    };
  }
  let alignedStart = tail.offsetBytes;
  let alignedBuf = tail.bytes;
  if (tail.offsetBytes > 0) {
    const firstNl = tail.bytes.indexOf(0x0a);
    if (firstNl < 0) {
      const lastComplete = await scanWideLineBackward({
        reader, filePath, clampedEnd: tail.sizeBytes, sliceBytes: DEFAULT_INCREMENTAL_READ_BYTES,
      });
      const fp = await computeFingerprintAt(reader, filePath, lastComplete.chunkEndOffset);
      return {
        exists: true,
        cursor: {
          inode: tail.inode,
          byteOffset: lastComplete.chunkEndOffset,
          fingerprintHex: fp?.hex ?? "",
          fingerprintLength: fp?.length ?? 0,
        },
        eofCompleteOffset: lastComplete.chunkEndOffset,
        warmupLines: lastComplete.lines,
      };
    }
    alignedStart = tail.offsetBytes + firstNl + 1;
    alignedBuf = tail.bytes.subarray(firstNl + 1);
  }
  const { lines, consumedBytes } = splitCompleteLinesFromBuffer(alignedBuf, alignedStart);
  const eofCompleteOffset = alignedStart + consumedBytes;
  const fp = await computeFingerprintAt(reader, filePath, eofCompleteOffset);
  return {
    exists: true,
    cursor: {
      inode: tail.inode,
      byteOffset: eofCompleteOffset,
      fingerprintHex: fp?.hex ?? "",
      fingerprintLength: fp?.length ?? 0,
    },
    eofCompleteOffset,
    warmupLines: lines,
  };
}

async function detectRotation(
  reader: FileSliceReaderPort,
  filePath: string,
  prev: JsonlTailCursor,
  inode: string,
  sizeBytes: number,
): Promise<boolean> {
  if (prev.inode !== inode || sizeBytes < prev.byteOffset) return true;
  if (prev.byteOffset === 0 || prev.fingerprintLength === 0) return false;
  const check = await computeFingerprintAt(reader, filePath, prev.byteOffset);
  return check === null || check.hex !== prev.fingerprintHex;
}

async function resolveIncrementalStart(
  reader: FileSliceReaderPort,
  filePath: string,
  prevCursor: JsonlTailCursor | null,
  inode: string,
  sizeBytes: number,
): Promise<{ readonly startOffset: number; readonly rotated: boolean }> {
  if (prevCursor === null) return { startOffset: 0, rotated: false };
  const rotated = await detectRotation(reader, filePath, prevCursor, inode, sizeBytes);
  return { startOffset: rotated ? 0 : prevCursor.byteOffset, rotated };
}

export async function readIncrementalJsonl(
  reader: FileSliceReaderPort,
  filePath: string,
  prevCursor: JsonlTailCursor | null,
  maxBytes = DEFAULT_INCREMENTAL_READ_BYTES,
): Promise<IncrementalJsonlResult> {
  const info = await reader.statFile(filePath);
  if (!info.exists) {
    return { exists: false, rotated: prevCursor !== null, lines: [], nextCursor: null, fileSizeBytes: 0 };
  }
  const { startOffset, rotated } = await resolveIncrementalStart(
    reader, filePath, prevCursor, info.inode, info.sizeBytes,
  );
  if (startOffset >= info.sizeBytes) {
    const cursor: JsonlTailCursor =
      prevCursor !== null && !rotated
        ? prevCursor
        : { inode: info.inode, byteOffset: 0, fingerprintHex: "", fingerprintLength: 0 };
    return { exists: true, rotated, lines: [], nextCursor: cursor, fileSizeBytes: info.sizeBytes };
  }
  const range = await reader.readRange(filePath, startOffset, maxBytes);
  if (!range.exists) {
    return { exists: false, rotated: true, lines: [], nextCursor: null, fileSizeBytes: 0 };
  }
  const split = splitCompleteLinesFromBuffer(range.bytes, range.offsetBytes);
  let lines: readonly JsonlLineSlice[] = split.lines;
  let nextOffset = range.offsetBytes + split.consumedBytes;
  if (split.consumedBytes === 0 && range.offsetBytes + range.bytes.length < range.sizeBytes) {
    const wide = await scanWideLineForward({
      reader, filePath, startOffset: range.offsetBytes, initialBytes: range.bytes,
      fileSizeBytes: range.sizeBytes, sliceBytes: maxBytes,
    });
    if (wide !== null) {
      lines = [wide];
      nextOffset = wide.endOffset;
    }
  }
  const fp = await computeFingerprintAt(reader, filePath, nextOffset);
  return {
    exists: true,
    rotated,
    lines,
    nextCursor: {
      inode: range.inode,
      byteOffset: nextOffset,
      fingerprintHex: fp?.hex ?? "",
      fingerprintLength: fp?.length ?? 0,
    },
    fileSizeBytes: range.sizeBytes,
  };
}

function alignBackwardChunkBuffer(
  rawStart: number,
  offsetBytes: number,
  bytes: Buffer,
): { readonly alignedStart: number; readonly alignedBuf: Buffer } | null {
  if (rawStart === 0) return { alignedStart: offsetBytes, alignedBuf: bytes };
  const firstNl = bytes.indexOf(0x0a);
  if (firstNl < 0) return null;
  return { alignedStart: offsetBytes + firstNl + 1, alignedBuf: bytes.subarray(firstNl + 1) };
}

export async function readBackwardJsonlChunk(
  reader: FileSliceReaderPort,
  filePath: string,
  endByteOffset: number | null,
  chunkBytes: number,
): Promise<BackwardJsonlChunk> {
  const info = await reader.statFile(filePath);
  if (!info.exists) {
    return { exists: false, inode: "", fileSizeBytes: 0, chunkStartOffset: 0, chunkEndOffset: 0, lines: [] };
  }
  const clampedEnd =
    endByteOffset === null
      ? info.sizeBytes
      : Math.max(0, Math.min(info.sizeBytes, Math.floor(endByteOffset)));
  if (clampedEnd === 0) {
    return { exists: true, inode: info.inode, fileSizeBytes: info.sizeBytes, chunkStartOffset: 0, chunkEndOffset: 0, lines: [] };
  }
  const rawStart = Math.max(0, clampedEnd - Math.max(1024, chunkBytes));
  const range = await reader.readRange(filePath, rawStart, clampedEnd - rawStart);
  if (!range.exists) {
    return { exists: false, inode: "", fileSizeBytes: 0, chunkStartOffset: 0, chunkEndOffset: 0, lines: [] };
  }
  const aligned = alignBackwardChunkBuffer(rawStart, range.offsetBytes, range.bytes);
  const lines = aligned !== null ? splitCompleteLinesFromBuffer(aligned.alignedBuf, aligned.alignedStart).lines : [];
  if (lines.length === 0 && rawStart > 0) {
    const wide = await scanWideLineBackward({
      reader, filePath, clampedEnd, sliceBytes: DEFAULT_INCREMENTAL_READ_BYTES,
    });
    return {
      exists: true, inode: range.inode, fileSizeBytes: range.sizeBytes,
      chunkStartOffset: wide.chunkStartOffset, chunkEndOffset: wide.chunkEndOffset, lines: wide.lines,
    };
  }
  const start = aligned?.alignedStart ?? rawStart;
  const actualEnd = lines.length > 0 ? (lines[lines.length - 1]?.endOffset ?? start) : start;
  return {
    exists: true, inode: range.inode, fileSizeBytes: range.sizeBytes,
    chunkStartOffset: start, chunkEndOffset: actualEnd, lines,
  };
}
