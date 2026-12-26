import { Parser } from "yaml";
import type { ExtractedComment } from "./comment-types.ts";
import {
  buildLineStartOffsets,
  makeExtractedComment,
  sortAndDedupeComments,
} from "./comment-extract-shared.ts";

function isCommentToken(value: object): value is { readonly type: "comment"; readonly offset: number; readonly source: string } {
  return (
    "type" in value &&
    value.type === "comment" &&
    "offset" in value &&
    typeof value.offset === "number" &&
    "source" in value &&
    typeof value.source === "string"
  );
}

export function extractYamlComments(content: string): readonly ExtractedComment[] {
  const lineStarts = buildLineStartOffsets(content);
  const parser = new Parser();
  const seen = new WeakSet<object>();
  const collected: ExtractedComment[] = [];

  const visit = (value: unknown): void => {
    if (typeof value !== "object" || value === null || seen.has(value)) {
      return;
    }
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    if (isCommentToken(value)) {
      const rawEnd = value.offset + value.source.length;
      const trimmedEnd = content[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
      if (trimmedEnd > value.offset) {
        collected.push(makeExtractedComment(content, lineStarts, value.offset, trimmedEnd));
      }
      return;
    }
    for (const child of Object.values(value)) {
      visit(child);
    }
  };

  for (const token of parser.parse(content)) {
    visit(token);
  }
  return sortAndDedupeComments(collected);
}
