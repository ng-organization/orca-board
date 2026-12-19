const EMAIL_LIKE_PATTERN =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/u;
const EMAIL_LIKE_GLOBAL_PATTERN =
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/gu;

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

/**
 * Detects whether a string contains any substring shaped like an email address.
 */
export function containsEmailLikeText(value: string): boolean {
  if (typeof value !== "string" || !value.includes("@")) {
    return false;
  }
  return EMAIL_LIKE_PATTERN.test(value);
}

function stripEmailSubstrings(value: string): string {
  return value.replace(EMAIL_LIKE_GLOBAL_PATTERN, "").replace(/\s{2,}/gu, " ").trim();
}

export function scrubNullableStringField(
  value: string | null,
  fieldPath: string,
  tracker: EmailScrubTracker,
): string | null {
  if (typeof value !== "string") {
    return null;
  }
  if (containsEmailLikeText(value)) {
    recordEmailScrubHit(tracker, fieldPath);
    return null;
  }
  return value;
}

export function scrubRequiredStringField(
  value: string,
  fallback: string,
  fieldPath: string,
  tracker: EmailScrubTracker,
): string {
  if (!containsEmailLikeText(value)) {
    return value;
  }
  recordEmailScrubHit(tracker, fieldPath);
  const stripped = stripEmailSubstrings(value);
  return stripped.length > 0 ? stripped : fallback;
}

function appendFieldPath(basePath: string, key: string): string {
  const safeKey = containsEmailLikeText(key) ? "<redacted-key>" : key;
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
    if (containsEmailLikeText(key)) {
      recordEmailScrubHit(tracker, nextPath);
    }
    scanUnknownNodeForEmails(entryValue, nextPath, tracker);
  }
}

function scanUnknownNodeForEmails(
  node: unknown,
  currentPath: string,
  tracker: EmailScrubTracker,
): void {
  if (typeof node === "string") {
    if (containsEmailLikeText(node)) {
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
      if (containsEmailLikeText(key)) {
        recordEmailScrubHit(tracker, nextPath);
      }
      scanUnknownNodeForEmails(child, nextPath, tracker);
    }
  }
}
