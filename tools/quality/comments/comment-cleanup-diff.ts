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

function scanNonWhitespaceChunk(
  content: string,
  startOffset: number,
  direction: -1 | 1,
): string {
  let pos = startOffset;
  while (pos >= 0 && pos < content.length) {
    const ch = content[pos];
    if (ch === undefined || /\s/u.test(ch)) {
      break;
    }
    pos += direction;
  }
  return direction === -1
    ? content.slice(pos + 1, startOffset + 1)
    : content.slice(startOffset, pos);
}

function scanTsTokens(text: string): readonly string[] {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true);
  scanner.setText(text);
  const tokens: string[] = [];
  let kind = scanner.scan();
  while (kind !== ts.SyntaxKind.EndOfFileToken) {
    tokens.push(`${String(kind)}:${scanner.getTokenText()}`);
    kind = scanner.scan();
  }
  return tokens;
}

function scanCssTokens(text: string): readonly string[] {
  const tokenizer = tokenizeCss({ css: text }, { ignoreErrors: true });
  const tokens: string[] = [];
  let token = tokenizer.nextToken();
  while (token !== undefined) {
    if (token[0] !== "comment" && token[0] !== "space") {
      tokens.push(`${token[0]}:${token[1]}`);
    }
    token = tokenizer.nextToken();
  }
  return tokens;
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function wouldRemovingSpanGlueTokens(
  filePath: string,
  content: string,
  span: ExtraRemovedSpan,
): boolean {
  const ext = extname(filePath).toLowerCase();
  const isTs = TS_EXTENSIONS.has(ext);
  const isCss = ext === ".css";
  if (!isTs && !isCss) {
    return false;
  }
  const removed = content.slice(span.startOffset, span.endOffset);
  if (removed.includes("\n")) {
    return false;
  }
  const prevChar = content[span.startOffset - 1];
  const nextChar = content[span.endOffset];
  if (prevChar === undefined || nextChar === undefined || /\s/u.test(prevChar) || /\s/u.test(nextChar)) {
    return false;
  }
  const leftChunk = scanNonWhitespaceChunk(content, span.startOffset - 1, -1);
  const rightChunk = scanNonWhitespaceChunk(content, span.endOffset, 1);
  const tokenize = isTs ? scanTsTokens : scanCssTokens;
  return !stringArraysEqual(
    tokenize(`${leftChunk} ${rightChunk}`),
    tokenize(`${leftChunk}${rightChunk}`),
  );
}

function pushChildrenReversed(stack: ts.Node[], children: readonly ts.Node[]): void {
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const child = children[i];
    if (child !== undefined) stack.push(child);
  }
}

function makeTsCodeToken(
  node: ts.Node,
  sourceFile: ts.SourceFile,
  skippedRanges: readonly ExtraRemovedSpan[],
): CodeToken | null {
  if (node.kind === ts.SyntaxKind.SyntaxList || node.kind === ts.SyntaxKind.EndOfFileToken) {
    return null;
  }
  const start = node.getStart(sourceFile);
  const end = node.end;
  if (skippedRanges.some((range) => start >= range.startOffset && end <= range.endOffset)) {
    return null;
  }
  const text = node.getText(sourceFile);
  if (node.kind === ts.SyntaxKind.JsxText && text.trim().length === 0) {
    return null;
  }
  const line = sourceFile.getLineAndCharacterOfPosition(start).line + 1;
  return { text, key: `${String(node.kind)}:${text}`, line };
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
  while (stack.length > 0) {
    const node = stack.pop();
    if (
      node === undefined ||
      ts.isJSDoc(node) ||
      node.kind === ts.SyntaxKind.JsxTextAllWhiteSpaces
    ) {
      continue;
    }
    const children =
      node.kind === ts.SyntaxKind.EndOfFileToken ? [] : node.getChildren(sourceFile);
    if (children.length > 0) {
      pushChildrenReversed(stack, children);
      continue;
    }
    const token = makeTsCodeToken(node, sourceFile, skippedRanges);
    if (token !== null) tokens.push(token);
  }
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

function mergeMarkedSpans(
  filePath: string,
  content: string,
  spans: readonly MarkedSpan[],
): readonly MarkedSpan[] {
  const valid = spans
    .filter((span) => span.endOffset > span.startOffset)
    .sort((a, b) =>
      a.startOffset !== b.startOffset ? a.startOffset - b.startOffset : a.endOffset - b.endOffset,
    );
  const merged: MarkedSpan[] = [];
  for (const span of valid) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.startOffset <= last.endOffset) {
      if (span.commentIndex < 0 && last.commentIndex < 0) {
        merged[merged.length - 1] = {
          startOffset: last.startOffset,
          endOffset: Math.max(last.endOffset, span.endOffset),
          commentIndex: -1,
          replacement: "",
        };
        continue;
      }
      if (span.startOffset < last.endOffset) {
        merged[merged.length - 1] = {
          startOffset: last.startOffset,
          endOffset: Math.max(last.endOffset, span.endOffset),
          commentIndex: last.commentIndex >= 0 ? last.commentIndex : span.commentIndex,
          replacement: "",
        };
        continue;
      }
    }
    merged.push(span);
  }
  return merged.map((span) =>
    wouldRemovingSpanGlueTokens(filePath, content, span)
      ? { ...span, replacement: " " }
      : span,
  );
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
  commentCount: number,
): { readonly lines: readonly StrippedLine[]; readonly commentAnchors: readonly string[] } {
  const spans = mergeMarkedSpans(filePath, content, rawSpans);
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
  }));
  const wrappers: MarkedSpan[] = jsxWrappers.map(
    (span) => ({ ...span, commentIndex: -1, replacement: "" }),
  );
  const extras: MarkedSpan[] = extraSpans.map((span) => ({
    ...span,
    commentIndex: -1,
    replacement: "",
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
    oldComments.length,
  );
  const newStripped = buildStrippedWithAnchors(
    filePath,
    newContent,
    toMarkedSpans(newComments, newJsxWrappers, []),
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

function checkGitStructuralChange(
  entry: DiffEntry,
  oldIsChecked: boolean,
  newIsChecked: boolean,
): { readonly checked: boolean; readonly issues: readonly CommentCleanupDiffIssue[] } | null {
  if (!oldIsChecked && !newIsChecked) {
    return { checked: false, issues: [] };
  }
  if (entry.status.startsWith("D")) {
    return {
      checked: true,
      issues: [
        {
          file: entry.oldPath ?? "",
          line: 1,
          message: "受检文件被删除：注释清理禁止删除受检文件。",
        },
      ],
    };
  }
  if (entry.status.startsWith("R") && oldIsChecked && !newIsChecked) {
    return {
      checked: true,
      issues: [
        {
          file: entry.oldPath ?? "",
          line: 1,
          message: `受检文件被重命名为非受检文件（${entry.newPath ?? ""}）：禁止移出受检范围。`,
        },
      ],
    };
  }
  if (!newIsChecked) {
    return { checked: false, issues: [] };
  }
  return null;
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

  if (entry.status.startsWith("T")) {
    return {
      checked: true,
      issues: [
        {
          file: newPath,
          line: 1,
          message: "受检文件类型发生变化（如改为符号链接），无法按普通文本比对。",
        },
      ],
    };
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
