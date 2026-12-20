import { hasUnscrubbedHomePath } from "../shared/opaque-id-and-home-path.ts";

export interface EmailScrubTracker {
  hitCount: number;
  readonly scrubbedPaths: string[];
}

export function createEmailScrubTracker(): EmailScrubTracker {
  return {
    hitCount: 0,
    scrubbedPaths: [],
  };
}

export function recordEmailScrubHit(
  tracker: EmailScrubTracker,
  fieldPath: string,
): void {
  tracker.hitCount += 1;
  tracker.scrubbedPaths.push(fieldPath);
}

function isAsciiAlphanumeric(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function isEmailLocalChar(code: number): boolean {
  return (
    isAsciiAlphanumeric(code) ||
    code === 46 ||
    code === 95 ||
    code === 37 ||
    code === 43 ||
    code === 45
  );
}

function isEmailDomainLabelChar(code: number): boolean {
  return isAsciiAlphanumeric(code) || code === 45;
}

function findEmailDomainEnd(value: string, atIndex: number): number {
  const len = value.length;
  let pos = atIndex + 1;
  while (pos < len && isEmailDomainLabelChar(value.charCodeAt(pos))) {
    pos += 1;
  }
  if (pos === atIndex + 1) {
    return -1;
  }
  let validEnd = -1;
  while (
    pos + 1 < len &&
    value.charCodeAt(pos) === 46 &&
    isEmailDomainLabelChar(value.charCodeAt(pos + 1))
  ) {
    pos += 2;
    while (pos < len && isEmailDomainLabelChar(value.charCodeAt(pos))) {
      pos += 1;
    }
    validEnd = pos;
  }
  return validEnd;
}

function findEmailSpanAt(
  value: string,
  atIndex: number,
  minStart: number,
): readonly [number, number] | null {
  if (
    atIndex <= minStart ||
    !isEmailLocalChar(value.charCodeAt(atIndex - 1))
  ) {
    return null;
  }
  const domainEnd = findEmailDomainEnd(value, atIndex);
  if (domainEnd === -1) {
    return null;
  }
  let localStart = atIndex - 1;
  while (
    localStart > minStart &&
    isEmailLocalChar(value.charCodeAt(localStart - 1))
  ) {
    localStart -= 1;
  }
  return [localStart, domainEnd];
}

/**
 * Detects whether a string contains any substring shaped like an email address
 * in guaranteed linear O(n) time without regex backtracking.
 */
export function containsEmailLikeText(value: string): boolean {
  if (typeof value !== "string") {
    return false;
  }
  let searchFrom = 0;
  while (searchFrom < value.length) {
    const atIndex = value.indexOf("@", searchFrom);
    if (atIndex === -1) {
      return false;
    }
    if (
      atIndex > 0 &&
      isEmailLocalChar(value.charCodeAt(atIndex - 1)) &&
      findEmailDomainEnd(value, atIndex) !== -1
    ) {
      return true;
    }
    searchFrom = atIndex + 1;
  }
  return false;
}

/**
 * Detects whether a string contains email-like text or an unscrubbed home directory path.
 */
export function containsQuotaLeakText(value: string): boolean {
  return containsEmailLikeText(value) || hasUnscrubbedHomePath(value);
}

/**
 * Replaces every email-like substring in `value` with `replacement` in linear time.
 */
export function replaceEmailLikeSubstrings(
  value: string,
  replacement: string,
): string {
  let cursor = 0;
  let searchFrom = 0;
  let out = "";
  while (searchFrom < value.length) {
    const atIndex = value.indexOf("@", searchFrom);
    if (atIndex === -1) {
      break;
    }
    const span = findEmailSpanAt(value, atIndex, cursor);
    if (span !== null) {
      out += value.slice(cursor, span[0]) + replacement;
      cursor = span[1];
      searchFrom = span[1];
    } else {
      searchFrom = atIndex + 1;
    }
  }
  return cursor === 0 ? value : out + value.slice(cursor);
}

function stripEmailSubstrings(value: string): string {
  return replaceEmailLikeSubstrings(value, "")
    .replace(/\s{2,}/gu, " ")
    .trim();
}

export function scrubNullableStringField(
  value: unknown,
  fieldPath: string,
  tracker: EmailScrubTracker,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    scanUnknownNodeForEmails(value, fieldPath, tracker);
    return null;
  }
  if (containsQuotaLeakText(value)) {
    recordEmailScrubHit(tracker, fieldPath);
    return null;
  }
  return value;
}

export function scrubRequiredStringField(
  value: unknown,
  fallback: string,
  fieldPath: string,
  tracker: EmailScrubTracker,
): string {
  if (typeof value !== "string") {
    scanUnknownNodeForEmails(value, fieldPath, tracker);
    return fallback;
  }
  if (!containsQuotaLeakText(value)) {
    return value;
  }
  recordEmailScrubHit(tracker, fieldPath);
  if (hasUnscrubbedHomePath(value)) {
    return fallback;
  }
  const stripped = stripEmailSubstrings(value);
  return stripped.length > 0 && !containsQuotaLeakText(stripped)
    ? stripped
    : fallback;
}

export function scrubFiniteNumberField(
  value: unknown,
  fallback: number,
  fieldPath: string,
  tracker: EmailScrubTracker,
): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  scanUnknownNodeForEmails(value, fieldPath, tracker);
  return fallback;
}

export function scrubNullableNumberField(
  value: unknown,
  fieldPath: string,
  tracker: EmailScrubTracker,
): number | null {
  if (value === null) {
    return null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  scanUnknownNodeForEmails(value, fieldPath, tracker);
  return null;
}

export function scrubBooleanField(
  value: unknown,
  fallback: boolean,
  fieldPath: string,
  tracker: EmailScrubTracker,
): boolean {
  if (typeof value === "boolean") {
    return value;
  }
  scanUnknownNodeForEmails(value, fieldPath, tracker);
  return fallback;
}

function appendFieldPath(basePath: string, key: string): string {
  const safeKey = containsQuotaLeakText(key) ? "<redacted-key>" : key;
  return basePath.length === 0 ? safeKey : `${basePath}.${safeKey}`;
}

export function scanUnexpectedPropertiesForEmails(
  value: unknown,
  knownKeys: ReadonlySet<string>,
  basePath: string,
  tracker: EmailScrubTracker,
): void {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return;
  }
  for (const [key, entryValue] of Object.entries(value)) {
    if (knownKeys.has(key)) {
      continue;
    }
    const nextPath = appendFieldPath(basePath, key);
    if (containsQuotaLeakText(key)) {
      recordEmailScrubHit(tracker, nextPath);
    }
    scanUnknownNodeForEmails(entryValue, nextPath, tracker);
  }
}

export function scanUnknownNodeForEmails(
  node: unknown,
  currentPath: string,
  tracker: EmailScrubTracker,
): void {
  if (typeof node === "string") {
    if (containsQuotaLeakText(node)) {
      recordEmailScrubHit(tracker, currentPath);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (let idx = 0; idx < node.length; idx += 1) {
      scanUnknownNodeForEmails(node[idx], `${currentPath}[${String(idx)}]`, tracker);
    }
    return;
  }
  if (typeof node === "object" && node !== null) {
    for (const [key, child] of Object.entries(node)) {
      const nextPath = appendFieldPath(currentPath, key);
      if (containsQuotaLeakText(key)) {
        recordEmailScrubHit(tracker, nextPath);
      }
      scanUnknownNodeForEmails(child, nextPath, tracker);
    }
  }
}
