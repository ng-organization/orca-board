import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { parseArgs } from "node:util";
import tokenizeCss from "postcss/lib/tokenize";
import ts from "typescript";
import {
  readRepoTrackedFileText,
  runCliIfMain,
  runCommandBuffer,
} from "../check-shared.ts";
import {
  isShellFile,
  validateShellCommentCleanup,
} from "./comment-cleanup-shell.ts";
import {
  type ExtraRemovedSpan,
  verifyPythonAstCleanup,
  verifyYamlCleanup,
} from "./comment-cleanup-verify.ts";
import { extractComments, isCheckedCommentFile } from "./comment-extract.ts";
import type { ExtractedComment } from "./comment-types.ts";

/** @public */
export interface CommentCleanupDiffIssue {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface CommentCleanupDiffResult {
  readonly ok: boolean;
  readonly checkedFiles: number;
  readonly issues: readonly CommentCleanupDiffIssue[];
}

export type CommentExtractor = (
  filePath: string,
  content: string,
) => readonly ExtractedComment[];

interface StrippedLine {
  readonly lineNumber: number;
  readonly text: string;
  readonly hadComment: boolean;
  readonly endsWithComment: boolean;
}

interface MarkedSpan extends ExtraRemovedSpan {
  readonly commentIndex: number;
  readonly replacement: string;
  readonly isJsxWrapper: boolean;
}

interface DiffEntry {
  readonly status: string;
  readonly oldPath: string | null;
  readonly newPath: string | null;
}

interface CodeToken {
  readonly text: string;
  readonly key: string;
  readonly line: number;
}

const TS_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs"]);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const HELP_TEXT = [
  "用法：",
  "  单文件模式：",
  "    node tools/quality/comments/comment-cleanup-diff.ts --old <旧文件> --new <新文件> --path <仓库相对路径>",
  "  Git 范围模式：",
  "    node tools/quality/comments/comment-cleanup-diff.ts --base <提交或分支> [--repo-root <目录>]",
  "  帮助：",
  "    node tools/quality/comments/comment-cleanup-diff.ts --help",
  "",
].join("\n");

function resolveScriptKind(filePath: string): ts.ScriptKind {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".js" || ext === ".mjs") return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function codeTokenKeysEqual(a: readonly CodeToken[], b: readonly CodeToken[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.key !== b[i]?.key) return false;
  }
  return true;
}

function shiftSkippedRanges(
  ranges: readonly ExtraRemovedSpan[],
  groupStart: number,
  groupEnd: number,
  replacementLength: number,
): readonly ExtraRemovedSpan[] {
  if (ranges.length === 0) return ranges;
  const delta = replacementLength - (groupEnd - groupStart);
  const shifted: ExtraRemovedSpan[] = [];
  for (const range of ranges) {
    if (range.endOffset <= groupStart) {
      shifted.push(range);
    } else if (range.startOffset >= groupEnd) {
      shifted.push({
        startOffset: range.startOffset + delta,
        endOffset: range.endOffset + delta,
      });
    }
  }
  return shifted;
}

function wouldRemovingSpanGlueTokens(
  filePath: string,
  content: string,
  groupStart: number,
  groupEnd: number,
  jsxWrappers: readonly ExtraRemovedSpan[],
): boolean {
  const ext = extname(filePath).toLowerCase();
  const isTs = TS_EXTENSIONS.has(ext);
  const isCss = ext === ".css";
  if (!isTs && !isCss) {
    return false;
  }
  const removed = content.slice(groupStart, groupEnd);
  if (removed.includes("\n")) {
    return false;
  }
  const prevChar = content[groupStart - 1];
  const nextChar = content[groupEnd];
  if (prevChar === undefined || nextChar === undefined || /\s/u.test(prevChar) || /\s/u.test(nextChar)) {
    return false;
  }
  const prefix = content.slice(0, groupStart);
  const suffix = content.slice(groupEnd);
  const withSpace = `${prefix} ${suffix}`;
  const withoutSpace = `${prefix}${suffix}`;
  if (isTs) {
    return !codeTokenKeysEqual(
      collectTsCodeTokens(filePath, withSpace, shiftSkippedRanges(jsxWrappers, groupStart, groupEnd, 1)),
      collectTsCodeTokens(filePath, withoutSpace, shiftSkippedRanges(jsxWrappers, groupStart, groupEnd, 0)),
    );
  }
  return !codeTokenKeysEqual(
    collectCssCodeTokens(withSpace),
    collectCssCodeTokens(withoutSpace),
  );
}

function pushChildrenReversed(stack: ts.Node[], children: readonly ts.Node[]): void {
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const child = children[i];
    if (child !== undefined) stack.push(child);
  }
}

function isRangeInsideSkipped(
  start: number,
  end: number,
  skippedRanges: readonly ExtraRemovedSpan[],
): boolean {
  return skippedRanges.some((range) => start >= range.startOffset && end <= range.endOffset);
}

function flushPendingJsxText(
  tokens: CodeToken[],
  pending: { text: string; line: number } | null,
): null {
  if (pending === null || pending.text.trim().length === 0) {
    return null;
  }
  const normalized = pending.text.replace(/\s+/gu, " ");
  tokens.push({
    text: normalized,
    key: `${String(ts.SyntaxKind.JsxText)}:${normalized}`,
    line: pending.line,
  });
  return null;
}

function isJsxTextNode(node: ts.Node): boolean {
  return (
    node.kind === ts.SyntaxKind.JsxText ||
    node.kind === ts.SyntaxKind.JsxTextAllWhiteSpaces
  );
}

function appendPendingJsxText(
  pending: { text: string; line: number } | null,
  sourceFile: ts.SourceFile,
  node: ts.Node,
): { text: string; line: number } {
  const rawText = sourceFile.text.slice(node.pos, node.end);
  if (pending === null) {
    const line = sourceFile.getLineAndCharacterOfPosition(node.pos).line + 1;
    return { text: rawText, line };
  }
  pending.text += rawText;
  return pending;
}

function shouldSkipTsNode(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  isJsxText: boolean,
  skippedRanges: readonly ExtraRemovedSpan[],
): boolean {
  if (node.kind === ts.SyntaxKind.SyntaxList) {
    return false;
  }
  const checkStart = isJsxText ? node.pos : node.getStart(sourceFile);
  return isRangeInsideSkipped(checkStart, node.end, skippedRanges);
}

function collectTsCodeTokens(
  filePath: string,
  content: string,
  skippedRanges: readonly ExtraRemovedSpan[],
): readonly CodeToken[] {
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    resolveScriptKind(filePath),
  );
  const tokens: CodeToken[] = [];
  const stack: ts.Node[] = [sourceFile];
  let pendingJsx: { text: string; line: number } | null = null;
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined || ts.isJSDoc(node)) {
      continue;
    }
    if (node.kind === ts.SyntaxKind.EndOfFileToken) {
      pendingJsx = flushPendingJsxText(tokens, pendingJsx);
      continue;
    }
    const isJsxText = isJsxTextNode(node);
    if (shouldSkipTsNode(node, sourceFile, isJsxText, skippedRanges)) {
      continue;
    }
    if (isJsxText) {
      pendingJsx = appendPendingJsxText(pendingJsx, sourceFile, node);
      continue;
    }
    const children = node.getChildren(sourceFile);
    if (children.length > 0) {
      pushChildrenReversed(stack, children);
      continue;
    }
    if (node.kind === ts.SyntaxKind.SyntaxList) {
      continue;
    }
    pendingJsx = flushPendingJsxText(tokens, pendingJsx);
    const start = node.getStart(sourceFile);
    const text = node.getText(sourceFile);
    tokens.push({
      text,
      key: `${String(node.kind)}:${text}`,
      line: sourceFile.getLineAndCharacterOfPosition(start).line + 1,
    });
  }
  flushPendingJsxText(tokens, pendingJsx);
  return tokens;
}

function collectCssCodeTokens(content: string): readonly CodeToken[] {
  const tokenizer = tokenizeCss({ css: content }, { ignoreErrors: true });
  const tokens: CodeToken[] = [];
  let token = tokenizer.nextToken();
  while (token !== undefined) {
    if (token[0] !== "comment" && token[0] !== "space") {
      const startOffset = token[2] ?? 0;
      const line = content.slice(0, startOffset).split("\n").length;
      tokens.push({
        text: token[1],
        key: `${token[0]}:${token[1]}`,
        line,
      });
    }
    token = tokenizer.nextToken();
  }
  return tokens;
}

function checkTokenSequenceEquality(
  filePath: string,
  oldContent: string,
  oldJsxWrappers: readonly ExtraRemovedSpan[],
  newContent: string,
  newJsxWrappers: readonly ExtraRemovedSpan[],
): readonly CommentCleanupDiffIssue[] {
  const ext = extname(filePath).toLowerCase();
  let oldTokens: readonly CodeToken[];
  let newTokens: readonly CodeToken[];
  if (TS_EXTENSIONS.has(ext)) {
    oldTokens = collectTsCodeTokens(filePath, oldContent, oldJsxWrappers);
    newTokens = collectTsCodeTokens(filePath, newContent, newJsxWrappers);
  } else if (ext === ".css") {
    oldTokens = collectCssCodeTokens(oldContent);
    newTokens = collectCssCodeTokens(newContent);
  } else {
    return [];
  }

  const maxLen = Math.max(oldTokens.length, newTokens.length);
  for (let i = 0; i < maxLen; i += 1) {
    const oldToken = oldTokens[i];
    const newToken = newTokens[i];
    if (oldToken?.key === newToken?.key) {
      continue;
    }
    const line = newToken?.line ?? oldToken?.line ?? 1;
    const oldPreview = oldToken === undefined ? "<文件已结束>" : JSON.stringify(oldToken.text);
    const newPreview = newToken === undefined ? "<文件已结束>" : JSON.stringify(newToken.text);
    return [
      {
        file: filePath,
        line,
        message: `去掉注释后的词法 token 序列不一致（可能发生词法粘连）：改动前 ${oldPreview}，改动后 ${newPreview}。`,
      },
    ];
  }
  return [];
}

function tryMergeOverlappingSpan(last: MarkedSpan, span: MarkedSpan): MarkedSpan | null {
  if (span.startOffset > last.endOffset) {
    return null;
  }
  const bothExtra = span.commentIndex < 0 && last.commentIndex < 0;
  if (!bothExtra && span.startOffset === last.endOffset) {
    return null;
  }
  return {
    startOffset: last.startOffset,
    endOffset: Math.max(last.endOffset, span.endOffset),
    commentIndex: bothExtra ? -1 : last.commentIndex >= 0 ? last.commentIndex : span.commentIndex,
    replacement: "",
    isJsxWrapper: last.isJsxWrapper || span.isJsxWrapper,
  };
}

function dedupeMarkedSpans(spans: readonly MarkedSpan[]): MarkedSpan[] {
  const valid = spans
    .filter((span) => span.endOffset > span.startOffset)
    .sort((a, b) =>
      a.startOffset !== b.startOffset ? a.startOffset - b.startOffset : a.endOffset - b.endOffset,
    );
  const merged: MarkedSpan[] = [];
  for (const span of valid) {
    const last = merged[merged.length - 1];
    const combined = last === undefined ? null : tryMergeOverlappingSpan(last, span);
    if (combined !== null) {
      merged[merged.length - 1] = combined;
    } else {
      merged.push(span);
    }
  }
  return merged;
}

function findAdjacentSpanGroup(
  merged: readonly MarkedSpan[],
  startIdx: number,
): { readonly groupStart: number; readonly groupEnd: number; readonly endIdx: number; readonly hasJsxWrapper: boolean } {
  const first = merged[startIdx];
  if (first === undefined) {
    return { groupStart: 0, groupEnd: 0, endIdx: startIdx, hasJsxWrapper: false };
  }
  let groupEnd = first.endOffset;
  let hasJsxWrapper = first.isJsxWrapper;
  let endIdx = startIdx;
  while (endIdx + 1 < merged.length) {
    const next = merged[endIdx + 1];
    if (next === undefined || next.startOffset > groupEnd) {
      break;
    }
    groupEnd = Math.max(groupEnd, next.endOffset);
    hasJsxWrapper = hasJsxWrapper || next.isJsxWrapper;
    endIdx += 1;
  }
  return { groupStart: first.startOffset, groupEnd, endIdx, hasJsxWrapper };
}

function mergeMarkedSpans(
  filePath: string,
  content: string,
  spans: readonly MarkedSpan[],
  jsxWrappers: readonly ExtraRemovedSpan[],
): readonly MarkedSpan[] {
  const merged = dedupeMarkedSpans(spans);
  let idx = 0;
  while (idx < merged.length) {
    const group = findAdjacentSpanGroup(merged, idx);
    const last = merged[group.endIdx];
    if (
      last !== undefined &&
      !group.hasJsxWrapper &&
      wouldRemovingSpanGlueTokens(filePath, content, group.groupStart, group.groupEnd, jsxWrappers)
    ) {
      merged[group.endIdx] = { ...last, replacement: " " };
    }
    idx = group.endIdx + 1;
  }
  return merged;
}

function collectJsxEmptyCommentWrappers(
  filePath: string,
  content: string,
  comments: readonly ExtractedComment[],
): readonly ExtraRemovedSpan[] {
  if (extname(filePath).toLowerCase() !== ".tsx" || comments.length === 0) {
    return [];
  }
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const wrappers: ExtraRemovedSpan[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isJsxExpression(node) && node.expression === undefined) {
      const start = node.getStart(sourceFile);
      const end = node.end;
      const inside = comments.filter((c) => c.startOffset > start && c.endOffset < end);
      if (inside.length > 0 && isOnlyWhitespaceAndComments(content, start + 1, end - 1, inside)) {
        wrappers.push({ startOffset: start, endOffset: end });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return wrappers;
}

function isOnlyWhitespaceAndComments(
  content: string,
  innerStart: number,
  innerEnd: number,
  comments: readonly ExtractedComment[],
): boolean {
  let pos = innerStart;
  for (const comment of comments) {
    if (!/^[ \t\r\n]*$/u.test(content.slice(pos, comment.startOffset))) {
      return false;
    }
    pos = Math.max(pos, comment.endOffset);
  }
  return /^[ \t\r\n]*$/u.test(content.slice(pos, innerEnd));
}

function buildStrippedWithAnchors(
  filePath: string,
  content: string,
  rawSpans: readonly MarkedSpan[],
  jsxWrappers: readonly ExtraRemovedSpan[],
  commentCount: number,
): { readonly lines: readonly StrippedLine[]; readonly commentAnchors: readonly string[] } {
  const spans = mergeMarkedSpans(filePath, content, rawSpans, jsxWrappers);
  const rawLines: StrippedLine[] = [];
  const commentAnchors = Array<string>(commentCount).fill("");
  let lineNumber = 1;
  let keptLineCount = 0;
  let currentText = "";
  let currentHadComment = false;
  let currentEndsWithComment = false;

  const flushLine = (): void => {
    const text = currentText.endsWith("\r") ? currentText.slice(0, -1) : currentText;
    const isDroppedCommentLine = currentHadComment && /^[ \t]*$/u.test(text);
    rawLines.push({
      lineNumber,
      text,
      hadComment: currentHadComment,
      endsWithComment: currentEndsWithComment,
    });
    if (!isDroppedCommentLine) {
      keptLineCount += 1;
    }
    lineNumber += 1;
    currentText = "";
    currentHadComment = false;
    currentEndsWithComment = false;
  };

  const appendSegment = (segment: string): void => {
    currentText += segment;
    if (/[^ \t\r]/u.test(segment)) {
      currentEndsWithComment = false;
    }
  };

  const appendCodeChunk = (chunk: string): void => {
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf("\n", start);
      if (nl < 0) {
        appendSegment(chunk.slice(start));
        return;
      }
      appendSegment(chunk.slice(start, nl));
      flushLine();
      start = nl + 1;
    }
  };

  const consumeCommentChunk = (chunk: string, replacement: string): void => {
    currentHadComment = true;
    currentEndsWithComment = true;
    if (replacement.length > 0) {
      currentText += replacement;
      currentEndsWithComment = false;
    }
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf("\n", start);
      if (nl < 0) {
        return;
      }
      flushLine();
      currentHadComment = true;
      currentEndsWithComment = true;
      start = nl + 1;
    }
  };

  let cursor = 0;
  for (const span of spans) {
    if (span.startOffset > cursor) {
      appendCodeChunk(content.slice(cursor, span.startOffset));
    }
    if (span.commentIndex >= 0) {
      const anchorPrefix = currentText.replace(/[ \t]+$/u, "");
      commentAnchors[span.commentIndex] = `${String(keptLineCount)}:${anchorPrefix}`;
    }
    consumeCommentChunk(content.slice(span.startOffset, span.endOffset), span.replacement);
    cursor = span.endOffset;
  }
  if (cursor < content.length) {
    appendCodeChunk(content.slice(cursor));
  }
  flushLine();

  const lines = rawLines
    .filter((line) => !(line.hadComment && /^[ \t]*$/u.test(line.text)))
    .map((line) =>
      line.endsWithComment
        ? { ...line, text: line.text.replace(/[ \t]+$/u, "") }
        : line,
    );
  return { lines, commentAnchors };
}

function checkCommentSubsequence(
  filePath: string,
  oldComments: readonly ExtractedComment[],
  oldAnchors: readonly string[],
  newComments: readonly ExtractedComment[],
  newAnchors: readonly string[],
): readonly CommentCleanupDiffIssue[] {
  const issues: CommentCleanupDiffIssue[] = [];
  let oldIdx = 0;
  for (let i = 0; i < newComments.length; i += 1) {
    const newComment = newComments[i];
    if (newComment === undefined) continue;
    const newAnchor = newAnchors[i] ?? "";
    let matchedIdx = -1;
    for (let j = oldIdx; j < oldComments.length; j += 1) {
      if (oldComments[j]?.text === newComment.text && oldAnchors[j] === newAnchor) {
        matchedIdx = j;
        break;
      }
    }
    if (matchedIdx < 0) {
      issues.push({
        file: filePath,
        line: newComment.startLine,
        message: "不允许新增、改写、重排或移动注释：保留的注释必须原样且按顺序留在原代码位置。",
      });
      continue;
    }
    oldIdx = matchedIdx + 1;
  }
  return issues;
}

function compareStrippedLines(
  filePath: string,
  oldLines: readonly StrippedLine[],
  newLines: readonly StrippedLine[],
): readonly CommentCleanupDiffIssue[] {
  const maxLen = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < maxLen; i += 1) {
    const oldLine = oldLines[i];
    const newLine = newLines[i];
    if (oldLine?.text === newLine?.text) {
      continue;
    }
    const line = newLine?.lineNumber ?? oldLine?.lineNumber ?? 1;
    const oldPreview = oldLine === undefined ? "<文件已结束>" : JSON.stringify(oldLine.text);
    const newPreview = newLine === undefined ? "<文件已结束>" : JSON.stringify(newLine.text);
    return [
      {
        file: filePath,
        line,
        message: `去掉注释后的非注释代码不一致：改动前 ${oldPreview}，改动后 ${newPreview}。`,
      },
    ];
  }
  return [];
}

function toMarkedSpans(
  comments: readonly ExtractedComment[],
  jsxWrappers: readonly ExtraRemovedSpan[],
  extraSpans: readonly ExtraRemovedSpan[],
): readonly MarkedSpan[] {
  const baseSpans: MarkedSpan[] = comments.map((comment, commentIndex) => ({
    startOffset: comment.startOffset,
    endOffset: comment.endOffset,
    commentIndex,
    replacement: "",
    isJsxWrapper: false,
  }));
  const wrappers: MarkedSpan[] = jsxWrappers.map((span) => ({
    ...span,
    commentIndex: -1,
    replacement: "",
    isJsxWrapper: true,
  }));
  const extras: MarkedSpan[] = extraSpans.map((span) => ({
    ...span,
    commentIndex: -1,
    replacement: "",
    isJsxWrapper: false,
  }));
  return [...baseSpans, ...wrappers, ...extras];
}

export async function diffFileCommentCleanup(options: {
  readonly filePath: string;
  readonly oldContent: string;
  readonly newContent: string;
  readonly extractor?: CommentExtractor;
}): Promise<CommentCleanupDiffResult> {
  const { filePath, oldContent, newContent } = options;
  const extractor = options.extractor ?? extractComments;
  const issues: CommentCleanupDiffIssue[] = [];

  if (isShellFile(filePath)) {
    const shellResult = validateShellCommentCleanup({
      filePath,
      oldContent,
      newContent,
    });
    if (!shellResult.ok) {
      issues.push(...shellResult.issues);
    }
  }

  const yamlResult = verifyYamlCleanup(filePath, oldContent, newContent);
  issues.push(...yamlResult.issues);

  const pythonIssues = await verifyPythonAstCleanup(filePath, oldContent, newContent);
  issues.push(...pythonIssues);

  const oldComments = extractor(filePath, oldContent);
  const newComments = extractor(filePath, newContent);
  const oldJsxWrappers = collectJsxEmptyCommentWrappers(filePath, oldContent, oldComments);
  const newJsxWrappers = collectJsxEmptyCommentWrappers(filePath, newContent, newComments);

  issues.push(
    ...checkTokenSequenceEquality(filePath, oldContent, oldJsxWrappers, newContent, newJsxWrappers),
  );

  const oldStripped = buildStrippedWithAnchors(
    filePath,
    oldContent,
    toMarkedSpans(oldComments, oldJsxWrappers, yamlResult.extraOldSpans),
    oldJsxWrappers,
    oldComments.length,
  );
  const newStripped = buildStrippedWithAnchors(
    filePath,
    newContent,
    toMarkedSpans(newComments, newJsxWrappers, []),
    newJsxWrappers,
    newComments.length,
  );

  issues.push(
    ...checkCommentSubsequence(
      filePath,
      oldComments,
      oldStripped.commentAnchors,
      newComments,
      newStripped.commentAnchors,
    ),
  );
  issues.push(...compareStrippedLines(filePath, oldStripped.lines, newStripped.lines));

  return {
    ok: issues.length === 0,
    checkedFiles: 1,
    issues,
  };
}

async function listChangedFilesSince(
  repoRoot: string,
  baseRef: string,
): Promise<{ readonly baseSha: string; readonly entries: readonly DiffEntry[] }> {
  const baseBuf = await runCommandBuffer("git", ["--no-optional-locks", "merge-base", "HEAD", baseRef], repoRoot);
  const baseSha = UTF8_DECODER.decode(baseBuf).trim();
  if (baseSha.length === 0) throw new Error(`无法计算与 ${baseRef} 的共同分叉点`);
  const diffBuf = await runCommandBuffer("git", ["--no-optional-locks", "diff", "-M", "--name-status", "-z", baseSha], repoRoot);
  const tokens = UTF8_DECODER.decode(diffBuf).split("\0");
  const entries: DiffEntry[] = [];
  for (let i = 0; i < tokens.length; ) {
    const status = tokens[i++];
    if (status === undefined || status.length === 0) continue;
    const isRenameOrCopy = status.startsWith("R") || status.startsWith("C");
    const first = tokens[i++];
    const second = isRenameOrCopy ? tokens[i++] : first;
    if (first === undefined || first.length === 0 || (isRenameOrCopy && (second === undefined || second.length === 0))) {
      continue;
    }
    if (status.startsWith("D")) {
      entries.push({ status, oldPath: first, newPath: null });
    } else if (status.startsWith("A")) {
      entries.push({ status, oldPath: null, newPath: first });
    } else {
      entries.push({ status, oldPath: first, newPath: second ?? first });
    }
  }
  return { baseSha, entries };
}

type BlobReadResult =
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly reason: "binary" | "unavailable" };

async function readBlobText(repoRoot: string, ref: string, filePath: string): Promise<BlobReadResult> {
  try {
    const buf = await runCommandBuffer("git", ["--no-optional-locks", "show", `${ref}:${filePath}`], repoRoot);
    if (buf.includes(0)) {
      return { ok: false, reason: "binary" };
    }
    return { ok: true, content: UTF8_DECODER.decode(buf) };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

async function readWorkingFileSafely(
  repoRoot: string,
  filePath: string,
): Promise<{ readonly ok: true; readonly content: string } | { readonly ok: false; readonly reason: string }> {
  try {
    const content = await readRepoTrackedFileText(repoRoot, filePath, { fatalUtf8: true });
    if (content === null) {
      return { ok: false, reason: "文件已删除、改为符号链接或包含二进制内容（NUL 字节）" };
    }
    return { ok: true, content };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `读取失败：${detail}` };
  }
}

function makeStructuralIssue(
  file: string,
  message: string,
): { readonly checked: true; readonly issues: readonly CommentCleanupDiffIssue[] } {
  return { checked: true, issues: [{ file, line: 1, message }] };
}

function buildRenameStructuralMessage(
  entry: DiffEntry,
  oldIsChecked: boolean,
  newIsChecked: boolean,
): string {
  const oldPath = entry.oldPath ?? "";
  const newPath = entry.newPath ?? "";
  if (oldIsChecked && !newIsChecked) {
    return `受检文件被重命名为非受检文件（${newPath}）：禁止移出受检范围。`;
  }
  if (!oldIsChecked && newIsChecked) {
    return `非受检文件被重命名为受检文件（${oldPath} -> ${newPath}）：注释清理禁止移入受检范围。`;
  }
  return `受检文件被重命名或移动（${oldPath} -> ${newPath}）：注释清理禁止重命名或挪动受检文件。`;
}

function checkGitStructuralChange(
  entry: DiffEntry,
  oldIsChecked: boolean,
  newIsChecked: boolean,
): { readonly checked: boolean; readonly issues: readonly CommentCleanupDiffIssue[] } | null {
  if (!oldIsChecked && !newIsChecked) {
    return { checked: false, issues: [] };
  }
  const code = entry.status[0];
  const oldPath = entry.oldPath ?? "";
  const newPath = entry.newPath ?? "";
  if (code === "A") {
    return makeStructuralIssue(newPath, "受检文件为新增文件：注释清理禁止新增受检文件。");
  }
  if (code === "C") {
    return makeStructuralIssue(entry.newPath ?? entry.oldPath ?? "", `受检文件由复制产生（${oldPath} -> ${newPath}）：注释清理禁止复制受检文件。`);
  }
  if (code === "D") {
    return makeStructuralIssue(oldPath, "受检文件被删除：注释清理禁止删除受检文件。");
  }
  if (code === "R") {
    return makeStructuralIssue(oldIsChecked ? oldPath : newPath, buildRenameStructuralMessage(entry, oldIsChecked, newIsChecked));
  }
  if (code === "T") {
    return makeStructuralIssue(entry.newPath ?? entry.oldPath ?? "", "受检文件类型发生变化（如改为符号链接），无法按普通文本比对。");
  }
  return newIsChecked ? null : { checked: false, issues: [] };
}

async function checkSingleGitEntry(
  repoRoot: string,
  baseSha: string,
  entry: DiffEntry,
): Promise<{ readonly checked: boolean; readonly issues: readonly CommentCleanupDiffIssue[] }> {
  const oldIsChecked = entry.oldPath !== null && isCheckedCommentFile(entry.oldPath);
  const newIsChecked = entry.newPath !== null && isCheckedCommentFile(entry.newPath);
  const structural = checkGitStructuralChange(entry, oldIsChecked, newIsChecked);
  if (structural !== null) {
    return structural;
  }
  const newPath = entry.newPath;
  if (newPath === null) {
    return { checked: false, issues: [] };
  }

  const newFile = await readWorkingFileSafely(repoRoot, newPath);
  if (!newFile.ok) {
    return {
      checked: true,
      issues: [{ file: newPath, line: 1, message: `无法读取受检文件（${newFile.reason}）。` }],
    };
  }

  let oldContent = "";
  if (entry.oldPath !== null) {
    const oldBlob = await readBlobText(repoRoot, baseSha, entry.oldPath);
    if (!oldBlob.ok) {
      const reason =
        oldBlob.reason === "binary" ? "基线文件为二进制内容" : "无法从基线提交读取文件";
      return {
        checked: true,
        issues: [{ file: entry.oldPath, line: 1, message: `${reason}，无法完成注释清理比对。` }],
      };
    }
    oldContent = oldBlob.content;
  }

  const result = await diffFileCommentCleanup({
    filePath: newPath,
    oldContent,
    newContent: newFile.content,
  });
  return { checked: true, issues: result.issues };
}

async function runGitRangeMode(
  repoRoot: string,
  baseRef: string,
): Promise<CommentCleanupDiffResult> {
  const { baseSha, entries } = await listChangedFilesSince(repoRoot, baseRef);
  const issues: CommentCleanupDiffIssue[] = [];
  let checkedFiles = 0;
  for (const entry of entries) {
    const outcome = await checkSingleGitEntry(repoRoot, baseSha, entry);
    if (!outcome.checked) continue;
    checkedFiles += 1;
    issues.push(...outcome.issues);
  }
  return { ok: issues.length === 0, checkedFiles, issues };
}

function reportResult(result: CommentCleanupDiffResult): void {
  if (!result.ok) {
    const lines = result.issues.map((issue) => `${issue.file}:${String(issue.line)}: ${issue.message}`);
    process.stderr.write(`${lines.join("\n")}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`注释清理比对通过：已检查 ${String(result.checkedFiles)} 个文件。\n`);
}

async function runCli(): Promise<void> {
  const { values } = parseArgs({
    options: {
      help: { type: "boolean" },
      old: { type: "string" },
      new: { type: "string" },
      path: { type: "string" },
      base: { type: "string" },
      "repo-root": { type: "string" },
    },
  });

  if (values.help === true) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const hasSingleFileArgs =
    values.old !== undefined || values.new !== undefined || values.path !== undefined;
  const hasBaseArg = values.base !== undefined;

  if (hasSingleFileArgs && hasBaseArg) {
    process.stderr.write("参数错误：单文件模式（--old/--new/--path）与 --base 不能混用。\n");
    process.exitCode = 1;
    return;
  }

  if (hasBaseArg) {
    const result = await runGitRangeMode(values["repo-root"] ?? process.cwd(), values.base ?? "");
    reportResult(result);
    return;
  }

  if (values.old === undefined || values.new === undefined || values.path === undefined) {
    process.stderr.write(`参数错误：请提供 --old/--new/--path 或 --base。\n${HELP_TEXT}`);
    process.exitCode = 1;
    return;
  }

  const [oldContent, newContent] = await Promise.all([
    readFile(values.old, "utf8"),
    readFile(values.new, "utf8"),
  ]);
  const result = await diffFileCommentCleanup({
    filePath: values.path,
    oldContent,
    newContent,
  });
  reportResult(result);
}

runCliIfMain(import.meta.url, "注释清理比对", runCli);
