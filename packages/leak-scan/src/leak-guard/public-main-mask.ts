import {
  buildShingleKey,
  sumRangeUnits,
  tokenizeMixedUnits,
  type QuoteToken,
} from "../shared/owner-quote-tokens.ts";

export interface PublicMainPosting {
  readonly blobId: number;
  readonly pos: number;
}

export interface PublicMainPostingLookup {
  (shingleKey: string, pass?: "prose" | "raw"): readonly PublicMainPosting[] | undefined;
  /** Whether `path` is a complete file path that is, or once was, on the public main branch. */
  readonly isPublicPath?: (path: string) => boolean;
}

interface PublicMainRun {
  readonly startQ: number;
  lastQ: number;
}

function flushPublicMainRun(
  tokens: readonly QuoteToken[],
  run: PublicMainRun,
  shingleK: number,
  thresholdUnits: number,
  masked: Uint8Array,
): void {
  const endExclusive = run.lastQ + shingleK;
  if (sumRangeUnits(tokens, run.startQ, endExclusive) < thresholdUnits) return;
  for (let i = run.startQ; i < endExclusive; i += 1) {
    masked[i] = 1;
  }
}

function recordPublicMainHit(params: {
  readonly tokens: readonly QuoteToken[];
  readonly diagRuns: Map<number, PublicMainRun>;
  readonly diagonal: number;
  readonly qPos: number;
  readonly shingleK: number;
  readonly thresholdUnits: number;
  readonly masked: Uint8Array;
}): void {
  const { tokens, diagRuns, diagonal, qPos, shingleK, thresholdUnits, masked } = params;
  const existing = diagRuns.get(diagonal);
  if (existing === undefined) {
    diagRuns.set(diagonal, { startQ: qPos, lastQ: qPos });
    return;
  }
  if (qPos === existing.lastQ + 1) {
    existing.lastQ = qPos;
    return;
  }
  if (qPos === existing.lastQ) return;
  flushPublicMainRun(tokens, existing, shingleK, thresholdUnits, masked);
  diagRuns.set(diagonal, { startQ: qPos, lastQ: qPos });
}

/**
 * Marks token indices covered by any verbatim contiguous match (>= thresholdUnits)
 * inside a single tracked file on the target public main branch.
 */
export function computePublicMainMask(
  tokens: readonly QuoteToken[],
  lookupPublicMainPostings: PublicMainPostingLookup,
  shingleK: number,
  thresholdUnits: number,
  pass: "prose" | "raw" = "raw",
): Uint8Array {
  const masked = new Uint8Array(tokens.length);
  if (tokens.length < shingleK) return masked;
  const runsByBlob = new Map<number, Map<number, PublicMainRun>>();
  const lastStart = tokens.length - shingleK;
  for (let qPos = 0; qPos <= lastStart; qPos += 1) {
    const postings = lookupPublicMainPostings(buildShingleKey(tokens, qPos, shingleK), pass);
    if (postings === undefined || postings.length === 0) continue;
    for (const posting of postings) {
      let diagRuns = runsByBlob.get(posting.blobId);
      if (diagRuns === undefined) {
        diagRuns = new Map<number, PublicMainRun>();
        runsByBlob.set(posting.blobId, diagRuns);
      }
      recordPublicMainHit({
        tokens,
        diagRuns,
        diagonal: qPos - posting.pos,
        qPos,
        shingleK,
        thresholdUnits,
        masked,
      });
    }
  }
  for (const diagRuns of runsByBlob.values()) {
    for (const run of diagRuns.values()) {
      flushPublicMainRun(tokens, run, shingleK, thresholdUnits, masked);
    }
  }
  return masked;
}

/**
 * Splits `tokens` around masked indices into contiguous unmasked slices of at
 * least `minLen` tokens so masked public-main regions cannot form shingles or
 * bridge gaps between surrounding non-public tokens.
 */
export function splitUnmaskedTokenRuns(
  tokens: readonly QuoteToken[],
  masked: Uint8Array,
  minLen: number,
): readonly (readonly QuoteToken[])[] {
  const runs: (readonly QuoteToken[])[] = [];
  let start = -1;
  for (let i = 0; i <= tokens.length; i += 1) {
    const isUnmasked = i < tokens.length && masked[i] === 0;
    if (isUnmasked) {
      if (start === -1) start = i;
      continue;
    }
    if (start !== -1) {
      if (i - start >= minLen) runs.push(tokens.slice(start, i));
      start = -1;
    }
  }
  return runs;
}

/** The only things that may surround a whole path: blanks, quotes, backticks and commas. */
const PATH_SEPARATOR_RE = /[\s"'`,\uFF0C\u2018\u2019\u201C\u201D\u300C-\u300F]+/u;

/**
 * The tokens of `text` that belong to a piece which is, as a whole, a public path.
 * No token crosses a separator, so counting piece by piece lines up with `tokens`.
 */
function findPublicPathTokens(
  text: string,
  tokens: readonly QuoteToken[],
  isPublicPath: (path: string) => boolean,
): ReadonlySet<QuoteToken> {
  const found = new Set<QuoteToken>();
  let next = 0;
  for (const piece of text.split(PATH_SEPARATOR_RE)) {
    const end = next + tokenizeMixedUnits(piece).length;
    if (end > next && isPublicPath(piece)) {
      for (const token of tokens.slice(next, end)) found.add(token);
    }
    next = end;
  }
  return found;
}

interface PublicPathCoverage {
  readonly tokens: readonly QuoteToken[];
  readonly hitsByDoc: ReadonlyMap<number, readonly { readonly queryPos: number }[]>;
  readonly publicTokens: ReadonlySet<QuoteToken>;
  readonly shingleK: number;
  /** The widest gap the matcher may bridge between two hits. */
  readonly bridge: number;
  readonly thresholdUnits: number;
}

function isStretchReleased(coverage: PublicPathCoverage, start: number, end: number): boolean {
  const { tokens, publicTokens, thresholdUnits } = coverage;
  if (sumRangeUnits(tokens, start, end) < thresholdUnits) return true;
  return tokens.slice(start, end).every((token) => publicTokens.has(token));
}

/**
 * True when every stretch owner text covers, long enough to count as a quote, lies
 * entirely inside public paths. A stretch is at least as wide as any chain the
 * matcher could score, so a single word outside a path keeps the whole of it.
 */
function isQuotingOnlyPublicPaths(coverage: PublicPathCoverage): boolean {
  for (const hits of coverage.hitsByDoc.values()) {
    let start = 0;
    let end = 0;
    for (const queryPos of hits.map((hit) => hit.queryPos).sort((a, b) => a - b)) {
      if (end === 0 || queryPos - end > coverage.bridge) {
        if (end > 0 && !isStretchReleased(coverage, start, end)) return false;
        start = queryPos;
      }
      end = queryPos + coverage.shingleK;
    }
    if (end > 0 && !isStretchReleased(coverage, start, end)) return false;
  }
  return true;
}

/**
 * What is left of a hit once verbatim public content is cut out and stretches
 * that quote nothing but public paths are set aside. Paths are judged on the
 * text as matched, never cut out beforehand.
 */
export function scoreBeyondPublicMain(params: {
  readonly text: string;
  readonly tokens: readonly QuoteToken[];
  readonly pass: "prose" | "raw";
  readonly lookupPublicMainPostings: PublicMainPostingLookup;
  readonly shingleK: number;
  readonly bridge: number;
  readonly passThreshold: number;
  readonly publicMainThreshold: number;
  readonly unmaskedScore: number;
  readonly measure: (tokens: readonly QuoteToken[]) => {
    readonly score: number;
    readonly hitsByDoc: PublicPathCoverage["hitsByDoc"];
  };
}): number {
  const { tokens, shingleK, passThreshold, lookupPublicMainPostings, measure } = params;
  const masked = computePublicMainMask(
    tokens, lookupPublicMainPostings, shingleK, params.publicMainThreshold, params.pass,
  );
  const { isPublicPath } = lookupPublicMainPostings;
  const publicTokens = isPublicPath === undefined
    ? new Set<QuoteToken>()
    : findPublicPathTokens(params.text, tokens, isPublicPath);
  if (!masked.includes(1) && publicTokens.size === 0) return params.unmaskedScore;
  let best = 0;
  for (const run of splitUnmaskedTokenRuns(tokens, masked, shingleK)) {
    const { score, hitsByDoc } = measure(run);
    const isReleased = score >= passThreshold && isQuotingOnlyPublicPaths({
      tokens: run, hitsByDoc, publicTokens, shingleK, bridge: params.bridge, thresholdUnits: passThreshold,
    });
    if (!isReleased && score > best) best = score;
  }
  return best;
}
