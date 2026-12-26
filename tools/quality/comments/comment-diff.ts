import type { CommentSegment } from "./comment-types.ts";

function normalizeCommentLines(text: string): readonly string[] {
  return text.split(/\r?\n/u).map((line) => line.replace(/^[ \t]+/u, ""));
}

function addLineCounts(
  target: Map<string, number>,
  segments: readonly CommentSegment[],
): void {
  for (const segment of segments) {
    for (const line of normalizeCommentLines(segment.text)) {
      target.set(line, (target.get(line) ?? 0) + 1);
    }
  }
}

function countSegmentLines(segment: CommentSegment): ReadonlyMap<string, number> {
  const needed = new Map<string, number>();
  for (const line of normalizeCommentLines(segment.text)) {
    needed.set(line, (needed.get(line) ?? 0) + 1);
  }
  return needed;
}

function tryConsumeLines(
  available: Map<string, number>,
  needed: ReadonlyMap<string, number>,
): boolean {
  for (const [line, count] of needed) {
    if ((available.get(line) ?? 0) < count) {
      return false;
    }
  }
  for (const [line, count] of needed) {
    available.set(line, (available.get(line) ?? 0) - count);
  }
  return true;
}

export function findTouchedSegments(
  oldSegments: readonly CommentSegment[],
  newSegments: readonly CommentSegment[],
): readonly CommentSegment[] {
  let prefix = 0;
  const minLen = Math.min(oldSegments.length, newSegments.length);
  while (prefix < minLen && oldSegments[prefix]?.text === newSegments[prefix]?.text) {
    prefix += 1;
  }
  let oldEnd = oldSegments.length;
  let newEnd = newSegments.length;
  while (
    oldEnd > prefix &&
    newEnd > prefix &&
    oldSegments[oldEnd - 1]?.text === newSegments[newEnd - 1]?.text
  ) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  if (newEnd === prefix) {
    return [];
  }
  const available = new Map<string, number>();
  addLineCounts(available, oldSegments.slice(prefix, oldEnd));
  const touched: CommentSegment[] = [];
  for (let i = prefix; i < newEnd; i += 1) {
    const segment = newSegments[i];
    if (segment === undefined) continue;
    if (!tryConsumeLines(available, countSegmentLines(segment))) {
      touched.push(segment);
    }
  }
  return touched;
}
