import type { Locator, Page } from "playwright-core";
import { extractQrMatrixFromPng } from "./board-devices-png-test-fixture.ts";
import {
  QR_ALIGNMENT_CENTERS,
  decodeFormatBits,
  lookupQrEcSpec,
  verifyReedSolomonBlock,
  type QrEcSpec,
} from "./board-devices-qr-tables-test-fixture.ts";

const ALPHANUMERIC_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";

function readFormatCopy1(matrix: readonly (readonly boolean[])[]): number {
  const coords: readonly (readonly [number, number])[] = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
  ];
  let bits = 0;
  for (const [r, c] of coords) {
    bits = (bits << 1) | (matrix[r]?.[c] === true ? 1 : 0);
  }
  return bits;
}

function readFormatCopy2(matrix: readonly (readonly boolean[])[]): number {
  const n = matrix.length;
  let bits = 0;
  for (let r = n - 1; r >= n - 7; r -= 1) {
    bits = (bits << 1) | (matrix[r]?.[8] === true ? 1 : 0);
  }
  for (let c = n - 8; c < n; c += 1) {
    bits = (bits << 1) | (matrix[8]?.[c] === true ? 1 : 0);
  }
  return bits;
}

function isMaskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function markRect(map: boolean[][], top: number, left: number, height: number, width: number): void {
  for (let r = top; r < top + height; r += 1) {
    const row = map[r];
    if (row === undefined) continue;
    for (let c = left; c < left + width; c += 1) {
      if (c >= 0 && c < row.length) row[c] = true;
    }
  }
}

function buildFunctionMap(version: number, size: number): readonly (readonly boolean[])[] {
  const map: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  markRect(map, 0, 0, 9, 9);
  markRect(map, 0, size - 8, 9, 8);
  markRect(map, size - 8, 0, 8, 9);
  markRect(map, 6, 0, 1, size);
  markRect(map, 0, 6, size, 1);
  if (version >= 7) {
    markRect(map, 0, size - 11, 6, 3);
    markRect(map, size - 11, 0, 3, 6);
  }
  const centers = QR_ALIGNMENT_CENTERS[version] ?? [];
  for (const cr of centers) {
    for (const cc of centers) {
      const overlapsCorner = (cr <= 8 && cc <= 8) || (cr <= 8 && cc >= size - 9) || (cr >= size - 9 && cc <= 8);
      if (!overlapsCorner) markRect(map, cr - 2, cc - 2, 5, 5);
    }
  }
  return map;
}

function readColumnPairBits(
  matrix: readonly (readonly boolean[])[],
  fnMap: readonly (readonly boolean[])[],
  mask: number,
  rightCol: number,
  upward: boolean,
  bits: number[],
): void {
  const n = matrix.length;
  for (let step = 0; step < n; step += 1) {
    const r = upward ? n - 1 - step : step;
    for (const c of [rightCol, rightCol - 1]) {
      if (fnMap[r]?.[c] === true) continue;
      const dark = matrix[r]?.[c] === true;
      bits.push(dark !== isMaskBit(mask, r, c) ? 1 : 0);
    }
  }
}

function readCodewords(
  matrix: readonly (readonly boolean[])[],
  fnMap: readonly (readonly boolean[])[],
  mask: number,
  totalCodewords: number,
): number[] {
  const bits: number[] = [];
  let upward = true;
  for (let rightCol = matrix.length - 1; rightCol > 0; rightCol -= 2) {
    if (rightCol === 6) rightCol -= 1;
    readColumnPairBits(matrix, fnMap, mask, rightCol, upward, bits);
    upward = !upward;
  }
  const out: number[] = [];
  for (let i = 0; i < totalCodewords; i += 1) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) {
      byte = (byte << 1) | (bits[i * 8 + b] ?? 0);
    }
    out.push(byte);
  }
  return out;
}

function deinterleaveAndVerify(raw: readonly number[], spec: QrEcSpec): number[] {
  const totalBlocks = spec.g1Count + spec.g2Count;
  const dataBlocks: number[][] = Array.from({ length: totalBlocks }, () => []);
  const ecBlocks: number[][] = Array.from({ length: totalBlocks }, () => []);
  const maxDataLen = Math.max(spec.g1Data, spec.g2Data);
  let cursor = 0;
  for (let i = 0; i < maxDataLen; i += 1) {
    for (let b = 0; b < totalBlocks; b += 1) {
      const limit = b < spec.g1Count ? spec.g1Data : spec.g2Data;
      if (i < limit) {
        dataBlocks[b]?.push(raw[cursor] ?? 0);
        cursor += 1;
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (let b = 0; b < totalBlocks; b += 1) {
      ecBlocks[b]?.push(raw[cursor] ?? 0);
      cursor += 1;
    }
  }
  const merged: number[] = [];
  for (let b = 0; b < totalBlocks; b += 1) {
    const data = dataBlocks[b] ?? [];
    const ec = ecBlocks[b] ?? [];
    if (!verifyReedSolomonBlock([...data, ...ec], spec.ecPerBlock)) {
      throw new Error(`QR Reed-Solomon verification failed on block ${String(b)}`);
    }
    merged.push(...data);
  }
  return merged;
}

class BitReader {
  private bitPos = 0;
  private readonly bytes: readonly number[];

  constructor(bytes: readonly number[]) {
    this.bytes = bytes;
  }

  remaining(): number {
    return this.bytes.length * 8 - this.bitPos;
  }

  read(count: number): number {
    let val = 0;
    for (let i = 0; i < count; i += 1) {
      const byteIdx = this.bitPos >> 3;
      const bitIdx = 7 - (this.bitPos & 7);
      val = (val << 1) | (((this.bytes[byteIdx] ?? 0) >> bitIdx) & 1);
      this.bitPos += 1;
    }
    return val;
  }
}

function decodeNumericSegment(reader: BitReader, count: number): string {
  let out = "";
  let left = count;
  while (left >= 3) {
    out += String(reader.read(10)).padStart(3, "0");
    left -= 3;
  }
  if (left === 2) out += String(reader.read(7)).padStart(2, "0");
  else if (left === 1) out += String(reader.read(4));
  return out;
}

function decodeAlphanumericSegment(reader: BitReader, count: number): string {
  let out = "";
  let left = count;
  while (left >= 2) {
    const pair = reader.read(11);
    out += (ALPHANUMERIC_CHARS[Math.floor(pair / 45)] ?? "") + (ALPHANUMERIC_CHARS[pair % 45] ?? "");
    left -= 2;
  }
  if (left === 1) out += ALPHANUMERIC_CHARS[reader.read(6)] ?? "";
  return out;
}

function decodeByteSegment(reader: BitReader, count: number): string {
  const bytes = new Uint8Array(count);
  for (let i = 0; i < count; i += 1) bytes[i] = reader.read(8);
  return new TextDecoder("utf-8").decode(bytes);
}

function skipEciHeader(reader: BitReader): void {
  const first = reader.read(8);
  if ((first & 0x80) === 0) return;
  reader.read((first & 0x40) !== 0 ? 16 : 8);
}

function decodeModeSegment(reader: BitReader, mode: number, version: number): string {
  if (mode === 1) return decodeNumericSegment(reader, reader.read(version < 10 ? 10 : 12));
  if (mode === 2) return decodeAlphanumericSegment(reader, reader.read(version < 10 ? 9 : 11));
  if (mode === 4) return decodeByteSegment(reader, reader.read(version < 10 ? 8 : 16));
  throw new Error(`Unsupported QR data mode: ${String(mode)}`);
}

function decodeDataBitStream(dataBytes: readonly number[], version: number): string {
  const reader = new BitReader(dataBytes);
  let text = "";
  while (reader.remaining() >= 4) {
    const mode = reader.read(4);
    if (mode === 0) break;
    if (mode === 7) {
      skipEciHeader(reader);
      continue;
    }
    text += decodeModeSegment(reader, mode, version);
  }
  return text;
}

function decodeQrFromPng(png: Buffer): string {
  const matrix = extractQrMatrixFromPng(png);
  const version = (matrix.length - 17) / 4;
  const { ecc, mask } = decodeFormatBits(readFormatCopy1(matrix), readFormatCopy2(matrix));
  const spec = lookupQrEcSpec(version, ecc);
  const totalCodewords =
    spec.g1Count * (spec.g1Data + spec.ecPerBlock) + spec.g2Count * (spec.g2Data + spec.ecPerBlock);
  const fnMap = buildFunctionMap(version, matrix.length);
  const codewords = readCodewords(matrix, fnMap, mask, totalCodewords);
  const dataBytes = deinterleaveAndVerify(codewords, spec);
  return decodeDataBitStream(dataBytes, version);
}

export async function findVisibleQrCandidates(scope: Page | Locator): Promise<readonly Locator[]> {
  const matches = scope.locator("svg, canvas, img");
  const count = await matches.count();
  const candidates: Locator[] = [];
  for (let i = 0; i < count; i += 1) {
    const item = matches.nth(i);
    if (!(await item.isVisible())) continue;
    const box = await item.boundingBox();
    if (box === null || box.width < 80 || box.height < 80) continue;
    const ratio = box.width / box.height;
    if (ratio >= 0.8 && ratio <= 1.25) candidates.push(item);
  }
  return candidates;
}

export async function decodeRenderedQr(scope: Page | Locator): Promise<{ readonly decoded: string; readonly locator: Locator }> {
  const candidates = await findVisibleQrCandidates(scope);
  if (candidates.length === 0) {
    throw new Error("No visible QR element (svg/canvas/img >= 80x80 square) found on page");
  }
  const errors: string[] = [];
  for (const candidate of candidates) {
    try {
      const png = await candidate.screenshot({ type: "png" });
      return { decoded: decodeQrFromPng(png), locator: candidate };
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  throw new Error(`Found ${String(candidates.length)} QR candidate(s) but failed to decode any: ${errors.join("; ")}`);
}
