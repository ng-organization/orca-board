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

/** All that may stand between or around whole paths: spaces, line breaks, quotes and commas. */
const PATH_SEPARATOR_RE = /[ \r\n"',\uFF0C\u2018\u2019\u201C\u201D\u300C-\u300F]+/u;

function splitPieces(text: string): readonly string[] {
  return text.split(PATH_SEPARATOR_RE).filter((piece) => piece.length > 0);
}

/**
 * The one decision on releasing a quoted stretch. `quoted` is every piece from the
 * stretch's first word to its last: each must be a whole public path.
 */
function isReleasedAsPublicPaths(quoted: readonly string[], isPublicPath: (path: string) => boolean): boolean {
  return quoted.every(isPublicPath);
}

/** Which piece each token sits in. No token crosses a separator, so counting piece by piece lines up with `tokens`. */
function indexTokenPieces(pieces: readonly string[], tokens: readonly QuoteToken[]): ReadonlyMap<QuoteToken, number> {
  const pieceOf = new Map<QuoteToken, number>();
  let next = 0;
  pieces.forEach((piece, index) => {
    const end = next + tokenizeMixedUnits(piece).length;
    for (const token of tokens.slice(next, end)) pieceOf.set(token, index);
    next = end;
  });
  return pieceOf;
}

/** The stretches of `hits` that could count as a quote; each is at least as wide as any chain the matcher could score. */
function listQuotedStretches(params: {
  readonly tokens: readonly QuoteToken[];
  readonly hits: readonly { readonly queryPos: number }[];
  readonly shingleK: number;
  readonly bridge: number;
  readonly thresholdUnits: number;
}): readonly (readonly QuoteToken[])[] {
  const spans: { start: number; end: number }[] = [];
  for (const queryPos of params.hits.map((hit) => hit.queryPos).sort((a, b) => a - b)) {
    const last = spans.at(-1);
    if (last !== undefined && queryPos - last.end <= params.bridge) last.end = queryPos + params.shingleK;
    else spans.push({ start: queryPos, end: queryPos + params.shingleK });
  }
  return spans
    .filter((span) => sumRangeUnits(params.tokens, span.start, span.end) >= params.thresholdUnits)
    .map((span) => params.tokens.slice(span.start, span.end));
}

/** Whether a stretch of `tokens`, taken from `text`, quotes nothing but whole public paths. */
function buildStretchCheck(
  text: string,
  tokens: readonly QuoteToken[],
  isPublicPath: ((path: string) => boolean) | undefined,
): (stretch: readonly QuoteToken[]) => boolean {
  const scanned = splitPieces(text);
  const pieceOf = indexTokenPieces(scanned, tokens);
  return (stretch) => {
    const first = stretch[0];
    const last = stretch.at(-1);
    const from = first === undefined ? undefined : pieceOf.get(first);
    const to = last === undefined ? undefined : pieceOf.get(last);
    if (isPublicPath === undefined || from === undefined || to === undefined) return false;
    return isReleasedAsPublicPaths(scanned.slice(from, to + 1), isPublicPath);
  };
}

/**
 * What is left of a hit once verbatim public content is cut out and stretches
 * that quote nothing but public paths are set aside. Paths are judged on the
 * text as matched, never cut out beforehand.
 */
export function scoreBeyondPublicMain(params: {
  readonly text: string;
  readonly originalText: string;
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
    readonly hitsByDoc: ReadonlyMap<number, readonly { readonly queryPos: number }[]>;
  };
}): number {
  const { tokens, shingleK, passThreshold, lookupPublicMainPostings, measure } = params;
  const masked = computePublicMainMask(
    tokens, lookupPublicMainPostings, shingleK, params.publicMainThreshold, params.pass,
  );
  // Paths are released only in a pass that looks at the text exactly as sent.
  const isPublicPath = params.text === params.originalText ? lookupPublicMainPostings.isPublicPath : undefined;
  if (!masked.includes(1) && isPublicPath === undefined) return params.unmaskedScore;
  const isReleased = buildStretchCheck(params.text, tokens, isPublicPath);
  let best = 0;
  for (const run of splitUnmaskedTokenRuns(tokens, masked, shingleK)) {
    const { score, hitsByDoc } = measure(run);
    if (score <= best) continue;
    const released = score >= passThreshold && [...hitsByDoc.values()].every((hits) =>
      listQuotedStretches({ tokens: run, hits, shingleK, bridge: params.bridge, thresholdUnits: passThreshold })
        .every(isReleased));
    if (!released) best = score;
  }
  return best;
}

interface OriginalsCheck {
  readonly text: string;
  readonly lookupPublicMainPostings?: PublicMainPostingLookup;
}

/**
 * The one rule on releasing for public paths, over both passes: the release stands
 * only if every stretch of the text as sent that the owner's words as said hold, at
 * or over `line`, is whole public paths. Stretches are taken straight from the hits.
 */
export function holdReleaseToOriginals<P extends OriginalsCheck, V extends { readonly matched: boolean }>(params: {
  readonly check: P;
  readonly judge: (check: P) => V;
  readonly hitsAsSaid: (tokens: readonly QuoteToken[]) => Iterable<readonly { readonly queryPos: number }[]>;
  readonly shingleK: number;
  readonly bridge: number;
  readonly line: number;
}): V {
  const { check, judge, shingleK, line } = params;
  const verdict = judge(check);
  const lookup = check.lookupPublicMainPostings;
  if (verdict.matched || lookup?.isPublicPath === undefined) return verdict;
  // The same lookup without the path check: blocked there means paths did the releasing.
  const withoutPaths = judge({ ...check, lookupPublicMainPostings: (key, pass) => lookup(key, pass) });
  if (!withoutPaths.matched) return verdict;
  const tokens = tokenizeMixedUnits(check.text);
  const isReleased = buildStretchCheck(check.text, tokens, lookup.isPublicPath);
  const masked = computePublicMainMask(tokens, lookup, shingleK, line, "raw");
  const stands = splitUnmaskedTokenRuns(tokens, masked, shingleK).every((run) =>
    [...params.hitsAsSaid(run)].every((hits) =>
      listQuotedStretches({ tokens: run, hits, shingleK, bridge: params.bridge, thresholdUnits: line }).every(isReleased)));
  return stands ? verdict : withoutPaths;
}
