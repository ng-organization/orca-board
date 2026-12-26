import type { ExtractedComment } from "./comment-types.ts";

export function buildLineStartOffsets(content: string): readonly number[] {
  const starts: number[] = [0];
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === "\n") {
      starts.push(i + 1);
    }
  }
  return starts;
}

function lineAtOffset(lineStarts: readonly number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    const midStart = lineStarts[mid] ?? 0;
    if (midStart <= offset) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low + 1;
}

export function makeExtractedComment(
  content: string,
  lineStarts: readonly number[],
  startOffset: number,
  endOffset: number,
): ExtractedComment {
  const endLineOffset = endOffset > startOffset ? endOffset - 1 : startOffset;
  return {
    text: content.slice(startOffset, endOffset),
    startLine: lineAtOffset(lineStarts, startOffset),
    endLine: lineAtOffset(lineStarts, endLineOffset),
    startOffset,
    endOffset,
  };
}

export function scanLineEnd(content: string, startOffset: number): number {
  let pos = startOffset;
  while (pos < content.length && content[pos] !== "\n" && content[pos] !== "\r") {
    pos += 1;
  }
  return pos;
}

export function extractLeadingShebang(
  content: string,
  lineStarts: readonly number[],
): ExtractedComment | null {
  if (!content.startsWith("#!")) {
    return null;
  }
  return makeExtractedComment(content, lineStarts, 0, scanLineEnd(content, 0));
}

export function readLinePrefix(content: string, startOffset: number): string {
  const prevNewline = content.lastIndexOf("\n", startOffset - 1);
  return content.slice(prevNewline + 1, startOffset);
}

export function sortAndDedupeComments(
  comments: readonly ExtractedComment[],
): readonly ExtractedComment[] {
  const byOffset = new Map<number, ExtractedComment>();
  for (const comment of comments) {
    const existing = byOffset.get(comment.startOffset);
    if (existing === undefined || comment.endOffset > existing.endOffset) {
      byOffset.set(comment.startOffset, comment);
    }
  }
  return [...byOffset.values()].sort((a, b) => {
    const startOrder = a.startOffset - b.startOffset;
    return startOrder !== 0 ? startOrder : a.endOffset - b.endOffset;
  });
}
