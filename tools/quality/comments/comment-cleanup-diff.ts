import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { parseArgs } from "node:util";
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
}

interface DiffEntry {
  readonly status: string;
  readonly oldPath: string | null;
  readonly newPath: string;
}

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

function mergeRemovedSpans(spans: readonly ExtraRemovedSpan[]): readonly ExtraRemovedSpan[] {
  const valid = spans
    .filter((span) => span.endOffset > span.startOffset)
    .sort((a, b) => (a.startOffset !== b.startOffset ? a.startOffset - b.startOffset : a.endOffset - b.endOffset));
  const merged: ExtraRemovedSpan[] = [];
  for (const span of valid) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.startOffset <= last.endOffset) {
      merged[merged.length - 1] = {
        startOffset: last.startOffset,
        endOffset: Math.max(last.endOffset, span.endOffset),
      };
      continue;
    }
    merged.push(span);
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

function buildStrippedLines(
  content: string,
  rawSpans: readonly ExtraRemovedSpan[],
): readonly StrippedLine[] {
  const spans = mergeRemovedSpans(rawSpans);
  const rawLines: StrippedLine[] = [];
  let lineNumber = 1;
  let currentText = "";
  let currentHadComment = false;

  const flushLine = (): void => {
    const text = currentText.endsWith("\r") ? currentText.slice(0, -1) : currentText;
    rawLines.push({ lineNumber, text, hadComment: currentHadComment });
    lineNumber += 1;
    currentText = "";
    currentHadComment = false;
  };

  const appendCodeChunk = (chunk: string): void => {
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf("\n", start);
      if (nl < 0) {
        currentText += chunk.slice(start);
        return;
      }
      currentText += chunk.slice(start, nl);
      flushLine();
      start = nl + 1;
    }
  };

  const consumeCommentChunk = (chunk: string): void => {
    currentHadComment = true;
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf("\n", start);
      if (nl < 0) {
        return;
      }
      flushLine();
      currentHadComment = true;
      start = nl + 1;
    }
  };

  let cursor = 0;
  for (const span of spans) {
    if (span.startOffset > cursor) {
      appendCodeChunk(content.slice(cursor, span.startOffset));
    }
    consumeCommentChunk(content.slice(span.startOffset, span.endOffset));
    cursor = span.endOffset;
  }
  if (cursor < content.length) {
    appendCodeChunk(content.slice(cursor));
  }
  flushLine();

  return rawLines
    .filter((line) => !(line.hadComment && /^[ \t]*$/u.test(line.text)))
    .map((line) =>
      line.hadComment
        ? { ...line, text: line.text.replace(/[ \t]+$/u, "") }
        : line,
    );
}

function checkCommentSubsequence(
  filePath: string,
  oldComments: readonly ExtractedComment[],
  newComments: readonly ExtractedComment[],
): readonly CommentCleanupDiffIssue[] {
  const issues: CommentCleanupDiffIssue[] = [];
  let oldIdx = 0;
  for (const newComment of newComments) {
    let matchedIdx = -1;
    for (let j = oldIdx; j < oldComments.length; j += 1) {
      if (oldComments[j]?.text === newComment.text) {
        matchedIdx = j;
        break;
      }
    }
    if (matchedIdx < 0) {
      issues.push({
        file: filePath,
        line: newComment.startLine,
        message: "不允许新增、改写或重排注释：保留的注释必须原样且按顺序存在于改动前。",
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

function toSpans(
  filePath: string,
  content: string,
  comments: readonly ExtractedComment[],
  extraSpans: readonly ExtraRemovedSpan[],
): readonly ExtraRemovedSpan[] {
  const baseSpans: ExtraRemovedSpan[] = comments.map((comment) => ({
    startOffset: comment.startOffset,
    endOffset: comment.endOffset,
  }));
  const jsxWrappers = collectJsxEmptyCommentWrappers(filePath, content, comments);
  return [...baseSpans, ...jsxWrappers, ...extraSpans];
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
  issues.push(...checkCommentSubsequence(filePath, oldComments, newComments));

  const oldStripped = buildStrippedLines(
    oldContent,
    toSpans(filePath, oldContent, oldComments, yamlResult.extraOldSpans),
  );
  const newStripped = buildStrippedLines(
    newContent,
    toSpans(filePath, newContent, newComments, []),
  );
  issues.push(...compareStrippedLines(filePath, oldStripped, newStripped));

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
    if (first === undefined || first.length === 0 || second === undefined || second.length === 0 || status.startsWith("D")) {
      continue;
    }
    entries.push({ status, oldPath: status.startsWith("A") ? null : first, newPath: second });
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

async function runGitRangeMode(
  repoRoot: string,
  baseRef: string,
): Promise<CommentCleanupDiffResult> {
  const { baseSha, entries: rawEntries } = await listChangedFilesSince(repoRoot, baseRef);
  const entries = rawEntries.filter((entry) => isCheckedCommentFile(entry.newPath));
  const issues: CommentCleanupDiffIssue[] = [];
  let checkedFiles = 0;
  for (const entry of entries) {
    const newContent = await readRepoTrackedFileText(repoRoot, entry.newPath);
    if (newContent === null) continue;
    let oldContent = "";
    if (entry.oldPath !== null) {
      const oldBlob = await readBlobText(repoRoot, baseSha, entry.oldPath);
      if (!oldBlob.ok) continue;
      oldContent = oldBlob.content;
    }
    checkedFiles += 1;
    const result = await diffFileCommentCleanup({ filePath: entry.newPath, oldContent, newContent });
    issues.push(...result.issues);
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
