export type QrEccLevel = "L" | "M" | "Q" | "H";

export interface QrEcSpec {
  readonly ecPerBlock: number;
  readonly g1Count: number;
  readonly g1Data: number;
  readonly g2Count: number;
  readonly g2Data: number;
}

export const QR_ALIGNMENT_CENTERS: Readonly<Record<number, readonly number[]>> = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
  11: [6, 30, 54],
  12: [6, 32, 58],
  13: [6, 34, 62],
  14: [6, 26, 46, 66],
  15: [6, 26, 48, 70],
};

// [ecPerBlock, g1Count, g1Data, g2Count, g2Data] per ISO/IEC 18004 Table 9, Versions 1..12.
type RawEcTuple = readonly [number, number, number, number, number];

const EC_TABLE_RAW: Readonly<Record<number, Readonly<Record<QrEccLevel, RawEcTuple>>>> = {
  1: { L: [7, 1, 19, 0, 0], M: [10, 1, 16, 0, 0], Q: [13, 1, 13, 0, 0], H: [17, 1, 9, 0, 0] },
  2: { L: [10, 1, 34, 0, 0], M: [16, 1, 28, 0, 0], Q: [22, 1, 22, 0, 0], H: [28, 1, 16, 0, 0] },
  3: { L: [15, 1, 55, 0, 0], M: [26, 1, 44, 0, 0], Q: [18, 2, 17, 0, 0], H: [22, 2, 13, 0, 0] },
  4: { L: [20, 1, 80, 0, 0], M: [18, 2, 32, 0, 0], Q: [26, 2, 24, 0, 0], H: [16, 4, 9, 0, 0] },
  5: { L: [26, 1, 108, 0, 0], M: [24, 2, 43, 0, 0], Q: [18, 2, 15, 2, 16], H: [22, 2, 11, 2, 12] },
  6: { L: [18, 2, 68, 0, 0], M: [16, 4, 27, 0, 0], Q: [24, 4, 19, 0, 0], H: [28, 4, 15, 0, 0] },
  7: { L: [20, 2, 78, 0, 0], M: [18, 4, 31, 0, 0], Q: [18, 2, 14, 4, 15], H: [26, 4, 13, 1, 14] },
  8: { L: [24, 2, 97, 0, 0], M: [22, 2, 38, 2, 39], Q: [22, 4, 18, 2, 19], H: [26, 4, 14, 2, 15] },
  9: { L: [30, 2, 116, 0, 0], M: [22, 3, 36, 2, 37], Q: [20, 4, 16, 4, 17], H: [24, 4, 12, 4, 13] },
  10: { L: [18, 2, 68, 2, 69], M: [26, 4, 43, 1, 44], Q: [24, 6, 19, 2, 20], H: [28, 6, 15, 2, 16] },
  11: { L: [20, 4, 81, 0, 0], M: [30, 1, 50, 4, 51], Q: [28, 4, 22, 4, 23], H: [24, 3, 12, 8, 13] },
  12: { L: [24, 2, 92, 2, 93], M: [22, 6, 36, 2, 37], Q: [26, 4, 20, 6, 21], H: [28, 7, 14, 4, 15] },
};

export function lookupQrEcSpec(version: number, ecc: QrEccLevel): QrEcSpec {
  const versionRow = EC_TABLE_RAW[version];
  if (versionRow === undefined) {
    throw new Error(`Unsupported QR version: ${String(version)}`);
  }
  const [ecPerBlock, g1Count, g1Data, g2Count, g2Data] = versionRow[ecc];
  return { ecPerBlock, g1Count, g1Data, g2Count, g2Data };
}

function encodeFormatInfo(data5: number): number {
  let rem = data5 << 10;
  for (let i = 4; i >= 0; i -= 1) {
    if ((rem & (1 << (i + 10))) !== 0) rem ^= 0x537 << i;
  }
  return ((data5 << 10) | rem) ^ 0x5412;
}

function popcount15(n: number): number {
  let v = n;
  let count = 0;
  while (v !== 0) {
    count += v & 1;
    v >>>= 1;
  }
  return count;
}

const ECC_BITS_MAP: readonly QrEccLevel[] = ["M", "L", "H", "Q"];

export function decodeFormatBits(raw1: number, raw2: number): { readonly ecc: QrEccLevel; readonly mask: number } {
  let bestDist = 99;
  let bestData = -1;
  for (let data5 = 0; data5 < 32; data5 += 1) {
    const valid = encodeFormatInfo(data5);
    const dist = Math.min(popcount15(raw1 ^ valid), popcount15(raw2 ^ valid));
    if (dist < bestDist) {
      bestDist = dist;
      bestData = data5;
    }
  }
  if (bestDist > 3 || bestData < 0) {
    throw new Error("Could not decode QR format information");
  }
  const ecc = ECC_BITS_MAP[(bestData >> 3) & 3] ?? "M";
  return { ecc, mask: bestData & 7 };
}

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
let gfVal = 1;
for (let i = 0; i < 255; i += 1) {
  GF_EXP[i] = gfVal;
  GF_LOG[gfVal] = i;
  gfVal <<= 1;
  if ((gfVal & 0x100) !== 0) gfVal ^= 0x11d;
}
for (let i = 255; i < 512; i += 1) {
  GF_EXP[i] = GF_EXP[i - 255] ?? 0;
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0;
}

export function verifyReedSolomonBlock(block: readonly number[], ecCount: number): boolean {
  for (let i = 0; i < ecCount; i += 1) {
    const root = GF_EXP[i] ?? 1;
    let evalSum = 0;
    for (const byte of block) {
      evalSum = gfMul(evalSum, root) ^ byte;
    }
    if (evalSum !== 0) return false;
  }
  return true;
}
