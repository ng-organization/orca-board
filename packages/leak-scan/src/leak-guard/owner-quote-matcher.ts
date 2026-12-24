import { buildShingleKey, stripCodeForProse, tokenizeMixedUnits, type QuoteToken } from "../shared/owner-quote-tokens.ts";
import { collectShingleHits, type ShingleHit, type ShinglePosting } from "../shared/owner-quote-hits.ts";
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

export type { ShinglePosting };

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

/** The hits sharing one query position: `[start, end)` in the sorted list. */
interface HitRow {
  readonly queryPos: number;
  readonly start: number;
  end: number;
  cursor: number;
}

/** What linking a hit to the earlier ones needs. `best[i]` is the most units a chain ending at hit `i` covers. */
interface ChainState {
  readonly hits: readonly ShingleHit[];
  readonly best: Int32Array;
  readonly unitsBefore: Int32Array;
  readonly shingleK: number;
  readonly maxGapTokens: number;
}

/** The most units `hit` reaches by continuing a hit of `row`; 0 if it can continue none. */
function continueRow(state: ChainState, row: HitRow, hit: ShingleHit): number {
  const { hits, best, unitsBefore, shingleK, maxGapTokens } = state;
  const lowest = hit.docPos - shingleK - widestGap(maxGapTokens);
  while (row.cursor < row.end && (hits[row.cursor]?.docPos ?? 0) < lowest) row.cursor += 1;
  const end = unitsBefore[hit.queryPos + shingleK] ?? 0;
  let units = 0;
  for (let at = row.cursor; at < row.end; at += 1) {
    const prev = hits[at];
    if (prev === undefined || prev.docPos > hit.docPos) break;
    if (!canExtendMatchChain(hit, prev.queryPos, prev.docPos, shingleK, maxGapTokens)) continue;
    const from = Math.max(hit.queryPos, prev.queryPos + shingleK);
    units = Math.max(units, (best[at] ?? 0) + end - (unitsBefore[from] ?? 0));
  }
  return units;
}

/**
 * The most units any chain of `hits` (sorted by query, then document position) covers.
 * A hit continues every earlier hit the linking rule allows and keeps the best of them.
 * Only hits within one link in both positions can be linked.
 */
function scoreSortedHitsForDoc(state: ChainState): number {
  const { hits, best, unitsBefore, shingleK } = state;
  const reach = shingleK + widestGap(state.maxGapTokens);
  let rows: HitRow[] = [];
  let top = 0;
  for (const [index, hit] of hits.entries()) {
    let current = rows.at(-1);
    if (current?.queryPos !== hit.queryPos) {
      current = { queryPos: hit.queryPos, start: index, end: index, cursor: index };
      rows = rows.filter((row) => row.queryPos >= hit.queryPos - reach);
      for (const row of rows) row.cursor = row.start;
      rows.push(current);
    }
    let units = (unitsBefore[hit.queryPos + shingleK] ?? 0) - (unitsBefore[hit.queryPos] ?? 0);
    for (const row of rows) units = Math.max(units, continueRow(state, row, hit));
    best[index] = units;
    current.end = index + 1;
    top = Math.max(top, units);
  }
  return top;
}

function scoreHitsByDoc(
  queryTokens: readonly QuoteToken[],
  hitsByDoc: ReadonlyMap<number, ShingleHit[]>,
  shingleK: number,
  maxGapTokens: number,
): number {
  const unitsBefore = new Int32Array(queryTokens.length + 1);
  for (const [at, token] of queryTokens.entries()) unitsBefore[at + 1] = (unitsBefore[at] ?? 0) + token.weight;
  let maxScore = 0;
  for (const hits of hitsByDoc.values()) {
    hits.sort((a, b) => (a.queryPos !== b.queryPos ? a.queryPos - b.queryPos : a.docPos - b.docPos));
    const score = scoreSortedHitsForDoc({ hits, best: new Int32Array(hits.length), unitsBefore, shingleK, maxGapTokens });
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
  const hitsByDoc = collectShingleHits(queryTokens, shingleK, (key) => lookupPostings(key, pass));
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

  const shared = {
    publicMainThreshold,
    lookupPostings: params.lookupPostings,
    lookupPublicMainPostings: params.lookupPublicMainPostings,
    shingleK,
    maxGapTokens,
  };
  const proseText = stripCodeForProse(params.text);
  const proseScoreUnits = scorePassWithOptionalPublicMain({
    text: proseText,
    originalText: params.text,
    tokens: tokenizeMixedUnits(proseText),
    pass: "prose",
    passThreshold: proseThreshold,
    ...shared,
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
    ...shared,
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
