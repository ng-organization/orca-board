/**
 * Fixture for the stricter owner-quote scoring tests. Everything is made up.
 */
import { tokenizeMixedUnits } from "../index.ts";

export interface LinkRule {
  readonly shingleK: number;
  readonly maxGapTokens: number;
}

export const DEFAULT_LINK_RULE: LinkRule = { shingleK: 6, maxGapTokens: 3 };

/** Made-up Han text. */
export function freshText(): (length: number) => string {
  let next = 0x4e00;
  return (length) => Array.from({ length }, () => String.fromCodePoint(next++)).join("");
}

export function unitsOf(text: string): number {
  return tokenizeMixedUnits(text).reduce((total, token) => total + token.weight, 0);
}

interface Hit {
  readonly q: number;
  readonly d: number;
}

function canFollow(hit: Hit, prev: Hit, rule: LinkRule): boolean {
  if (hit.q < prev.q || hit.d < prev.d) return false;
  const qGap = hit.q - (prev.q + rule.shingleK);
  const dGap = hit.d - (prev.d + rule.shingleK);
  if (qGap <= rule.maxGapTokens && dGap <= rule.maxGapTokens) return true;
  const oneSided = Math.max(rule.maxGapTokens * 2, 6);
  return (dGap <= 1 && qGap <= oneSided) || (qGap <= 1 && dGap <= oneSided);
}

function shinglesOf(text: string, k: number): readonly string[] {
  const words = tokenizeMixedUnits(text).map((token) => token.norm);
  const starts = words.slice(0, Math.max(0, words.length - k + 1)).keys();
  return Array.from(starts, (at) => words.slice(at, at + k).join(" "));
}

function hitsOf(message: string, sent: string, k: number): readonly Hit[] {
  const said = shinglesOf(message, k);
  return shinglesOf(sent, k).flatMap((shingle, q) =>
    said.flatMap((other, d) => (other === shingle ? [{ q, d }] : [])),
  );
}

function scoreOneMessage(message: string, sent: string, rule: LinkRule): number {
  const weights = tokenizeMixedUnits(sent).map((token) => token.weight);
  const units = (from: number, to: number): number =>
    weights.slice(from, to).reduce<number>((total, weight) => total + weight, 0);
  const hits = hitsOf(message, sent, rule.shingleK);
  const best: number[] = [];
  for (const [index, hit] of hits.entries()) {
    const end = hit.q + rule.shingleK;
    const linked = hits.slice(0, index).map((prev, at) =>
      canFollow(hit, prev, rule) ? (best[at] ?? 0) + units(Math.max(hit.q, prev.q + rule.shingleK), end) : 0,
    );
    best.push(linked.reduce((a, b) => Math.max(a, b), units(hit.q, end)));
  }
  return best.reduce((a, b) => Math.max(a, b), 0);
}

export function expectedScore(said: readonly string[], sent: string, rule: LinkRule = DEFAULT_LINK_RULE): number {
  return said.reduce((top, message) => Math.max(top, scoreOneMessage(message, sent, rule)), 0);
}

/** A small seeded generator (mulberry32): the same seed always yields the same samples. */
export function seeded(seed: number): (below: number) => number {
  let state = seed >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296) * below);
  };
}
