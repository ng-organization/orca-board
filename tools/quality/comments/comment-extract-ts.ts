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

function scanTriviaComments(
  scanner: ts.Scanner,
  content: string,
  start: number,
  end: number,
  lineStarts: readonly number[],
  out: ExtractedComment[],
): void {
  if (end <= start) {
    return;
  }
  scanner.setText(content, start, end - start);
  let kind = scanner.scan();
  while (kind !== ts.SyntaxKind.EndOfFileToken) {
    if (
      kind === ts.SyntaxKind.SingleLineCommentTrivia ||
      kind === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      out.push(makeExtractedComment(content, lineStarts, scanner.getTokenStart(), scanner.getTokenEnd()));
    }
    kind = scanner.scan();
  }
}

function shouldSkipNode(node: ts.Node): boolean {
  return (
    ts.isJSDoc(node) ||
    node.kind === ts.SyntaxKind.JsxText ||
    node.kind === ts.SyntaxKind.JsxTextAllWhiteSpaces
  );
}

function pushChildrenReversed(stack: ts.Node[], children: readonly ts.Node[]): void {
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const child = children[i];
    if (child !== undefined) {
      stack.push(child);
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
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false);
  const collected: ExtractedComment[] = [];
  const shebang = extractLeadingShebang(content, lineStarts);
  if (shebang !== null) {
    collected.push(shebang);
  }

  const stack: ts.Node[] = [sourceFile];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined || shouldSkipNode(node)) continue;
    const children =
      node.kind === ts.SyntaxKind.EndOfFileToken ? [] : node.getChildren(sourceFile);
    if (children.length > 0) {
      pushChildrenReversed(stack, children);
      continue;
    }
    if (node.kind === ts.SyntaxKind.SyntaxList) continue;
    const triviaEnd =
      node.kind === ts.SyntaxKind.EndOfFileToken
        ? node.end
        : node.getStart(sourceFile);
    scanTriviaComments(scanner, content, node.pos, triviaEnd, lineStarts, collected);
  }

  return sortAndDedupeComments(collected);
}
