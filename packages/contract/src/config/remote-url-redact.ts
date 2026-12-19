import { replaceEmailLikeSubstrings } from "../quota/quota-email-scrub.ts";

const REDACTED_USERINFO = "<redacted>";
const REDACTED_CONFIG_KEY = "<redacted-key>";

const URL_STOP_CHARS = new Set([
  " ", "\t", "\r", "\n",
  '"', "'", "`", "<", ">", "(", ")", "{", "}", ",", ";",
]);
const AUTHORITY_STOP_CHARS = new Set([...URL_STOP_CHARS, "/", "?", "#"]);
const SCP_USER_STOP_CHARS = new Set([...URL_STOP_CHARS, "/", "\\", "[", "]"]);
const SCP_HOST_STOP_CHARS = new Set([...AUTHORITY_STOP_CHARS, "\\"]);
const TOKEN_STOP_CHARS = new Set([
  " ", "\t", "\r", "\n",
  '"', "'", "`", ",", "=", "(", ")", "[", "]",
]);
const EMAIL_TRAILING_PUNCT = new Set([".", ":", ";", "?", "!"]);

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isSchemeChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 48 && code <= 57) ||
    code === 43 ||
    code === 45 ||
    code === 46
  );
}

function findSchemeStart(text: string, sepIdx: number): number {
  let start = sepIdx;
  while (start > 0 && isSchemeChar(text.charCodeAt(start - 1))) {
    start -= 1;
  }
  if (start === sepIdx || !isAsciiLetter(text.charCodeAt(start))) {
    return -1;
  }
  return start;
}

function scanUntil(
  text: string,
  start: number,
  stopChars: ReadonlySet<string>,
): number {
  let idx = start;
  while (idx < text.length && !stopChars.has(text[idx] ?? "")) {
    idx += 1;
  }
  return idx;
}

function findNextSchemeSep(text: string, from: number): number {
  let idx = text.indexOf("://", from);
  while (idx !== -1) {
    if (findSchemeStart(text, idx) !== -1) {
      return idx;
    }
    idx = text.indexOf("://", idx + 3);
  }
  return -1;
}

function findScpUserinfoRange(
  text: string,
  atIdx: number,
  minStart: number,
): readonly [number, number] | null {
  let userStart = atIdx;
  while (
    userStart > minStart &&
    !SCP_USER_STOP_CHARS.has(text[userStart - 1] ?? "")
  ) {
    userStart -= 1;
  }
  if (userStart === atIdx) {
    return null;
  }
  const hostEnd = scanUntil(text, atIdx + 1, SCP_HOST_STOP_CHARS);
  const host = text.slice(atIdx + 1, hostEnd);
  if (host.length === 0 || host.includes("@")) {
    return null;
  }
  const isBracketed = host.startsWith("[");
  const colonIdx = isBracketed ? host.indexOf("]:") : host.indexOf(":");
  if (colonIdx <= 0) {
    return null;
  }
  const afterColonIdx = atIdx + 1 + colonIdx + (isBracketed ? 2 : 1);
  if (
    afterColonIdx >= text.length ||
    URL_STOP_CHARS.has(text[afterColonIdx] ?? "")
  ) {
    return null;
  }
  return [userStart, atIdx];
}

function consumeSchemeUrl(
  text: string,
  cursor: number,
  schemeSep: number,
): { readonly chunk: string; readonly nextPos: number; readonly redacted: boolean } {
  const authorityStart = schemeSep + 3;
  const authorityEnd = scanUntil(text, authorityStart, AUTHORITY_STOP_CHARS);
  const urlEnd = scanUntil(text, authorityEnd, URL_STOP_CHARS);
  const lastAt =
    authorityEnd > authorityStart
      ? text.lastIndexOf("@", authorityEnd - 1)
      : -1;
  if (lastAt >= authorityStart) {
    return {
      chunk:
        text.slice(cursor, authorityStart) +
        REDACTED_USERINFO +
        text.slice(lastAt, urlEnd),
      nextPos: urlEnd,
      redacted: true,
    };
  }
  return {
    chunk: text.slice(cursor, urlEnd),
    nextPos: urlEnd,
    redacted: false,
  };
}

/**
 * Redacts userinfo credentials from URLs (`scheme://userinfo@host...`, including
 * dotless hosts, ports, and IPv6 literals) and SCP-style remotes
 * (`userinfo@host:path`), replacing the credential segment with `<redacted>`
 * without regex backtracking. Leaves credential-free URLs intact.
 */
export function redactRemoteUrlCredentials(text: string): string {
  let cursor = 0;
  let scanPos = 0;
  let out = "";
  let changed = false;

  while (scanPos < text.length) {
    const schemeSep = findNextSchemeSep(text, scanPos);
    const atIdx = text.indexOf("@", scanPos);
    if (schemeSep !== -1 && (atIdx === -1 || schemeSep < atIdx)) {
      const consumed = consumeSchemeUrl(text, cursor, schemeSep);
      out += consumed.chunk;
      changed = changed || consumed.redacted;
      cursor = consumed.nextPos;
      scanPos = consumed.nextPos;
      continue;
    }
    if (atIdx === -1) {
      break;
    }
    const scpRange = findScpUserinfoRange(text, atIdx, cursor);
    if (scpRange !== null) {
      out += text.slice(cursor, scpRange[0]) + REDACTED_USERINFO + "@";
      cursor = atIdx + 1;
      changed = true;
    }
    scanPos = atIdx + 1;
  }
  return changed ? out + text.slice(cursor) : text;
}

function isSafeAtToken(token: string): boolean {
  const firstAt = token.indexOf("@");
  if (firstAt <= 0) {
    return true;
  }
  if (
    token.startsWith(`${REDACTED_USERINFO}@`) &&
    token.indexOf("@", REDACTED_USERINFO.length + 1) === -1
  ) {
    return true;
  }
  const schemeSep = findNextSchemeSep(token, 0);
  if (schemeSep !== -1 && findSchemeStart(token, schemeSep) === 0) {
    const authorityStart = schemeSep + 3;
    const rest = token.slice(authorityStart);
    if (rest.startsWith(`${REDACTED_USERINFO}@`)) {
      return !rest.includes("@", REDACTED_USERINFO.length + 1);
    }
    const authorityEnd = scanUntil(token, authorityStart, AUTHORITY_STOP_CHARS);
    const authority = token.slice(authorityStart, authorityEnd);
    if (authority.includes("@")) {
      return false;
    }
    const parsed = URL.parse(token);
    return parsed !== null && parsed.username === "" && parsed.password === "";
  }
  let emailEnd = token.length;
  while (emailEnd > 0 && EMAIL_TRAILING_PUNCT.has(token[emailEnd - 1] ?? "")) {
    emailEnd -= 1;
  }
  const emailCore = token.slice(0, emailEnd);
  return emailCore.length > 0 && replaceEmailLikeSubstrings(emailCore, "") === "";
}

function redactUnsafeAtTokens(text: string): string {
  let cursor = 0;
  let out = "";
  let changed = false;

  while (cursor < text.length) {
    const ch = text[cursor] ?? "";
    if (TOKEN_STOP_CHARS.has(ch)) {
      if (changed) {
        out += ch;
      }
      cursor += 1;
      continue;
    }
    const tokenEnd = scanUntil(text, cursor, TOKEN_STOP_CHARS);
    const token = text.slice(cursor, tokenEnd);
    if (!isSafeAtToken(token)) {
      if (!changed) {
        out = text.slice(0, cursor);
        changed = true;
      }
      out += REDACTED_USERINFO;
    } else if (changed) {
      out += token;
    }
    cursor = tokenEnd;
  }
  return changed ? out : text;
}

/**
 * Sanitizes configuration error messages by redacting URL/SCP userinfo
 * credentials, malformed tokens containing `@` after the first character
 * (excluding credential-free URLs, already-redacted forms, and plain emails),
 * and any remaining email-like substrings.
 */
export function sanitizeConfigErrorText(text: string): string {
  const urlRedacted = redactRemoteUrlCredentials(text);
  const residualRedacted = redactUnsafeAtTokens(urlRedacted);
  return replaceEmailLikeSubstrings(residualRedacted, REDACTED_CONFIG_KEY);
}

/**
 * Redacts a single configuration key/path segment when it contains `@`.
 */
export function sanitizeConfigKeySegment(segment: string): string {
  return segment.includes("@") ? REDACTED_CONFIG_KEY : segment;
}

/**
 * Formats a configuration issue path with each segment redacted if it contains
 * `@`.
 */
export function formatSafeConfigPath(path: readonly PropertyKey[]): string {
  return path.map((segment) => sanitizeConfigKeySegment(String(segment))).join(".");
}
