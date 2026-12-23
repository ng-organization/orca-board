const IMAGE_TAG_PREFIX = "[Image #";
const MIN_IMAGE_TAG_LENGTH = IMAGE_TAG_PREFIX.length + 2;
const PATH_LIKE_LINE_RE = /^(?:\/|~\/|\.\.?[\\/]|[A-Za-z]:[\\/])/u;

export interface StrippedImagePlaceholders {
  readonly text: string;
  readonly removedCount: number;
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isWhitespaceAt(raw: string, index: number): boolean {
  const code = raw.charCodeAt(index);
  if (code <= 0x7f) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  return /\s/u.test(raw[index] ?? "");
}

function consumeLeadingPlaceholder(raw: string, start: number, end: number): number {
  let pos = start;
  while (pos < end && isWhitespaceAt(raw, pos)) {
    pos += 1;
  }
  if (pos + MIN_IMAGE_TAG_LENGTH > end || !raw.startsWith(IMAGE_TAG_PREFIX, pos)) {
    return -1;
  }
  let cursor = pos + IMAGE_TAG_PREFIX.length;
  const digitStart = cursor;
  while (cursor < end && isAsciiDigit(raw.charCodeAt(cursor))) {
    cursor += 1;
  }
  if (cursor === digitStart || cursor >= end || raw.charCodeAt(cursor) !== 0x5d) {
    return -1;
  }
  return cursor + 1;
}

function consumeTrailingPlaceholder(raw: string, start: number, end: number): number {
  let pos = end;
  while (pos > start && isWhitespaceAt(raw, pos - 1)) {
    pos -= 1;
  }
  if (pos - start < MIN_IMAGE_TAG_LENGTH || raw.charCodeAt(pos - 1) !== 0x5d) {
    return -1;
  }
  let cursor = pos - 1;
  const digitEnd = cursor;
  while (cursor > start && isAsciiDigit(raw.charCodeAt(cursor - 1))) {
    cursor -= 1;
  }
  if (cursor === digitEnd) {
    return -1;
  }
  const prefixStart = cursor - IMAGE_TAG_PREFIX.length;
  if (prefixStart < start || !raw.startsWith(IMAGE_TAG_PREFIX, prefixStart)) {
    return -1;
  }
  return prefixStart;
}

export function normalizeConversationCompareText(raw: string): string {
  return raw.replace(/\r\n/gu, "\n").replace(/\s+/gu, " ").trim();
}

export function stripEdgeImagePlaceholders(raw: string): StrippedImagePlaceholders {
  let start = 0;
  let end = raw.length;
  let removedCount = 0;

  for (;;) {
    const nextStart = consumeLeadingPlaceholder(raw, start, end);
    if (nextStart === -1) break;
    start = nextStart;
    removedCount += 1;
  }

  for (;;) {
    const nextEnd = consumeTrailingPlaceholder(raw, start, end);
    if (nextEnd === -1) break;
    end = nextEnd;
    removedCount += 1;
  }

  return {
    text: normalizeConversationCompareText(raw.slice(start, end)),
    removedCount,
  };
}

export function stripTrailingPathLines(raw: string, expectedPathCount: number): string | null {
  if (expectedPathCount <= 0) return null;
  const lines = raw.replace(/\r\n/gu, "\n").split("\n");
  while (lines.length > 0 && (lines.at(-1)?.trim().length ?? 0) === 0) {
    lines.pop();
  }
  if (lines.length < expectedPathCount) return null;
  for (let i = 0; i < expectedPathCount; i += 1) {
    const candidate = lines.at(-1)?.trim() ?? "";
    if (!PATH_LIKE_LINE_RE.test(candidate)) return null;
    lines.pop();
  }
  return normalizeConversationCompareText(lines.join("\n"));
}
