import { extname } from "node:path";
import ts from "typescript";
import type { ExtractedComment } from "./comment-types.ts";
import {
  buildLineStartOffsets,
  extractLeadingShebang,
  makeExtractedComment,
  sortAndDedupeComments,
} from "./comment-extract-shared.ts";

function resolveScriptKind(filePath: string): ts.ScriptKind {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".js" || ext === ".mjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function addCommentRanges(
  ranges: readonly ts.CommentRange[] | undefined,
  content: string,
  lineStarts: readonly number[],
  out: ExtractedComment[],
): void {
  if (ranges === undefined) {
    return;
  }
  for (const range of ranges) {
    if (range.end > range.pos) {
      out.push(makeExtractedComment(content, lineStarts, range.pos, range.end));
    }
  }
}

export function extractTsComments(
  filePath: string,
  content: string,
): readonly ExtractedComment[] {
  const lineStarts = buildLineStartOffsets(content);
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    resolveScriptKind(filePath),
  );
  const collected: ExtractedComment[] = [];
  const shebang = extractLeadingShebang(content, lineStarts);
  if (shebang !== null) {
    collected.push(shebang);
  }

  const stack: ts.Node[] = [sourceFile];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) continue;
    addCommentRanges(ts.getLeadingCommentRanges(content, node.pos), content, lineStarts, collected);
    addCommentRanges(ts.getTrailingCommentRanges(content, node.end), content, lineStarts, collected);
    if (node.kind === ts.SyntaxKind.EndOfFileToken || node.kind === ts.SyntaxKind.JsxText) {
      continue;
    }
    const children = node.getChildren(sourceFile);
    for (let i = children.length - 1; i >= 0; i -= 1) {
      const child = children[i];
      if (child !== undefined) {
        stack.push(child);
      }
    }
  }

  return sortAndDedupeComments(collected);
}
