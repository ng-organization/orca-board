/**
 * 改严之前的算分，只给比对测试当基准。原话、样本都是现造的。
 */
import { buildShingleKey, tokenizeMixedUnits, type QuoteToken } from "../index.ts";
import { collectShingleHits, type ShingleHit, type ShinglePosting } from "../shared/owner-quote-hits.ts";

const K = 6;

function indexOfSaid(said: readonly string[]): ReadonlyMap<string, readonly ShinglePosting[]> {
  const index = new Map<string, ShinglePosting[]>();
  for (const [docIdx, message] of said.entries()) {
    const tokens = tokenizeMixedUnits(message);
    for (let pos = 0; pos + K <= tokens.length; pos += 1) {
      const key = buildShingleKey(tokens, pos, K);
      index.set(key, [...(index.get(key) ?? []), { docIdx, pos }]);
    }
  }
  return index;
}

function chainBefore(tokens: readonly QuoteToken[], hits: readonly ShingleHit[]): number {
  let top = 0;
  let units = 0;
  let covered = 0;
  let last: ShingleHit | undefined;
  for (const hit of hits) {
    const q = hit.queryPos - ((last?.queryPos ?? 0) + K);
    const d = hit.docPos - ((last?.docPos ?? 0) + K);
    const linked = last !== undefined && hit.queryPos >= last.queryPos && hit.docPos >= last.docPos &&
      ((q <= 3 && d <= 3) || (d <= 1 && q <= 6) || (q <= 1 && d <= 6));
    if (!linked) {
      units = 0;
      covered = hit.queryPos;
    }
    for (covered = Math.max(covered, hit.queryPos); covered < hit.queryPos + K; covered += 1) units += tokens[covered]?.weight ?? 0;
    top = Math.max(top, units);
    last = hit;
  }
  return top;
}

export function scoreBefore(said: readonly string[], sent: string): number {
  const tokens = tokenizeMixedUnits(sent);
  const index = indexOfSaid(said);
  let top = 0;
  for (const hits of collectShingleHits(tokens, K, (key) => index.get(key)).values()) {
    hits.sort((a, b) => (a.queryPos === b.queryPos ? a.docPos - b.docPos : a.queryPos - b.queryPos));
    top = Math.max(top, chainBefore(tokens, hits));
  }
  return top;
}
