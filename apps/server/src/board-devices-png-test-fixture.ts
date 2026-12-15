import { inflateSync } from "node:zlib";

interface GrayImage {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
}

interface PngHeader {
  readonly width: number;
  readonly height: number;
  readonly colorType: number;
  readonly bytesPerPixel: number;
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function bytesPerPixelForColorType(colorType: number): number {
  if (colorType === 0) return 1;
  if (colorType === 2) return 3;
  if (colorType === 4) return 2;
  if (colorType === 6) return 4;
  throw new Error(`Unsupported PNG color type: ${String(colorType)}`);
}

function parsePngChunks(buf: Buffer): { readonly header: PngHeader; readonly idat: Buffer } {
  if (buf.length < 24 || PNG_SIG.some((byte, i) => buf[i] !== byte)) {
    throw new Error("Invalid PNG signature");
  }
  let offset = 8;
  let header: PngHeader | null = null;
  const idatParts: Buffer[] = [];
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const kind = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (kind === "IHDR") {
      const bitDepth = buf[dataStart + 8] ?? 0;
      const colorType = buf[dataStart + 9] ?? 0;
      if (bitDepth !== 8) throw new Error(`Unsupported PNG bit depth: ${String(bitDepth)}`);
      header = {
        width: buf.readUInt32BE(dataStart),
        height: buf.readUInt32BE(dataStart + 4),
        colorType,
        bytesPerPixel: bytesPerPixelForColorType(colorType),
      };
    } else if (kind === "IDAT") {
      idatParts.push(buf.subarray(dataStart, dataEnd));
    } else if (kind === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  if (header === null) throw new Error("PNG missing IHDR chunk");
  return { header, idat: Buffer.concat(idatParts) };
}

function unfilterRow(
  filterType: number,
  raw: Buffer,
  srcOffset: number,
  prevRow: Uint8Array,
  outRow: Uint8Array,
  bpp: number,
): void {
  for (let i = 0; i < outRow.length; i += 1) {
    const byte = raw[srcOffset + i] ?? 0;
    const left = i >= bpp ? (outRow[i - bpp] ?? 0) : 0;
    const up = prevRow[i] ?? 0;
    const upLeft = i >= bpp ? (prevRow[i - bpp] ?? 0) : 0;
    let delta = 0;
    if (filterType === 1) delta = left;
    else if (filterType === 2) delta = up;
    else if (filterType === 3) delta = Math.floor((left + up) / 2);
    else if (filterType === 4) delta = paethPredictor(left, up, upLeft);
    outRow[i] = (byte + delta) & 0xff;
  }
}

function rowToGray(row: Uint8Array, colorType: number, bpp: number, out: Uint8Array, dstOffset: number, width: number): void {
  for (let x = 0; x < width; x += 1) {
    const base = x * bpp;
    let lum: number;
    if (colorType === 0 || colorType === 4) {
      lum = row[base] ?? 255;
    } else {
      const r = row[base] ?? 255;
      const g = row[base + 1] ?? 255;
      const b = row[base + 2] ?? 255;
      lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    }
    if (colorType === 4 || colorType === 6) {
      const alpha = (row[base + bpp - 1] ?? 255) / 255;
      lum = Math.round(lum * alpha + 255 * (1 - alpha));
    }
    out[dstOffset + x] = lum;
  }
}

function decodePngToGray(png: Buffer): GrayImage {
  const { header, idat } = parsePngChunks(png);
  const raw = inflateSync(idat);
  const stride = header.width * header.bytesPerPixel;
  const pixels = new Uint8Array(header.width * header.height);
  let prevRow = new Uint8Array(stride);
  for (let y = 0; y < header.height; y += 1) {
    const rowStart = y * (stride + 1);
    const filterType = raw[rowStart] ?? 0;
    const curRow = new Uint8Array(stride);
    unfilterRow(filterType, raw, rowStart + 1, prevRow, curRow, header.bytesPerPixel);
    rowToGray(curRow, header.colorType, header.bytesPerPixel, pixels, y * header.width, header.width);
    prevRow = curRow;
  }
  return { width: header.width, height: header.height, pixels };
}

interface DarkBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly threshold: number;
}

function computeContrastThreshold(pixels: Uint8Array): number {
  let minLum = 255;
  let maxLum = 0;
  for (const lum of pixels) {
    if (lum < minLum) minLum = lum;
    if (lum > maxLum) maxLum = lum;
  }
  if (maxLum - minLum < 40) throw new Error("QR image has insufficient contrast");
  return Math.floor((minLum + maxLum) / 2);
}

const NEIGHBOR_OFFSETS = [
  [-1, -1],
  [0, -1],
  [1, -1],
  [-1, 0],
  [1, 0],
  [-1, 1],
  [0, 1],
  [1, 1],
] as const;

function tryMarkExterior(
  image: GrayImage,
  threshold: number,
  exterior: Uint8Array,
  queue: number[],
  x: number,
  y: number,
): void {
  if (x < 0 || x >= image.width || y < 0 || y >= image.height) return;
  const idx = y * image.width + x;
  if (exterior[idx] === 1 || (image.pixels[idx] ?? 255) >= threshold) return;
  exterior[idx] = 1;
  queue.push(idx);
}

function markBorderDarkPixels(image: GrayImage, threshold: number): Uint8Array {
  const exterior = new Uint8Array(image.width * image.height);
  const queue: number[] = [];
  for (let x = 0; x < image.width; x += 1) {
    tryMarkExterior(image, threshold, exterior, queue, x, 0);
    tryMarkExterior(image, threshold, exterior, queue, x, image.height - 1);
  }
  for (let y = 1; y < image.height - 1; y += 1) {
    tryMarkExterior(image, threshold, exterior, queue, 0, y);
    tryMarkExterior(image, threshold, exterior, queue, image.width - 1, y);
  }
  for (let head = 0; head < queue.length; head += 1) {
    const idx = queue[head] ?? 0;
    const x = idx % image.width;
    const y = Math.floor(idx / image.width);
    for (const [dx, dy] of NEIGHBOR_OFFSETS) {
      tryMarkExterior(image, threshold, exterior, queue, x + dx, y + dy);
    }
  }
  return exterior;
}

function findRowDarkRange(
  image: GrayImage,
  y: number,
  threshold: number,
  exterior: Uint8Array,
): { readonly minX: number; readonly maxX: number } | null {
  const rowOffset = y * image.width;
  let minX = image.width;
  let maxX = -1;
  for (let x = 0; x < image.width; x += 1) {
    const idx = rowOffset + x;
    if (exterior[idx] === 0 && (image.pixels[idx] ?? 255) < threshold) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
    }
  }
  return maxX >= minX ? { minX, maxX } : null;
}

function findDarkBounds(image: GrayImage): DarkBounds {
  const threshold = computeContrastThreshold(image.pixels);
  const exterior = markBorderDarkPixels(image, threshold);
  let left = image.width;
  let top = image.height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < image.height; y += 1) {
    const range = findRowDarkRange(image, y, threshold, exterior);
    if (range === null) continue;
    left = Math.min(left, range.minX);
    right = Math.max(right, range.maxX);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  if (right <= left || bottom <= top) throw new Error("No dark QR modules found");
  return { left, top, right, bottom, threshold };
}

function measureTopFinderSpan(image: GrayImage, bounds: DarkBounds): number {
  const rowWidth = bounds.right - bounds.left + 1;
  const maxScanRows = Math.min(bounds.top + Math.max(4, Math.floor(rowWidth / 12)), bounds.bottom);
  for (let y = bounds.top; y <= maxScanRows; y += 1) {
    let darkRun = 0;
    for (let x = bounds.left; x <= bounds.right; x += 1) {
      if ((image.pixels[y * image.width + x] ?? 255) < bounds.threshold) darkRun += 1;
      else if (darkRun > 0) break;
    }
    if (darkRun >= 7 && darkRun < rowWidth / 2) return darkRun;
  }
  throw new Error("Could not measure top QR finder pattern width");
}

function sampleMatrixForSize(image: GrayImage, bounds: DarkBounds, size: number): boolean[][] {
  const spanX = bounds.right - bounds.left + 1;
  const spanY = bounds.bottom - bounds.top + 1;
  const cellW = spanX / size;
  const cellH = spanY / size;
  const matrix: boolean[][] = [];
  for (let r = 0; r < size; r += 1) {
    const row: boolean[] = [];
    const cy = Math.floor(bounds.top + (r + 0.5) * cellH);
    for (let c = 0; c < size; c += 1) {
      const cx = Math.floor(bounds.left + (c + 0.5) * cellW);
      const lum = image.pixels[cy * image.width + cx] ?? 255;
      row.push(lum < bounds.threshold);
    }
    matrix.push(row);
  }
  return matrix;
}

function isFinderAt(matrix: readonly (readonly boolean[])[], top: number, left: number): boolean {
  for (let dr = 0; dr < 7; dr += 1) {
    for (let dc = 0; dc < 7; dc += 1) {
      const onOuter = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const onInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      const expected = onOuter || onInner;
      if (matrix[top + dr]?.[left + dc] !== expected) return false;
    }
  }
  return true;
}

function hasValidFindersAndTiming(matrix: readonly (readonly boolean[])[]): boolean {
  const n = matrix.length;
  if (!isFinderAt(matrix, 0, 0) || !isFinderAt(matrix, 0, n - 7) || !isFinderAt(matrix, n - 7, 0)) {
    return false;
  }
  for (let i = 8; i < n - 8; i += 1) {
    const expected = i % 2 === 0;
    if (matrix[6]?.[i] !== expected || matrix[i]?.[6] !== expected) return false;
  }
  return true;
}

export function extractQrMatrixFromPng(png: Buffer): readonly (readonly boolean[])[] {
  const image = decodePngToGray(png);
  const bounds = findDarkBounds(image);
  const spanX = bounds.right - bounds.left + 1;
  const finderSpan = measureTopFinderSpan(image, bounds);
  const estimatedSize = Math.round((spanX * 7) / finderSpan);
  const candidates: number[] = [];
  for (let version = 1; version <= 15; version += 1) {
    candidates.push(version * 4 + 17);
  }
  candidates.sort((a, b) => Math.abs(a - estimatedSize) - Math.abs(b - estimatedSize));
  for (const size of candidates) {
    const matrix = sampleMatrixForSize(image, bounds, size);
    if (hasValidFindersAndTiming(matrix)) return matrix;
  }
  throw new Error(`Could not lock QR grid (estimated size ${String(estimatedSize)})`);
}
