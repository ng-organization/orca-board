export interface PlainTextSegment {
  readonly kind: "text" | "url";
  readonly value: string;
}

export interface PlainTextUrlSegment {
  readonly kind: "text" | "http" | "www";
  readonly value: string;
}

const HTTP_SCHEME_PREFIX = /^https?:\/\//iu;
const HTTP_SCHEME_START_RE = /https?:\/\//giu;
const HTTP_OR_WWW_START_RE = /https?:\/\/|www\./giu;
const HIDDEN_OR_CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}]/u;
const HARD_STOP_CHAR_RE =
  /[\s<>"`\p{Pi}\p{Pf}\u00b7\u2013-\u2015\u2026\u3000-\u303f\uff00-\uffef\u3040-\u30ff\uac00-\ud7af]/u;
const HAN_CHAR_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/u;
const TRAILING_ASCII_PUNCT_RE = /[.,;:!?*_~']/u;
const UNICODE_PUNCT_RE = /\p{P}/u;

interface BracketBalance {
  openParen: number;
  closeParen: number;
  openBracket: number;
  closeBracket: number;
  openBrace: number;
  closeBrace: number;
}

function countBracketBalance(text: string): BracketBalance {
  const balance: BracketBalance = {
    openParen: 0,
    closeParen: 0,
    openBracket: 0,
    closeBracket: 0,
    openBrace: 0,
    closeBrace: 0,
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") balance.openParen += 1;
    else if (ch === ")") balance.closeParen += 1;
    else if (ch === "[") balance.openBracket += 1;
    else if (ch === "]") balance.closeBracket += 1;
    else if (ch === "{") balance.openBrace += 1;
    else if (ch === "}") balance.closeBrace += 1;
  }
  return balance;
}

function consumeUnmatchedClosingBracket(balance: BracketBalance, ch: string): boolean {
  if (ch === ")" && balance.closeParen > balance.openParen) {
    balance.closeParen -= 1;
    return true;
  }
  if (ch === "]" && balance.closeBracket > balance.openBracket) {
    balance.closeBracket -= 1;
    return true;
  }
  if (ch === "}" && balance.closeBrace > balance.openBrace) {
    balance.closeBrace -= 1;
    return true;
  }
  return false;
}

function isTrailingUrlPunctuation(balance: BracketBalance, ch: string): boolean {
  if (TRAILING_ASCII_PUNCT_RE.test(ch)) return true;
  if (consumeUnmatchedClosingBracket(balance, ch)) return true;
  const code = ch.codePointAt(0) ?? 0;
  return code > 0x7f && UNICODE_PUNCT_RE.test(ch);
}

/** Trims trailing punctuation and unmatched closing brackets from a raw URL in O(n) time. */
export function trimTrailingUrlPunctuation(raw: string): string {
  const balance = countBracketBalance(raw);
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (ch === undefined || !isTrailingUrlPunctuation(balance, ch)) break;
    end -= 1;
  }
  return raw.slice(0, end);
}

/** Checks whether a candidate bare http/https URL is structurally safe and valid. */
export function isSafePlainTextHttpUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    HIDDEN_OR_CONTROL_CHAR_RE.test(trimmed) ||
    !HTTP_SCHEME_PREFIX.test(trimmed) ||
    /^https?:\/\/[/?#\\]/iu.test(trimmed)
  ) {
    return false;
  }
  const authority = /^https?:\/\/([^/?#\\]*)/iu.exec(trimmed)?.[1] ?? "";
  if (authority.includes("@")) return false;
  const parsed = URL.parse(trimmed);
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return false;
  return parsed.hostname.length > 0 && !/^\.+$/u.test(parsed.hostname);
}

function pushUrlTextSegment(segments: PlainTextUrlSegment[], value: string): void {
  if (value.length === 0) return;
  const last = segments.at(-1);
  if (last?.kind === "text") {
    segments[segments.length - 1] = { kind: "text", value: `${last.value}${value}` };
  } else {
    segments.push({ kind: "text", value });
  }
}

export interface UrlScanState {
  seenRootSlash: boolean;
  hasPathSegment: boolean;
  inQueryOrHash: boolean;
  inAllowedHan: boolean;
  prevChar: string;
}

/** Creates an initial state object for incremental bare URL scanning. */
export function createUrlScanState(): UrlScanState {
  return {
    seenRootSlash: false,
    hasPathSegment: false,
    inQueryOrHash: false,
    inAllowedHan: false,
    prevChar: "",
  };
}

/** Advances the bare URL scanner by one character, returning false when the URL must stop. */
export function advanceUrlScanState(state: UrlScanState, ch: string): boolean {
  if (HARD_STOP_CHAR_RE.test(ch)) return false;
  if (HAN_CHAR_RE.test(ch)) {
    const canStartHan = (state.prevChar === "/" && state.hasPathSegment) || state.prevChar === "=";
    if (!state.inAllowedHan && !canStartHan) return false;
    state.inAllowedHan = true;
  } else {
    state.inAllowedHan = false;
    updateNonHanScanState(state, ch);
  }
  state.prevChar = ch;
  return true;
}

function updateNonHanScanState(state: UrlScanState, ch: string): void {
  if (ch === "?" || ch === "#") {
    state.inQueryOrHash = true;
    return;
  }
  if (state.inQueryOrHash) return;
  if (ch === "/") {
    state.seenRootSlash = true;
  } else if (state.seenRootSlash) {
    state.hasPathSegment = true;
  }
}

/**
 * Scans forward from after `http(s)://` or `www.` to find the end of a bare URL.
 * Stops at whitespace, CJK/fullwidth punctuation, and quotes. Allows Han characters
 * only immediately after a non-root `/` (one with a preceding path segment) or `=`,
 * continuing across consecutive Han characters.
 */
function scanPlainTextUrlEnd(text: string, schemeEnd: number): number {
  const state = createUrlScanState();
  let i = schemeEnd;
  while (i < text.length) {
    const ch = String.fromCodePoint(text.codePointAt(i) ?? 0);
    if (!advanceUrlScanState(state, ch)) break;
    i += ch.length;
  }
  return i;
}

function isValidMatchedCandidate(candidate: string, isWww: boolean): boolean {
  if (isWww) {
    return candidate.length > 4 && isSafePlainTextHttpUrl(`http://${candidate}`);
  }
  return isSafePlainTextHttpUrl(candidate);
}

interface ResolvedUrlMatch {
  readonly kind: "http" | "www";
  readonly value: string;
  readonly skipUntil: number;
}

function resolveMatchedUrl(
  text: string,
  start: number,
  prefix: string,
  wrapSet: ReadonlySet<number> | null,
): ResolvedUrlMatch | number | null {
  const prevChar = start > 0 ? text.charAt(start - 1) : "";
  if (/[A-Za-z0-9]/u.test(prevChar)) return null;
  const schemeEnd = start + prefix.length;
  const rawEnd = scanPlainTextUrlEnd(text, schemeEnd);
  if (rawEnd <= schemeEnd) return schemeEnd;
  if (wrapSet?.has(rawEnd) === true) return rawEnd;
  const candidate = trimTrailingUrlPunctuation(text.slice(start, rawEnd));
  const isWww = prefix.toLowerCase() === "www.";
  if (!isValidMatchedCandidate(candidate, isWww)) return rawEnd;
  return { kind: isWww ? "www" : "http", value: candidate, skipUntil: start + candidate.length };
}

/** Splits plain text into literal text and validated http/https (and optionally www) URL segments. */
export function splitPlainTextUrls(
  text: string,
  options: { readonly allowWww: boolean; readonly wrapOffsets?: readonly number[] | undefined },
): readonly PlainTextUrlSegment[] {
  const wrapSet =
    options.wrapOffsets !== undefined && options.wrapOffsets.length > 0
      ? new Set(options.wrapOffsets)
      : null;
  const startRe = options.allowWww ? HTTP_OR_WWW_START_RE : HTTP_SCHEME_START_RE;
  const segments: PlainTextUrlSegment[] = [];
  let cursor = 0;
  let skipUntil = 0;
  for (const match of text.matchAll(startRe)) {
    const start = match.index;
    if (start < cursor || start < skipUntil) continue;
    const resolved = resolveMatchedUrl(text, start, match[0], wrapSet);
    if (resolved === null) continue;
    if (typeof resolved === "number") {
      skipUntil = Math.max(skipUntil, resolved);
      continue;
    }
    pushUrlTextSegment(segments, text.slice(cursor, start));
    segments.push({ kind: resolved.kind, value: resolved.value });
    cursor = resolved.skipUntil;
  }
  pushUrlTextSegment(segments, text.slice(cursor));
  return segments;
}

/** Splits plain text into literal text and validated http/https URL segments without parsing Markdown. */
export function splitPlainTextHttpUrls(
  text: string,
  wrapOffsets?: readonly number[],
): readonly PlainTextSegment[] {
  return splitPlainTextUrls(text, { allowWww: false, wrapOffsets }).map((segment) =>
    segment.kind === "text" ? { kind: "text", value: segment.value } : { kind: "url", value: segment.value },
  );
}
