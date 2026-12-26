import { spawn } from "node:child_process";
import { extname } from "node:path";
import { resolvePython3Bin } from "@orca-board/host-runtime";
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

type YamlPathSegment = string | number;

const PYTHON_AST_DUMP_SCRIPT =
  "import ast, sys; print(ast.dump(ast.parse(sys.stdin.read()), include_attributes=False))";
const MAX_PYTHON_OUTPUT_BYTES = 64 * 1024 * 1024;
const PYTHON_LINE_RE = /line\s+(\d+)/u;
const WORKFLOW_FILE_RE = /(?:^|\/)\.github\/workflows\/[^/]+\.yml$/iu;
const MAX_YAML_ALIAS_COUNT = 10000;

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

function stripLeadingBom(content: string): string {
  return content.startsWith("\uFEFF") ? content.slice(1) : content;
}

function dumpPythonAst(content: string): Promise<
  | { readonly ok: true; readonly astDump: string }
  | { readonly ok: false; readonly line: number; readonly error: string }
> {
  const pythonBin = resolvePython3Bin();
  if (pythonBin === null) {
    return Promise.resolve({
      ok: false,
      line: 1,
      error: "未在 PATH 中找到 Python 解释器",
    });
  }

  return new Promise((resolvePromise) => {
    const child = spawn(pythonBin, ["-c", PYTHON_AST_DUMP_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
      },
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
        finish({ ok: false, line: 1, error: "Python AST 输出超出上限" });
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
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0 && signal === null) {
        finish({ ok: true, astDump: Buffer.concat(stdoutChunks).toString("utf8") });
        return;
      }
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      const matchedLine = PYTHON_LINE_RE.exec(stderrText)?.[1];
      const line = matchedLine !== undefined ? Number(matchedLine) : 1;
      const fallbackError =
        signal !== null
          ? `Python 解释器因信号 ${signal} 退出`
          : `Python 解释器退出码 ${String(code)}`;
      finish({
        ok: false,
        line: Number.isFinite(line) && line >= 1 ? line : 1,
        error: stderrText.length > 0 ? stderrText : fallbackError,
      });
    });

    child.stdin.on("error", (err: Error) => {
      finish({ ok: false, line: 1, error: err.message });
    });
    child.stdin.end(stripLeadingBom(content), "utf8");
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
      message: `Python 改动前语法解析失败（Python AST）：${oldResult.error}`,
    });
  }
  if (!newResult.ok) {
    issues.push({
      file: filePath,
      line: newResult.line,
      message: `Python 改动后语法解析失败（Python AST）：${newResult.error}`,
    });
  }
  if (!oldResult.ok || !newResult.ok) {
    return issues;
  }
  if (oldResult.astDump !== newResult.astDump) {
    issues.push({
      file: filePath,
      line: firstDifferingLine(oldContent, newContent),
      message: "Python AST 与改动前不一致（Python AST 独立核对未通过）。",
    });
  }
  return issues;
}

function isWorkflowPath(filePath: string): boolean {
  return WORKFLOW_FILE_RE.test(filePath.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, ""));
}

function isWorkflowRunPath(filePath: string, pathParts: readonly YamlPathSegment[]): boolean {
  if (!isWorkflowPath(filePath)) {
    return false;
  }
  return (
    pathParts.length === 5 &&
    pathParts[0] === "jobs" &&
    typeof pathParts[1] === "string" &&
    pathParts[2] === "steps" &&
    typeof pathParts[3] === "number" &&
    pathParts[4] === "run"
  );
}

function formatYamlPath(docIndex: number, pathParts: readonly YamlPathSegment[]): string {
  return JSON.stringify([docIndex, ...pathParts]);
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
  nextPath: readonly YamlPathSegment[],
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
  pathParts: readonly YamlPathSegment[],
  ctx: RunBlockCollectContext,
): void {
  if (isMap(node)) {
    for (const item of node.items) {
      if (!isPair(item) || !isScalar(item.key)) continue;
      const nextPath: YamlPathSegment[] = [...pathParts, String(item.key.value)];
      if (recordRunScalarIfMatch(item.value, nextPath, ctx)) continue;
      collectRunBlocksFromNode(item.value, nextPath, ctx);
    }
    return;
  }
  if (isSeq(node)) {
    for (let i = 0; i < node.items.length; i += 1) {
      collectRunBlocksFromNode(itemOrUndefined(node.items, i), [...pathParts, i], ctx);
    }
  }
}

function itemOrUndefined(items: readonly unknown[], index: number): unknown {
  return items[index];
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

interface YamlCompareContext {
  readonly docIndex: number;
  readonly validatedRunPaths: ReadonlySet<string>;
  readonly visited: WeakMap<object, WeakSet<object>>;
}

function hasVisitedPair(visited: WeakMap<object, WeakSet<object>>, a: object, b: object): boolean {
  return visited.get(a)?.has(b) === true;
}

function markVisitedPair(visited: WeakMap<object, WeakSet<object>>, a: object, b: object): void {
  let inner = visited.get(a);
  if (inner === undefined) {
    inner = new WeakSet<object>();
    visited.set(a, inner);
  }
  inner.add(b);
}

function unmarkVisitedPair(visited: WeakMap<object, WeakSet<object>>, a: object, b: object): void {
  visited.get(a)?.delete(b);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof Set) &&
    !(value instanceof Map) &&
    !(value instanceof RegExp) &&
    !ArrayBuffer.isView(value)
  );
}

function yamlSubtreeEqual(oldValue: unknown, newValue: unknown): boolean {
  const ctx: YamlCompareContext = {
    docIndex: -1,
    validatedRunPaths: new Set<string>(),
    visited: new WeakMap<object, WeakSet<object>>(),
  };
  return compareYamlValues(oldValue, newValue, [], ctx, "") === null;
}

function compareYamlSets(
  oldSet: ReadonlySet<unknown>,
  newSet: ReadonlySet<unknown>,
  displayPath: string,
): string | null {
  if (oldSet.size !== newSet.size) {
    return displayPath;
  }
  const remaining = [...newSet];
  for (const oldItem of oldSet) {
    const matchIdx = remaining.findIndex((newItem) => yamlSubtreeEqual(oldItem, newItem));
    if (matchIdx < 0) {
      return displayPath;
    }
    remaining.splice(matchIdx, 1);
  }
  return null;
}

function compareYamlMaps(
  oldMap: ReadonlyMap<unknown, unknown>,
  newMap: ReadonlyMap<unknown, unknown>,
  displayPath: string,
): string | null {
  if (oldMap.size !== newMap.size) {
    return displayPath;
  }
  const remaining = [...newMap.entries()];
  for (const [oldKey, oldVal] of oldMap.entries()) {
    const matchIdx = remaining.findIndex(
      ([newKey, newVal]) => yamlSubtreeEqual(oldKey, newKey) && yamlSubtreeEqual(oldVal, newVal),
    );
    if (matchIdx < 0) {
      return displayPath;
    }
    remaining.splice(matchIdx, 1);
  }
  return null;
}

function compareYamlByteViews(
  oldView: ArrayBufferView,
  newView: ArrayBufferView,
  displayPath: string,
): string | null {
  if (oldView.byteLength !== newView.byteLength) {
    return displayPath;
  }
  const a = new Uint8Array(oldView.buffer, oldView.byteOffset, oldView.byteLength);
  const b = new Uint8Array(newView.buffer, newView.byteOffset, newView.byteLength);
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) {
      return displayPath;
    }
  }
  return null;
}

function compareYamlArrays(
  oldValue: readonly unknown[],
  newValue: readonly unknown[],
  pathParts: readonly YamlPathSegment[],
  ctx: YamlCompareContext,
  displayPath: string,
): string | null {
  if (oldValue.length !== newValue.length) {
    return displayPath;
  }
  for (let i = 0; i < oldValue.length; i += 1) {
    const childDiff = compareYamlValues(
      oldValue[i],
      newValue[i],
      [...pathParts, i],
      ctx,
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
  pathParts: readonly YamlPathSegment[],
  ctx: YamlCompareContext,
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
      [...pathParts, oldKey],
      ctx,
      childDisplay,
    );
    if (childDiff !== null) {
      return childDiff;
    }
  }
  return null;
}

function compareYamlSpecialObjects(
  oldValue: unknown,
  newValue: unknown,
  displayPath: string,
): { readonly handled: true; readonly diff: string | null } | { readonly handled: false } {
  if (oldValue instanceof Date && newValue instanceof Date) {
    return { handled: true, diff: Object.is(oldValue.getTime(), newValue.getTime()) ? null : displayPath };
  }
  if (oldValue instanceof RegExp && newValue instanceof RegExp) {
    return { handled: true, diff: oldValue.toString() === newValue.toString() ? null : displayPath };
  }
  if (oldValue instanceof Set && newValue instanceof Set) {
    return { handled: true, diff: compareYamlSets(oldValue, newValue, displayPath) };
  }
  if (oldValue instanceof Map && newValue instanceof Map) {
    return { handled: true, diff: compareYamlMaps(oldValue, newValue, displayPath) };
  }
  if (ArrayBuffer.isView(oldValue) && ArrayBuffer.isView(newValue)) {
    return { handled: true, diff: compareYamlByteViews(oldValue, newValue, displayPath) };
  }
  return { handled: false };
}

function compareYamlValues(
  oldValue: unknown,
  newValue: unknown,
  pathParts: readonly YamlPathSegment[],
  ctx: YamlCompareContext,
  displayPath: string,
): string | null {
  const pathKey = formatYamlPath(ctx.docIndex, pathParts);
  if (ctx.validatedRunPaths.has(pathKey) && typeof oldValue === "string" && typeof newValue === "string") {
    return null;
  }
  if (Object.is(oldValue, newValue)) {
    return null;
  }
  const trackedPair =
    typeof oldValue === "object" &&
    oldValue !== null &&
    typeof newValue === "object" &&
    newValue !== null;
  if (trackedPair) {
    if (hasVisitedPair(ctx.visited, oldValue, newValue)) return null;
    markVisitedPair(ctx.visited, oldValue, newValue);
  }
  try {
    const special = compareYamlSpecialObjects(oldValue, newValue, displayPath);
    if (special.handled) return special.diff;
    if (Array.isArray(oldValue) && Array.isArray(newValue)) {
      return compareYamlArrays(oldValue, newValue, pathParts, ctx, displayPath);
    }
    if (isPlainRecord(oldValue) && isPlainRecord(newValue)) {
      return compareYamlRecords(oldValue, newValue, pathParts, ctx, displayPath);
    }
    return displayPath;
  } finally {
    if (trackedPair) {
      unmarkVisitedPair(ctx.visited, oldValue, newValue);
    }
  }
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

function docToJsSafely(
  doc: Document.Parsed,
  filePath: string,
  sideLabel: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly issue: IndependentVerifyIssue } {
  try {
    return { ok: true, value: doc.toJS({ maxAliasCount: MAX_YAML_ALIAS_COUNT }) };
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      issue: {
        file: filePath,
        line: 1,
        message: `YAML ${sideLabel}解析值展开失败（独立核对未通过）：${detail}`,
      },
    };
  }
}

function compareYamlDocumentValues(
  filePath: string,
  oldContent: string,
  newContent: string,
  oldDocs: readonly Document.Parsed[],
  newDocs: readonly Document.Parsed[],
  validatedPaths: ReadonlySet<string>,
): readonly IndependentVerifyIssue[] {
  if (oldDocs.length !== newDocs.length) {
    return [
      {
        file: filePath,
        line: firstDifferingLine(oldContent, newContent),
        message: "YAML 文档数量与改动前不一致（独立核对未通过）。",
      },
    ];
  }
  for (let i = 0; i < oldDocs.length; i += 1) {
    const oldDoc = oldDocs[i];
    const newDoc = newDocs[i];
    if (oldDoc === undefined || newDoc === undefined) continue;
    const oldJs = docToJsSafely(oldDoc, filePath, "改动前");
    if (!oldJs.ok) return [oldJs.issue];
    const newJs = docToJsSafely(newDoc, filePath, "改动后");
    if (!newJs.ok) return [newJs.issue];

    const ctx: YamlCompareContext = {
      docIndex: i,
      validatedRunPaths: validatedPaths,
      visited: new WeakMap<object, WeakSet<object>>(),
    };
    const diffPath = compareYamlValues(oldJs.value, newJs.value, [], ctx, "");
    if (diffPath !== null) {
      const label = diffPath.length > 0 ? `（路径 ${diffPath}）` : "";
      return [
        {
          file: filePath,
          line: firstDifferingLine(oldContent, newContent),
          message: `YAML 解析值与改动前不一致（独立核对未通过）${label}。`,
        },
      ];
    }
  }
  return [];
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

  const valueIssues = compareYamlDocumentValues(
    filePath,
    oldContent,
    newContent,
    oldParsed.docs,
    newParsed.docs,
    runCheck.validatedPaths,
  );
  if (valueIssues.length > 0) {
    return { issues: valueIssues, extraOldSpans: [] };
  }
  return { issues: [], extraOldSpans: runCheck.extraOldSpans };
}
