import { randomBytes } from "node:crypto";
import { buildShingleKey, stripCodeForProse, tokenizeMixedUnits, type QuoteToken } from "../shared/owner-quote-tokens.ts";

export const SHINGLE_HASH_KEY_BYTES = 16;
export const PASS_BOTH = 0;
export const PASS_PROSE_ONLY = 1;
export const PASS_RAW_ONLY = 2;
const BLOOM_MIN_POSTINGS = 20_000;
const BLOOM_MIN_BYTES = 64 * 1024;
const BLOOM_MAX_BYTES = 4 * 1024 * 1024;

export interface ShingleHashSeed {
  readonly s0: number;
  readonly s1: number;
  readonly s2: number;
  readonly s3: number;
}

interface PreparedPosting {
  readonly hash: bigint;
  readonly pass: number;
  readonly pos: number;
}

export interface PreparedDoc {
  readonly atMs: number;
  readonly hasTimestamp: boolean;
  readonly postings: readonly PreparedPosting[];
}

export interface PostingInsertRow {
  readonly hash: bigint;
  readonly pass: number;
  readonly docId: number;
  readonly pos: number;
}

export function generateShingleHashKey(): Buffer {
  return randomBytes(SHINGLE_HASH_KEY_BYTES);
}

export function createShingleHashSeed(keyBytes: Uint8Array): ShingleHashSeed {
  if (keyBytes.byteLength !== SHINGLE_HASH_KEY_BYTES) {
    throw new Error("Invalid shingle hash key length");
  }
  const view = new DataView(keyBytes.buffer, keyBytes.byteOffset, keyBytes.byteLength);
  return {
    s0: view.getUint32(0, true),
    s1: view.getUint32(4, true),
    s2: view.getUint32(8, true),
    s3: view.getUint32(12, true),
  };
}

export function areSeedsEqual(a: ShingleHashSeed, b: ShingleHashSeed): boolean {
  return a.s0 === b.s0 && a.s1 === b.s1 && a.s2 === b.s2 && a.s3 === b.s3;
}

export function comparePostingHashOrder(a: PostingInsertRow, b: PostingInsertRow): number {
  if (a.hash < b.hash) return -1;
  return a.hash > b.hash ? 1 : 0;
}

/**
 * Computes a keyed 64-bit signed integer hash for a shingle key so that no
 * plaintext shingle tokens are ever written to disk.
 */
export function hashShingleToInt64(shingleKey: string, seed: ShingleHashSeed): bigint {
  let h1 = (seed.s0 ^ 0x9e3779b9) >>> 0;
  let h2 = (seed.s1 ^ 0x85ebca6b) >>> 0;
  for (let i = 0; i < shingleKey.length; i += 1) {
    const code = shingleKey.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x85ebca6b) >>> 0;
    h2 = Math.imul(h2 ^ ((code << 7) | (code >>> 25)), 0xc2b2ae35) >>> 0;
    const prev = h1;
    h1 = (((h1 << 13) | (h1 >>> 19)) ^ h2) >>> 0;
    h2 = (((h2 << 17) | (h2 >>> 15)) ^ prev) >>> 0;
  }
  h1 = Math.imul((h1 ^ seed.s2 ^ shingleKey.length) >>> 0, 0x85ebca6b) >>> 0;
  h2 = Math.imul((h2 ^ seed.s3 ^ Math.imul(shingleKey.length, 31)) >>> 0, 0xc2b2ae35) >>> 0;
  h1 = (h1 ^ (h1 >>> 16) ^ h2) >>> 0;
  h2 = (h2 ^ (h2 >>> 16) ^ h1) >>> 0;
  const signedHi = h2 | 0;
  return (BigInt(signedHi) << 32n) | BigInt(h1);
}

export function areTokenStreamsEqual(a: readonly QuoteToken[], b: readonly QuoteToken[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i];
    const right = b[i];
    if (left === undefined || right === undefined) return false;
    if (left.norm !== right.norm || left.weight !== right.weight) return false;
  }
  return true;
}

function appendHashedStream(
  tokens: readonly QuoteToken[],
  pass: number,
  seed: ShingleHashSeed,
  shingleK: number,
  out: PreparedPosting[],
): void {
  if (tokens.length < shingleK) return;
  const lastStart = tokens.length - shingleK;
  for (let pos = 0; pos <= lastStart; pos += 1) {
    out.push({ hash: hashShingleToInt64(buildShingleKey(tokens, pos, shingleK), seed), pass, pos });
  }
}

export function prepareHashedMessageDocs(
  messages: readonly { readonly text: string; readonly atMs: number; readonly hasTimestamp: boolean }[],
  seed: ShingleHashSeed,
  shingleK: number,
): { readonly docs: readonly PreparedDoc[]; readonly postingCount: number } {
  const docs: PreparedDoc[] = [];
  let postingCount = 0;
  for (const rawMessage of messages) {
    const trimmed = rawMessage.text.trim();
    if (trimmed.length === 0) continue;
    const proseTokens = tokenizeMixedUnits(stripCodeForProse(trimmed));
    const rawTokens = tokenizeMixedUnits(trimmed);
    if (proseTokens.length < shingleK && rawTokens.length < shingleK) continue;
    const postings: PreparedPosting[] = [];
    if (areTokenStreamsEqual(proseTokens, rawTokens)) {
      appendHashedStream(proseTokens, PASS_BOTH, seed, shingleK, postings);
    } else {
      appendHashedStream(proseTokens, PASS_PROSE_ONLY, seed, shingleK, postings);
      appendHashedStream(rawTokens, PASS_RAW_ONLY, seed, shingleK, postings);
    }
    postingCount += postings.length;
    docs.push({ atMs: rawMessage.atMs, hasTimestamp: rawMessage.hasTimestamp, postings });
  }
  return { docs, postingCount };
}

export function isValidBloomByteLength(byteLength: number): boolean {
  if (byteLength < BLOOM_MIN_BYTES || byteLength > BLOOM_MAX_BYTES) return false;
  return (byteLength & (byteLength - 1)) === 0;
}

export function computeTargetBloomBytes(postingCount: number): number {
  if (postingCount < BLOOM_MIN_POSTINGS) return 0;
  let size = BLOOM_MIN_BYTES;
  const desired = postingCount * 2;
  while (size < desired && size < BLOOM_MAX_BYTES) {
    size *= 2;
  }
  return size;
}

function bloomBitPositions(hash: bigint, bitMask: bigint): readonly [number, number, number] {
  const u = BigInt.asUintN(64, hash);
  return [Number(u & bitMask), Number((u >> 21n) & bitMask), Number((u >> 42n) & bitMask)];
}

export function bloomAddHash(bloom: Uint8Array, hash: bigint): void {
  const bitMask = BigInt(bloom.byteLength * 8 - 1);
  const [b1, b2, b3] = bloomBitPositions(hash, bitMask);
  bloom[b1 >>> 3] = (bloom[b1 >>> 3] ?? 0) | (1 << (b1 & 7));
  bloom[b2 >>> 3] = (bloom[b2 >>> 3] ?? 0) | (1 << (b2 & 7));
  bloom[b3 >>> 3] = (bloom[b3 >>> 3] ?? 0) | (1 << (b3 & 7));
}

export function bloomMayContainHash(bloom: Uint8Array, hash: bigint): boolean {
  const bitMask = BigInt(bloom.byteLength * 8 - 1);
  const [b1, b2, b3] = bloomBitPositions(hash, bitMask);
  return (
    (((bloom[b1 >>> 3] ?? 0) >>> (b1 & 7)) & 1) === 1 &&
    (((bloom[b2 >>> 3] ?? 0) >>> (b2 & 7)) & 1) === 1 &&
    (((bloom[b3 >>> 3] ?? 0) >>> (b3 & 7)) & 1) === 1
  );
}
