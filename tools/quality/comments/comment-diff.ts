import type { CommentSegment } from "./comment-types.ts";

function normalizeCommentLines(text: string): readonly string[] {
  return text.split(/\r?\n/u).map((line) => line.replace(/^[ \t]+/u, ""));
}

function commentKey(segments: readonly CommentSegment[]): string {
  return segments.flatMap((segment) => normalizeCommentLines(segment.text)).join("\n");
}

function consumeWholeMatch(pool: CommentSegment[], targetKey: string): boolean {
  for (let start = 0; start < pool.length; start += 1) {
    let candidate = "";
    for (let end = start; end < pool.length; end += 1) {
      const segment = pool[end];
      if (segment === undefined) break;
      const part = commentKey([segment]);
      candidate = end === start ? part : `${candidate}\n${part}`;
      if (candidate === targetKey) {
        pool.splice(start, end - start + 1);
        return true;
      }
      if (!targetKey.startsWith(`${candidate}\n`)) break;
    }
  }
  return false;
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
  const oldPool = oldSegments.slice(prefix, oldEnd);
  const oldKeys = oldPool.map((segment) => commentKey([segment]));
  const exactLeft = newSegments.slice(prefix, newEnd).filter((segment) => {
    const key = commentKey([segment]);
    const at = oldKeys.indexOf(key);
    if (at >= 0) {
      oldPool.splice(at, 1);
      oldKeys.splice(at, 1);
      return false;
    }
    return true;
  });
  const newPool = exactLeft.filter((segment) => !consumeWholeMatch(oldPool, commentKey([segment])));
  for (const old of oldPool) {
    consumeWholeMatch(newPool, commentKey([old]));
  }
  return newPool;
}
