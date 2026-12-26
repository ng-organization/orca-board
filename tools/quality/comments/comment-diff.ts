import type { CommentSegment } from "./comment-types.ts";

const MAX_LCS_CELLS = 250_000;

function findUnmatchedByMultiset(
  oldTexts: readonly string[],
  newTexts: readonly string[],
): ReadonlySet<number> {
  const counts = new Map<string, number>();
  for (const text of oldTexts) {
    counts.set(text, (counts.get(text) ?? 0) + 1);
  }
  const unmatched = new Set<number>();
  for (let i = 0; i < newTexts.length; i += 1) {
    const text = newTexts[i];
    if (text === undefined) continue;
    const remaining = counts.get(text) ?? 0;
    if (remaining > 0) {
      counts.set(text, remaining - 1);
    } else {
      unmatched.add(i);
    }
  }
  return unmatched;
}

function buildLcsTable(
  oldTexts: readonly string[],
  newTexts: readonly string[],
): Int32Array {
  const rows = oldTexts.length;
  const cols = newTexts.length;
  const width = cols + 1;
  const dp = new Int32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i -= 1) {
    const oldText = oldTexts[i];
    for (let j = cols - 1; j >= 0; j -= 1) {
      const idx = i * width + j;
      if (oldText === newTexts[j]) {
        dp[idx] = (dp[(i + 1) * width + (j + 1)] ?? 0) + 1;
      } else {
        const down = dp[(i + 1) * width + j] ?? 0;
        const right = dp[i * width + (j + 1)] ?? 0;
        dp[idx] = Math.max(down, right);
      }
    }
  }
  return dp;
}

function backtrackUnmatched(
  oldTexts: readonly string[],
  newTexts: readonly string[],
  dp: Int32Array,
): ReadonlySet<number> {
  const rows = oldTexts.length;
  const cols = newTexts.length;
  const width = cols + 1;
  const unmatched = new Set<number>();
  let i = 0;
  let j = 0;
  while (j < cols) {
    if (i < rows && oldTexts[i] === newTexts[j]) {
      i += 1;
      j += 1;
      continue;
    }
    const down = i < rows ? (dp[(i + 1) * width + j] ?? 0) : -1;
    const right = dp[i * width + (j + 1)] ?? 0;
    if (i < rows && down >= right) {
      i += 1;
    } else {
      unmatched.add(j);
      j += 1;
    }
  }
  return unmatched;
}

function findUnmatchedByLcs(
  oldTexts: readonly string[],
  newTexts: readonly string[],
): ReadonlySet<number> {
  if (oldTexts.length * newTexts.length > MAX_LCS_CELLS) {
    return findUnmatchedByMultiset(oldTexts, newTexts);
  }
  return backtrackUnmatched(oldTexts, newTexts, buildLcsTable(oldTexts, newTexts));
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
  const oldMiddle = oldSegments.slice(prefix, oldEnd).map((seg) => seg.text);
  const newMiddle = newSegments.slice(prefix, newEnd).map((seg) => seg.text);
  const unmatched = findUnmatchedByLcs(oldMiddle, newMiddle);
  const touched: CommentSegment[] = [];
  for (const offset of unmatched) {
    const seg = newSegments[prefix + offset];
    if (seg !== undefined) {
      touched.push(seg);
    }
  }
  return touched;
}
