export interface PlainTextSegment {
  readonly kind: "text" | "url";
  readonly value: string;
}

const HTTP_SCHEME_PREFIX = /^https?:\/\//iu;
const HIDDEN_OR_CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}]/u;
const PLAIN_TEXT_HTTP_URL_RE =
  /https?:\/\/[^\s<>"'`\p{Pi}\p{Pf}\u00b7\u2013-\u2015\u2026\u3000-\u303f\uff00-\uffef\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]+/giu;
const TRAILING_ASCII_PUNCT_RE = /[.,;:!?*_~]/u;
const UNICODE_PUNCT_RE = /\p{P}/u;

function countChar(text: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === ch) count += 1;
  }
  return count;
}

function isUnmatchedClosingBracket(text: string, ch: string): boolean {
  if (ch === ")") return countChar(text, ")") > countChar(text, "(");
  if (ch === "]") return countChar(text, "]") > countChar(text, "[");
  if (ch === "}") return countChar(text, "}") > countChar(text, "{");
  return false;
}

function isTrailingUrlPunctuation(text: string, ch: string): boolean {
  if (TRAILING_ASCII_PUNCT_RE.test(ch)) return true;
  if (isUnmatchedClosingBracket(text, ch)) return true;
  const code = ch.codePointAt(0) ?? 0;
  return code > 0x7f && UNICODE_PUNCT_RE.test(ch);
}

function trimTrailingUrlPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1];
    if (ch === undefined || !isTrailingUrlPunctuation(raw.slice(0, end), ch)) break;
    end -= 1;
  }
  return raw.slice(0, end);
}

/** Validates an extracted http/https URL, rejecting hidden chars, dot-only hosts, and authority userinfo. */
function isSafePlainTextHttpUrl(rawUrl: string): boolean {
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

function pushTextSegment(segments: PlainTextSegment[], value: string): void {
  if (value.length === 0) return;
  const last = segments.at(-1);
  if (last?.kind === "text") {
    segments[segments.length - 1] = { kind: "text", value: `${last.value}${value}` };
  } else {
    segments.push({ kind: "text", value });
  }
}

/** Splits plain text into literal text and validated http/https URL segments without parsing Markdown. */
export function splitPlainTextHttpUrls(
  text: string,
  wrapOffsets?: readonly number[],
): readonly PlainTextSegment[] {
  const wrapSet = wrapOffsets !== undefined && wrapOffsets.length > 0 ? new Set(wrapOffsets) : null;
  const segments: PlainTextSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(PLAIN_TEXT_HTTP_URL_RE)) {
    const rawMatch = match[0];
    const start = match.index;
    const prevChar = start > 0 ? text.charAt(start - 1) : "";
    if (/[A-Za-z0-9]/u.test(prevChar)) continue;
    const candidate = trimTrailingUrlPunctuation(rawMatch);
    const rawEnd = start + rawMatch.length;
    const end = start + candidate.length;
    if (wrapSet?.has(rawEnd) === true) continue;
    if (!isSafePlainTextHttpUrl(candidate)) continue;
    pushTextSegment(segments, text.slice(cursor, start));
    segments.push({ kind: "url", value: candidate });
    cursor = end;
  }
  pushTextSegment(segments, text.slice(cursor));
  return segments;
}
