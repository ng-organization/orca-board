import { spawn } from "node:child_process";
import { extname } from "node:path";
import {
  type Document,
  LineCounter,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseAllDocuments,
} from "yaml";
import {
  type ShellCleanupIssue,
  type ShellCommentEdit,
  validateShellCommentCleanup,
} from "./comment-cleanup-shell.ts";
import { buildLineStartOffsets, scanLineEnd } from "./comment-extract-shared.ts";

export interface IndependentVerifyIssue {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface ExtraRemovedSpan {
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface YamlVerifyResult {
  readonly issues: readonly IndependentVerifyIssue[];
  readonly extraOldSpans: readonly ExtraRemovedSpan[];
}

const PYTHON_AST_DUMP_SCRIPT =
  "import ast, sys; print(ast.dump(ast.parse(sys.stdin.read()), include_attributes=False))";
const MAX_PYTHON_OUTPUT_BYTES = 64 * 1024 * 1024;
const PYTHON_LINE_RE = /line\s+(\d+)/u;
const WORKFLOW_FILE_RE = /(?:^|\/)\.github\/workflows\/[^/]+\.yml$/iu;

interface YamlRunBlock {
  readonly pathKey: string;
  readonly value: string;
  readonly isBlockLiteral: boolean;
  readonly bodyStartLine: number;
  readonly lineStarts: readonly number[];
}

function firstDifferingLine(oldContent: string, newContent: string): number {
  const oldLines = oldContent.split("\n");
  const newLines = newContent.split("\n");
  const minLen = Math.min(oldLines.length, newLines.length);
  for (let i = 0; i < minLen; i += 1) {
    if (oldLines[i] !== newLines[i]) {
      return i + 1;
    }
  }
  return Math.max(1, minLen + 1);
}

function dumpPythonAst(content: string): Promise<
  | { readonly ok: true; readonly astDump: string }
  | { readonly ok: false; readonly line: number; readonly error: string }
> {
  return new Promise((resolvePromise) => {
    const child = spawn("python3", ["-c", PYTHON_AST_DUMP_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalStdout = 0;
    let settled = false;

    const finish = (
      result:
        | { readonly ok: true; readonly astDump: string }
        | { readonly ok: false; readonly line: number; readonly error: string },
    ): void => {
      if (settled) return;
      settled = true;
      resolvePromise(result);
    };

    child.stdout.on("data", (chunk: Buffer) => {
      totalStdout += chunk.length;
      if (totalStdout > MAX_PYTHON_OUTPUT_BYTES) {
        child.kill();
        finish({ ok: false, line: 1, error: "python3 ast 输出超出上限" });
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });
    child.on("error", (err: Error) => {
      finish({ ok: false, line: 1, error: err.message });
    });
    child.on("close", (code: number | null) => {
      if (code === 0) {
        finish({ ok: true, astDump: Buffer.concat(stdoutChunks).toString("utf8") });
        return;
      }
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      const matchedLine = PYTHON_LINE_RE.exec(stderrText)?.[1];
      const line = matchedLine !== undefined ? Number(matchedLine) : 1;
      finish({
        ok: false,
        line: Number.isFinite(line) && line >= 1 ? line : 1,
        error: stderrText.length > 0 ? stderrText : `python3 退出码 ${String(code)}`,
      });
    });

    child.stdin.on("error", (err: Error) => {
      finish({ ok: false, line: 1, error: err.message });
    });
    child.stdin.end(content, "utf8");
  });
}

export async function verifyPythonAstCleanup(
  filePath: string,
  oldContent: string,
  newContent: string,
): Promise<readonly IndependentVerifyIssue[]> {
  if (extname(filePath).toLowerCase() !== ".py") {
    return [];
  }
  const [oldResult, newResult] = await Promise.all([
    dumpPythonAst(oldContent),
    dumpPythonAst(newContent),
  ]);
  const issues: IndependentVerifyIssue[] = [];
  if (!oldResult.ok) {
    issues.push({
      file: filePath,
      line: oldResult.line,
      message: `Python 改动前语法解析失败（python3 ast）：${oldResult.error}`,
    });
  }
  if (!newResult.ok) {
    issues.push({
      file: filePath,
      line: newResult.line,
      message: `Python 改动后语法解析失败（python3 ast）：${newResult.error}`,
    });
  }
  if (!oldResult.ok || !newResult.ok) {
    return issues;
  }
  if (oldResult.astDump !== newResult.astDump) {
    issues.push({
      file: filePath,
      line: firstDifferingLine(oldContent, newContent),
      message: "Python AST 与改动前不一致（python3 ast 独立核对未通过）。",
    });
  }
  return issues;
}

function isWorkflowPath(filePath: string): boolean {
  return WORKFLOW_FILE_RE.test(filePath.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, ""));
}

function isStepsRunPath(pathParts: readonly string[]): boolean {
  const len = pathParts.length;
  return len >= 3 && pathParts[len - 1] === "run" && pathParts[len - 3] === "steps";
}

function isWorkflowRunPath(filePath: string, pathParts: readonly string[]): boolean {
  return isWorkflowPath(filePath)
    ? pathParts[pathParts.length - 1] === "run"
    : isStepsRunPath(pathParts);
}

function formatYamlPath(docIndex: number, pathParts: readonly string[]): string {
  return `doc[${String(docIndex)}].${pathParts.join(".")}`;
}

interface RunBlockCollectContext {
  readonly docIndex: number;
  readonly filePath: string;
  readonly lineCounter: LineCounter;
  readonly lineStarts: readonly number[];
  readonly out: Map<string, YamlRunBlock>;
}

function recordRunScalarIfMatch(
  node: unknown,
  nextPath: readonly string[],
  ctx: RunBlockCollectContext,
): boolean {
  if (
    !isWorkflowRunPath(ctx.filePath, nextPath) ||
    !isScalar(node) ||
    typeof node.value !== "string"
  ) {
    return false;
  }
  const rangeStart = node.range?.[0] ?? 0;
  const startLine = ctx.lineCounter.linePos(rangeStart).line;
  const isBlockLiteral = node.type === "BLOCK_LITERAL";
  const bodyStartLine =
    isBlockLiteral || node.type === "BLOCK_FOLDED" ? startLine + 1 : startLine;
  const pathKey = formatYamlPath(ctx.docIndex, nextPath);
  ctx.out.set(pathKey, {
    pathKey,
    value: node.value,
    isBlockLiteral,
    bodyStartLine,
    lineStarts: ctx.lineStarts,
  });
  return true;
}

function collectRunBlocksFromNode(
  node: unknown,
  pathParts: readonly string[],
  ctx: RunBlockCollectContext,
): void {
  if (isMap(node)) {
    for (const item of node.items) {
      if (!isPair(item) || !isScalar(item.key)) continue;
      const nextPath = [...pathParts, String(item.key.value)];
      if (recordRunScalarIfMatch(item.value, nextPath, ctx)) continue;
      collectRunBlocksFromNode(item.value, nextPath, ctx);
    }
    return;
  }
  if (isSeq(node)) {
    for (let i = 0; i < node.items.length; i += 1) {
      collectRunBlocksFromNode(node.items[i], [...pathParts, String(i)], ctx);
    }
  }
}

function parseYamlDocs(content: string, filePath: string): {
  readonly docs: readonly Document.Parsed[];
  readonly lineCounter: LineCounter;
  readonly lineStarts: readonly number[];
  readonly issues: readonly IndependentVerifyIssue[];
} {
  const lineCounter = new LineCounter();
  const lineStarts = buildLineStartOffsets(content);
  const docs = parseAllDocuments(content, { lineCounter });
  const issues: IndependentVerifyIssue[] = [];
  for (const doc of docs) {
    for (const err of doc.errors) {
      const line = err.linePos?.[0]?.line ?? 1;
      issues.push({
        file: filePath,
        line,
        message: `YAML 语法解析失败：${err.message}`,
      });
    }
  }
  return { docs, lineCounter, lineStarts, issues };
}

function mapRunEditsToRawSpans(
  oldContent: string,
  oldRun: YamlRunBlock,
  edits: readonly ShellCommentEdit[],
): readonly ExtraRemovedSpan[] {
  if (!oldRun.isBlockLiteral) {
    return [];
  }
  const runLines = oldRun.value.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const spans: ExtraRemovedSpan[] = [];
  for (const edit of edits) {
    const yamlLineIndex = oldRun.bodyStartLine - 1 + edit.lineIndex;
    const lineStart = oldRun.lineStarts[yamlLineIndex];
    const runLine = runLines[edit.lineIndex];
    if (lineStart === undefined || runLine === undefined) {
      continue;
    }
    const lineEnd = scanLineEnd(oldContent, lineStart);
    const rawLine = oldContent.slice(lineStart, lineEnd);
    const indentLen = rawLine.length - runLine.length;
    if (
      indentLen < 0 ||
      rawLine.slice(indentLen) !== runLine ||
      !/^[ \t]*$/u.test(rawLine.slice(0, indentLen))
    ) {
      continue;
    }
    if (edit.kind === "whole-line") {
      spans.push({ startOffset: lineStart, endOffset: lineEnd });
    } else {
      spans.push({ startOffset: lineStart + indentLen + edit.hashCol, endOffset: lineEnd });
    }
  }
  return spans;
}

function verifyYamlRunBlocks(
  filePath: string,
  oldContent: string,
  oldRuns: ReadonlyMap<string, YamlRunBlock>,
  newRuns: ReadonlyMap<string, YamlRunBlock>,
): {
  readonly issues: readonly ShellCleanupIssue[];
  readonly validatedPaths: ReadonlySet<string>;
  readonly extraOldSpans: readonly ExtraRemovedSpan[];
} {
  const issues: ShellCleanupIssue[] = [];
  const validatedPaths = new Set<string>();
  const extraOldSpans: ExtraRemovedSpan[] = [];

  for (const [pathKey, oldRun] of oldRuns) {
    const newRun = newRuns.get(pathKey);
    if (newRun === undefined || oldRun.value === newRun.value) {
      continue;
    }
    const shellResult = validateShellCommentCleanup({
      filePath,
      oldContent: oldRun.value,
      newContent: newRun.value,
      baseLineNumber: oldRun.bodyStartLine,
    });
    if (!shellResult.ok) {
      issues.push(...shellResult.issues);
      continue;
    }
    validatedPaths.add(pathKey);
    extraOldSpans.push(...mapRunEditsToRawSpans(oldContent, oldRun, shellResult.edits));
  }

  return { issues, validatedPaths, extraOldSpans };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Date);
}

function compareYamlArrays(
  oldValue: readonly unknown[],
  newValue: readonly unknown[],
  pathKey: string,
  validatedRunPaths: ReadonlySet<string>,
  displayPath: string,
): string | null {
  if (oldValue.length !== newValue.length) {
    return displayPath;
  }
  for (let i = 0; i < oldValue.length; i += 1) {
    const childDiff = compareYamlValues(
      oldValue[i],
      newValue[i],
      `${pathKey}.${String(i)}`,
      validatedRunPaths,
      `${displayPath}[${String(i)}]`,
    );
    if (childDiff !== null) {
      return childDiff;
    }
  }
  return null;
}

function compareYamlRecords(
  oldValue: Readonly<Record<string, unknown>>,
  newValue: Readonly<Record<string, unknown>>,
  pathKey: string,
  validatedRunPaths: ReadonlySet<string>,
  displayPath: string,
): string | null {
  const oldKeys = Object.keys(oldValue).sort();
  const newKeys = Object.keys(newValue).sort();
  if (oldKeys.length !== newKeys.length) {
    return displayPath;
  }
  for (let i = 0; i < oldKeys.length; i += 1) {
    const oldKey = oldKeys[i];
    if (oldKey === undefined || oldKey !== newKeys[i]) {
      return displayPath;
    }
    const childDisplay = displayPath.length === 0 ? oldKey : `${displayPath}.${oldKey}`;
    const childDiff = compareYamlValues(
      oldValue[oldKey],
      newValue[oldKey],
      `${pathKey}.${oldKey}`,
      validatedRunPaths,
      childDisplay,
    );
    if (childDiff !== null) {
      return childDiff;
    }
  }
  return null;
}

function compareYamlValues(
  oldValue: unknown,
  newValue: unknown,
  pathKey: string,
  validatedRunPaths: ReadonlySet<string>,
  displayPath: string,
): string | null {
  if (validatedRunPaths.has(pathKey) && typeof oldValue === "string" && typeof newValue === "string") {
    return null;
  }
  if (Object.is(oldValue, newValue)) {
    return null;
  }
  if (oldValue instanceof Date && newValue instanceof Date) {
    return Object.is(oldValue.getTime(), newValue.getTime()) ? null : displayPath;
  }
  if (Array.isArray(oldValue) && Array.isArray(newValue)) {
    return compareYamlArrays(oldValue, newValue, pathKey, validatedRunPaths, displayPath);
  }
  if (isPlainRecord(oldValue) && isPlainRecord(newValue)) {
    return compareYamlRecords(oldValue, newValue, pathKey, validatedRunPaths, displayPath);
  }
  return displayPath;
}

function collectAllRunBlocks(
  docs: readonly Document.Parsed[],
  filePath: string,
  lineCounter: LineCounter,
  lineStarts: readonly number[],
): Map<string, YamlRunBlock> {
  const runs = new Map<string, YamlRunBlock>();
  for (let i = 0; i < docs.length; i += 1) {
    const doc = docs[i];
    if (doc !== undefined) {
      collectRunBlocksFromNode(doc.contents, [], {
        docIndex: i,
        filePath,
        lineCounter,
        lineStarts,
        out: runs,
      });
    }
  }
  return runs;
}

export function verifyYamlCleanup(
  filePath: string,
  oldContent: string,
  newContent: string,
): YamlVerifyResult {
  if (extname(filePath).toLowerCase() !== ".yml") {
    return { issues: [], extraOldSpans: [] };
  }
  const oldParsed = parseYamlDocs(oldContent, filePath);
  const newParsed = parseYamlDocs(newContent, filePath);
  const syntaxIssues = [...oldParsed.issues, ...newParsed.issues];
  if (syntaxIssues.length > 0) {
    return { issues: syntaxIssues, extraOldSpans: [] };
  }

  const oldRuns = collectAllRunBlocks(oldParsed.docs, filePath, oldParsed.lineCounter, oldParsed.lineStarts);
  const newRuns = collectAllRunBlocks(newParsed.docs, filePath, newParsed.lineCounter, newParsed.lineStarts);
  const runCheck = verifyYamlRunBlocks(filePath, oldContent, oldRuns, newRuns);
  if (runCheck.issues.length > 0) {
    return { issues: runCheck.issues, extraOldSpans: [] };
  }

  if (oldParsed.docs.length !== newParsed.docs.length) {
    return {
      issues: [
        {
          file: filePath,
          line: firstDifferingLine(oldContent, newContent),
          message: "YAML 文档数量与改动前不一致（独立核对未通过）。",
        },
      ],
      extraOldSpans: [],
    };
  }

  for (let i = 0; i < oldParsed.docs.length; i += 1) {
    const oldDoc = oldParsed.docs[i];
    const newDoc = newParsed.docs[i];
    if (oldDoc === undefined || newDoc === undefined) continue;
    const oldJs: unknown = oldDoc.toJS({ maxAliasCount: 100 });
    const newJs: unknown = newDoc.toJS({ maxAliasCount: 100 });
    const diffPath = compareYamlValues(oldJs, newJs, `doc[${String(i)}]`, runCheck.validatedPaths, "");
    if (diffPath !== null) {
      const label = diffPath.length > 0 ? `（路径 ${diffPath}）` : "";
      return {
        issues: [
          {
            file: filePath,
            line: firstDifferingLine(oldContent, newContent),
            message: `YAML 解析值与改动前不一致（独立核对未通过）${label}。`,
          },
        ],
        extraOldSpans: [],
      };
    }
  }

  return { issues: [], extraOldSpans: runCheck.extraOldSpans };
}
