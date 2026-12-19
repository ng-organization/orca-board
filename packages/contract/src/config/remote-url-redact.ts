import { replaceEmailLikeSubstrings } from "../quota/quota-email-scrub.ts";

const REDACTED_USERINFO = "<redacted>";
const REDACTED_CONFIG_KEY = "<redacted-key>";

const URL_STOP_CHARS = new Set([
  " ", "\t", "\r", "\n",
  '"', "'", "`", "<", ">", "(", ")", "{", "}", ",", ";",
]);
// RFC 3986 userinfo allows sub-delims (`!`, `$`, `&`, `'`, `(`, `)`, `*`, `+`,
// `,`, `;`, `=`); only terminate authority on whitespace, quotes, path/query/
// fragment delimiters, backslashes, or angle brackets.
const AUTHORITY_STOP_CHARS = new Set([
  " ", "\t", "\r", "\n", "\f", "\v",
  '"', "`", "/", "?", "#", "\\", "<", ">",
]);
const SCP_USER_STOP_CHARS = new Set([...URL_STOP_CHARS, "/", "\\", "[", "]"]);
const SCP_HOST_STOP_CHARS = new Set([...URL_STOP_CHARS, "/", "?", "#", "\\"]);
const LEADING_WRAP_CHARS = new Set(['"', "'", "`"]);
const TRAILING_WRAP_CHARS = new Set(['"', "'", "`", ",", ".", ":", ";"]);
const WHITESPACE_CHAR_RE = /\s/u;
const NPM_SCOPED_PACKAGE_RE = /^@[a-z0-9._-]+(?:\/[a-z0-9._-]+)?$/iu;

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
 * RFC 3986 sub-delims, dotless hosts, ports, and IPv6 literals) and SCP-style
 * remotes (`userinfo@host:path`), replacing the credential segment with
 * `<redacted>` without regex backtracking. Leaves credential-free URLs intact.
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

function splitWordWrappers(word: string): {
  readonly leading: string;
  readonly core: string;
  readonly trailing: string;
} {
  let start = 0;
  while (start < word.length && LEADING_WRAP_CHARS.has(word[start] ?? "")) {
    start += 1;
  }
  let end = word.length;
  while (end > start && TRAILING_WRAP_CHARS.has(word[end - 1] ?? "")) {
    end -= 1;
  }
  return {
    leading: word.slice(0, start),
    core: word.slice(start, end),
    trailing: word.slice(end),
  };
}

function isRedactedUrlCore(core: string): boolean {
  const prefix = `${REDACTED_USERINFO}@`;
  if (core.startsWith(prefix)) {
    return core.length > prefix.length;
  }
  const schemeSep = findNextSchemeSep(core, 0);
  if (schemeSep !== -1 && findSchemeStart(core, schemeSep) === 0) {
    const rest = core.slice(schemeSep + 3);
    return rest.startsWith(prefix) && rest.length > prefix.length;
  }
  return false;
}

function isSafeAtCore(core: string): boolean {
  const firstAt = core.indexOf("@");
  if (firstAt < 0) {
    return true;
  }
  if (core.lastIndexOf("@") !== firstAt) {
    return false;
  }
  if (firstAt === 0) {
    return NPM_SCOPED_PACKAGE_RE.test(core);
  }
  if (isRedactedUrlCore(core)) {
    return true;
  }
  // Keep standalone plain emails so the final email-scrub step replaces them
  // with <redacted-key>; malformed URLs containing email-like tails fail here
  // and are redacted as a whole word instead of leaking their prefix.
  return replaceEmailLikeSubstrings(core, "") === "";
}

function redactWordIfUnsafe(word: string): string {
  if (!word.includes("@")) {
    return word;
  }
  const { leading, core, trailing } = splitWordWrappers(word);
  return isSafeAtCore(core) ? word : leading + REDACTED_USERINFO + trailing;
}

function redactUnsafeAtTokens(text: string): string {
  let cursor = 0;
  let out = "";
  let changed = false;

  while (cursor < text.length) {
    const ch = text[cursor] ?? "";
    if (WHITESPACE_CHAR_RE.test(ch)) {
      if (changed) {
        out += ch;
      }
      cursor += 1;
      continue;
    }
    let wordEnd = cursor;
    while (wordEnd < text.length && !WHITESPACE_CHAR_RE.test(text[wordEnd] ?? "")) {
      wordEnd += 1;
    }
    const word = text.slice(cursor, wordEnd);
    const sanitized = redactWordIfUnsafe(word);
    if (sanitized !== word && !changed) {
      out = text.slice(0, cursor);
      changed = true;
    }
    if (changed) {
      out += sanitized;
    }
    cursor = wordEnd;
  }
  return changed ? out : text;
}

/**
 * Sanitizes configuration error messages by redacting URL/SCP userinfo
 * credentials, then replacing any remaining whitespace-delimited word that
 * contains `@` (except single npm scoped package names, already-redacted
 * `<redacted>@<rest>` / `<scheme>://<redacted>@<rest>` forms, and standalone
 * plain email addresses), and finally replacing standalone email addresses with
 * `<redacted-key>`.
 *
 * The whole-word `@` guard must run before `replaceEmailLikeSubstrings`;
 * otherwise email-like tails inside malformed URLs (e.g.
 * `https://alice:abc/xyz@github.com/a/b`) would be partially replaced and leak
 * their credential prefix.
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
