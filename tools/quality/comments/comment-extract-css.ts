import tokenize from "postcss/lib/tokenize";
import type { ExtractedComment } from "./comment-types.ts";
import {
  buildLineStartOffsets,
  makeExtractedComment,
  sortAndDedupeComments,
} from "./comment-extract-shared.ts";

export function extractCssComments(content: string): readonly ExtractedComment[] {
  const lineStarts = buildLineStartOffsets(content);
  const tokenizer = tokenize({ css: content }, { ignoreErrors: true });
  const collected: ExtractedComment[] = [];
  let token = tokenizer.nextToken();
  while (token !== undefined) {
    if (token[0] === "comment") {
      const startOffset = token[2];
      const inclusiveEnd = token[3];
      if (startOffset !== undefined) {
        const endOffset =
          inclusiveEnd !== undefined
            ? Math.min(content.length, inclusiveEnd + 1)
            : content.length;
        collected.push(makeExtractedComment(content, lineStarts, startOffset, endOffset));
      }
    }
    token = tokenizer.nextToken();
  }
  return sortAndDedupeComments(collected);
}
