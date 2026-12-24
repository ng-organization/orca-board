import { buildShingleKey, stripCodeForProse, sumRangeUnits, tokenizeMixedUnits, type QuoteToken } from "../shared/owner-quote-tokens.ts";
import { holdReleaseToOriginals, scoreBeyondPublicMain, type PublicMainPostingLookup } from "./public-main-mask.ts";

export { buildShingleKey, stripCodeForProse, tokenizeMixedUnits, type QuoteToken };

export const DEFAULT_OWNER_QUOTE_PROSE_THRESHOLD_UNITS = 20;
export const DEFAULT_OWNER_QUOTE_UNSTRIPPED_THRESHOLD_UNITS = 36;
export const DEFAULT_OWNER_QUOTE_SHINGLE_K = 6;
export const DEFAULT_OWNER_QUOTE_MAX_GAP_TOKENS = 3;

export interface OwnerQuoteMatcherOptions {
  readonly proseThresholdUnits?: number;
  readonly unstrippedThresholdUnits?: number;
  readonly shingleK?: number;
  readonly maxGapTokens?: number;
  readonly maxCorpusMessages?: number;
}

export interface OwnerQuoteCheckResult {
  readonly matched: boolean;
  readonly mode: "prose" | "unstripped" | null;
  readonly proseScoreUnits: number;
  readonly unstrippedScoreUnits: number;
}

export interface ShinglePosting {
  readonly docIdx: number;
  readonly pos: number;
}

interface ShingleHit {
  readonly queryPos: number;
  readonly docPos: number;
}

const DEFAULT_MAX_CORPUS_MESSAGES = 2000;

function widestGap(maxGapTokens: number): number {
  return Math.max(maxGapTokens * 2, 6);
}

function canExtendMatchChain(
  hit: ShingleHit,
  prevQ: number,
  prevD: number,
  shingleK: number,
  maxGapTokens: number,
): boolean {
  if (hit.queryPos < prevQ || hit.docPos < prevD) return false;
  const qGap = hit.queryPos - (prevQ + shingleK);
  const dGap = hit.docPos - (prevD + shingleK);
  if (qGap <= maxGapTokens && dGap <= maxGapTokens) return true;
  // Allow bridging a short one-sided parenthetical insertion or deletion (up to 6 tokens)
  // when the opposite side remains contiguous (gap <= 1).
  const oneSidedMaxGap = widestGap(maxGapTokens);
  if (dGap <= 1 && qGap <= oneSidedMaxGap) return true;
  if (qGap <= 1 && dGap <= oneSidedMaxGap) return true;
  return false;
}

export type OwnerQuotePass = "prose" | "raw";
export type OwnerQuotePostingLookup = (shingleKey: string, pass: OwnerQuotePass) => readonly ShinglePosting[] | undefined;

export interface InspectOwnerQuoteParams {
  readonly text: string;
  readonly lookupPostings: OwnerQuotePostingLookup;
  readonly lookupPublicMainPostings?: PublicMainPostingLookup;
  readonly publicMainThresholdUnits?: number;
  readonly proseThresholdUnits?: number;
  readonly unstrippedThresholdUnits?: number;
  readonly shingleK?: number;
  readonly maxGapTokens?: number;
}

function scoreSortedHitsForDoc(
  queryTokens: readonly QuoteToken[],
  hits: readonly ShingleHit[],
  shingleK: number,
  maxGapTokens: number,
): number {
  let bestUnits = 0;
  let matchedUnits = 0;
  let coveredEndQ = -1;
  let prevQ = -1;
  let prevD = -1;

  for (const hit of hits) {
    const hitEndQ = hit.queryPos + shingleK;
    if (prevQ >= 0 && canExtendMatchChain(hit, prevQ, prevD, shingleK, maxGapTokens)) {
      const addStart = Math.max(hit.queryPos, coveredEndQ);
      if (hitEndQ > addStart) {
        matchedUnits += sumRangeUnits(queryTokens, addStart, hitEndQ);
        coveredEndQ = hitEndQ;
      }
      prevQ = hit.queryPos;
      prevD = hit.docPos;
    } else {
      bestUnits = Math.max(bestUnits, matchedUnits);
      matchedUnits = sumRangeUnits(queryTokens, hit.queryPos, hitEndQ);
      coveredEndQ = hitEndQ;
      prevQ = hit.queryPos;
      prevD = hit.docPos;
    }
  }
  return Math.max(bestUnits, matchedUnits);
}

function scoreHitsByDoc(
  queryTokens: readonly QuoteToken[],
  hitsByDoc: ReadonlyMap<number, ShingleHit[]>,
  shingleK: number,
  maxGapTokens: number,
): number {
  let maxScore = 0;
  for (const hits of hitsByDoc.values()) {
    hits.sort((a, b) => (a.queryPos !== b.queryPos ? a.queryPos - b.queryPos : a.docPos - b.docPos));
    const score = scoreSortedHitsForDoc(queryTokens, hits, shingleK, maxGapTokens);
    if (score > maxScore) maxScore = score;
  }
  return maxScore;
}

function measureTokens(
  queryTokens: readonly QuoteToken[],
  pass: OwnerQuotePass,
  lookupPostings: OwnerQuotePostingLookup,
  shingleK: number,
  maxGapTokens: number,
): { readonly score: number; readonly hitsByDoc: ReadonlyMap<number, readonly ShingleHit[]> } {
  const hitsByDoc = new Map<number, ShingleHit[]>();
  const lastStart = queryTokens.length - shingleK;
  for (let qPos = 0; qPos <= lastStart; qPos += 1) {
    const postings = lookupPostings(buildShingleKey(queryTokens, qPos, shingleK), pass);
    if (postings === undefined || postings.length === 0) continue;
    for (const posting of postings) {
      let list = hitsByDoc.get(posting.docIdx);
      if (list === undefined) {
        list = [];
        hitsByDoc.set(posting.docIdx, list);
      }
      list.push({ queryPos: qPos, docPos: posting.pos });
    }
  }
  return { score: scoreHitsByDoc(queryTokens, hitsByDoc, shingleK, maxGapTokens), hitsByDoc };
}

function scorePassWithOptionalPublicMain(params: {
  readonly text: string;
  readonly originalText: string;
  readonly tokens: readonly QuoteToken[];
  readonly pass: OwnerQuotePass;
  readonly passThreshold: number;
  readonly publicMainThreshold: number;
  readonly lookupPostings: OwnerQuotePostingLookup;
  readonly lookupPublicMainPostings: PublicMainPostingLookup | undefined;
  readonly shingleK: number;
  readonly maxGapTokens: number;
}): number {
  const { pass, passThreshold, lookupPostings, lookupPublicMainPostings, shingleK, maxGapTokens } = params;
  const measure = (tokens: readonly QuoteToken[]): ReturnType<typeof measureTokens> =>
    measureTokens(tokens, pass, lookupPostings, shingleK, maxGapTokens);
  const unmaskedScore = measure(params.tokens).score;
  if (unmaskedScore < passThreshold || lookupPublicMainPostings === undefined) {
    return unmaskedScore;
  }
  return scoreBeyondPublicMain({
    text: params.text, originalText: params.originalText, tokens: params.tokens, pass, lookupPublicMainPostings, shingleK,
    bridge: widestGap(maxGapTokens), passThreshold, publicMainThreshold: params.publicMainThreshold,
    unmaskedScore, measure,
  });
}

/**
 * Runs the two-pass (prose-stripped, then unstripped fallback) owner-quote
 * inspection against any posting-list backend (in-memory map or hash cache),
 * subtracting verbatim spans (>= publicMainThresholdUnits) from public main.
 */
function judgeBothPasses(params: InspectOwnerQuoteParams): OwnerQuoteCheckResult {
  const proseThreshold = params.proseThresholdUnits ?? DEFAULT_OWNER_QUOTE_PROSE_THRESHOLD_UNITS;
  const unstrippedThreshold = params.unstrippedThresholdUnits ?? DEFAULT_OWNER_QUOTE_UNSTRIPPED_THRESHOLD_UNITS;
  const publicMainThreshold = params.publicMainThresholdUnits ?? proseThreshold;
  const shingleK = params.shingleK ?? DEFAULT_OWNER_QUOTE_SHINGLE_K;
  const maxGapTokens = params.maxGapTokens ?? DEFAULT_OWNER_QUOTE_MAX_GAP_TOKENS;

  const proseText = stripCodeForProse(params.text);
  const proseScoreUnits = scorePassWithOptionalPublicMain({
    text: proseText,
    originalText: params.text,
    tokens: tokenizeMixedUnits(proseText),
    pass: "prose",
    passThreshold: proseThreshold,
    publicMainThreshold,
    lookupPostings: params.lookupPostings,
    lookupPublicMainPostings: params.lookupPublicMainPostings,
    shingleK,
    maxGapTokens,
  });
  if (proseScoreUnits >= proseThreshold) {
    return { matched: true, mode: "prose", proseScoreUnits, unstrippedScoreUnits: proseScoreUnits };
  }
  const rawTokens = tokenizeMixedUnits(params.text);
  const unstrippedScoreUnits = scorePassWithOptionalPublicMain({
    text: params.text,
    originalText: params.text,
    tokens: rawTokens,
    pass: "raw",
    passThreshold: unstrippedThreshold,
    publicMainThreshold,
    lookupPostings: params.lookupPostings,
    lookupPublicMainPostings: params.lookupPublicMainPostings,
    shingleK,
    maxGapTokens,
  });
  if (unstrippedScoreUnits >= unstrippedThreshold) {
    return { matched: true, mode: "unstripped", proseScoreUnits, unstrippedScoreUnits };
  }
  return { matched: false, mode: null, proseScoreUnits, unstrippedScoreUnits };
}

export function inspectTextWithPostingLookup(params: InspectOwnerQuoteParams): OwnerQuoteCheckResult {
  const shingleK = params.shingleK ?? DEFAULT_OWNER_QUOTE_SHINGLE_K;
  const maxGapTokens = params.maxGapTokens ?? DEFAULT_OWNER_QUOTE_MAX_GAP_TOKENS;
  return holdReleaseToOriginals({
    check: params, judge: judgeBothPasses, shingleK, bridge: widestGap(maxGapTokens),
    hitsAsSaid: (tokens) => measureTokens(tokens, "raw", params.lookupPostings, shingleK, maxGapTokens).hitsByDoc.values(),
    line: params.proseThresholdUnits ?? DEFAULT_OWNER_QUOTE_PROSE_THRESHOLD_UNITS,
  });
}

function indexMessageTokens(
  docIdx: number,
  tokens: readonly QuoteToken[],
  shingleK: number,
  index: Map<string, ShinglePosting[]>,
): void {
  if (tokens.length < shingleK) return;
  const lastStart = tokens.length - shingleK;
  for (let pos = 0; pos <= lastStart; pos += 1) {
    const key = buildShingleKey(tokens, pos, shingleK);
    let list = index.get(key);
    if (list === undefined) {
      list = [];
      index.set(key, list);
    }
    list.push({ docIdx, pos });
  }
}

export interface OwnerQuoteMatcher {
  readonly proseThresholdUnits: number;
  readonly unstrippedThresholdUnits: number;
  addOwnerMessage(text: string): void;
  replaceOwnerMessages(messages: readonly string[]): void;
  getMessageCount(): number;
  inspect(text: string): OwnerQuoteCheckResult;
}

class OwnerQuoteMatcherImpl implements OwnerQuoteMatcher {
  readonly proseThresholdUnits: number;
  readonly unstrippedThresholdUnits: number;
  private readonly shingleK: number;
  private readonly maxGapTokens: number;
  private readonly maxCorpusMessages: number;
  private messages: string[] = [];
  private proseIndex = new Map<string, ShinglePosting[]>();
  private rawIndex = new Map<string, ShinglePosting[]>();

  constructor(options?: OwnerQuoteMatcherOptions) {
    this.proseThresholdUnits = options?.proseThresholdUnits ?? DEFAULT_OWNER_QUOTE_PROSE_THRESHOLD_UNITS;
    this.unstrippedThresholdUnits = options?.unstrippedThresholdUnits ?? DEFAULT_OWNER_QUOTE_UNSTRIPPED_THRESHOLD_UNITS;
    this.shingleK = options?.shingleK ?? DEFAULT_OWNER_QUOTE_SHINGLE_K;
    this.maxGapTokens = options?.maxGapTokens ?? DEFAULT_OWNER_QUOTE_MAX_GAP_TOKENS;
    this.maxCorpusMessages = options?.maxCorpusMessages ?? DEFAULT_MAX_CORPUS_MESSAGES;
  }

  private rebuildAll(): void {
    this.proseIndex = new Map();
    this.rawIndex = new Map();
    for (let docIdx = 0; docIdx < this.messages.length; docIdx += 1) {
      const msg = this.messages[docIdx] ?? "";
      indexMessageTokens(docIdx, tokenizeMixedUnits(stripCodeForProse(msg)), this.shingleK, this.proseIndex);
      indexMessageTokens(docIdx, tokenizeMixedUnits(msg), this.shingleK, this.rawIndex);
    }
  }

  addOwnerMessage(text: string): void {
    const trimmed = text.trim();
    if (trimmed.length === 0) return;
    if (this.messages.length >= this.maxCorpusMessages) {
      this.messages = [...this.messages.slice(-(this.maxCorpusMessages - 1)), trimmed];
      this.rebuildAll();
      return;
    }
    const docIdx = this.messages.length;
    this.messages.push(trimmed);
    indexMessageTokens(docIdx, tokenizeMixedUnits(stripCodeForProse(trimmed)), this.shingleK, this.proseIndex);
    indexMessageTokens(docIdx, tokenizeMixedUnits(trimmed), this.shingleK, this.rawIndex);
  }

  replaceOwnerMessages(messages: readonly string[]): void {
    const nonEmpty = messages.map((m) => m.trim()).filter((m) => m.length > 0);
    this.messages = nonEmpty.slice(-this.maxCorpusMessages);
    this.rebuildAll();
  }

  getMessageCount(): number {
    return this.messages.length;
  }

  inspect(text: string): OwnerQuoteCheckResult {
    return inspectTextWithPostingLookup({
      text,
      proseThresholdUnits: this.proseThresholdUnits,
      unstrippedThresholdUnits: this.unstrippedThresholdUnits,
      shingleK: this.shingleK,
      maxGapTokens: this.maxGapTokens,
      lookupPostings: (key, pass) =>
        pass === "prose" ? this.proseIndex.get(key) : this.rawIndex.get(key),
    });
  }
}

export function createOwnerQuoteMatcher(options?: OwnerQuoteMatcherOptions): OwnerQuoteMatcher {
  return new OwnerQuoteMatcherImpl(options);
}
