/**
 * Collects where the text's shingles occur in the owner's messages, under a ceiling:
 * memory and time grow with the number of hits, so past it the check refuses.
 */
import { buildShingleKey, type QuoteToken } from "./owner-quote-tokens.ts";

/** Most hits one pass may collect, over all messages together. */
export const MAX_OWNER_QUOTE_HITS = 4_000_000;

export interface ShinglePosting {
  readonly docIdx: number;
  readonly pos: number;
}

export interface ShingleHit {
  readonly queryPos: number;
  readonly docPos: number;
}

/** Too repetitive to check, which callers must treat as blocked. Carries no checked content. */
export class OwnerQuoteTooRepetitiveError extends Error {
  /** Which outgoing item it was, once a caller that knows has said so. */
  readonly where: string | undefined;

  constructor(where?: string) {
    super("too_repetitive");
    this.name = "OwnerQuoteTooRepetitiveError";
    this.where = where;
  }
}

export function collectShingleHits(
  queryTokens: readonly QuoteToken[],
  shingleK: number,
  lookup: (shingleKey: string) => readonly ShinglePosting[] | undefined,
): Map<number, ShingleHit[]> {
  const hitsByDoc = new Map<number, ShingleHit[]>();
  const lastStart = queryTokens.length - shingleK;
  let total = 0;
  for (let qPos = 0; qPos <= lastStart; qPos += 1) {
    const postings = lookup(buildShingleKey(queryTokens, qPos, shingleK));
    if (postings === undefined) continue;
    total += postings.length;
    // Counted before they are kept: by the time they are all in memory it is too late.
    if (total > MAX_OWNER_QUOTE_HITS) throw new OwnerQuoteTooRepetitiveError();
    for (const posting of postings) {
      let list = hitsByDoc.get(posting.docIdx);
      if (list === undefined) {
        list = [];
        hitsByDoc.set(posting.docIdx, list);
      }
      list.push({ queryPos: qPos, docPos: posting.pos });
    }
  }
  return hitsByDoc;
}
