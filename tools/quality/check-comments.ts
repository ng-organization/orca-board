import { readFile, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  formatUnknownError,
  isEnoentError,
  listGitTrackedFiles,
  readRepoTrackedFileText,
  runCliIfMain,
  runCommandBuffer,
} from "./check-shared.ts";
import { findTouchedSegments } from "./comments/comment-diff.ts";
import { extractComments, isCheckedCommentFile } from "./comments/comment-extract.ts";
import {
  TOOL_COMMENT_MARKERS,
  groupCommentSegments,
  isAllowedCommentSegment,
} from "./comments/comment-rules.ts";
import type {
  CommentCheckResult,
  CommentMarkerRule,
  CommentViolation,
  ExtractedComment,
} from "./comments/comment-types.ts";

export {
  TOOL_COMMENT_MARKERS,
  extractComments,
  type CommentCheckResult,
  type CommentMarkerRule,
  type CommentViolation,
  type ExtractedComment,
};

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const VIOLATION_MESSAGE =
  "注释只允许指向外部网址或工具必须读的标记。请删掉这处注释；如有坑要记住，请写成一条会红的测试。";

interface DiffEntry {
  readonly status: string;
  readonly oldPath: string | null;
  readonly newPath: string;
}

export function validateFullCheckDir(raw: string, sourceLabel: string): string {
  if (raw.includes("\0")) {
    throw new Error(`${sourceLabel}中的路径包含非法空字符：${JSON.stringify(raw)}`);
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`${sourceLabel}中的路径不能为空`);
  }
  if (trimmed.includes("\\") || trimmed.startsWith("/") || /^[A-Za-z]:/u.test(trimmed)) {
    throw new Error(`${sourceLabel}中的路径必须是相对路径，不能包含反斜杠或使用绝对路径：${trimmed}`);
  }
  const normalized = trimmed.replace(/\/+$/u, "");
  if (normalized.length === 0) {
    throw new Error(`${sourceLabel}中的路径无效：${trimmed}`);
  }
  if (normalized.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..")) {
    throw new Error(`${sourceLabel}中的路径无效或越界（不能包含空段、. 或 ..）：${trimmed}`);
  }
  return normalized;
}

function isEnotdirError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === "ENOTDIR";
}

export function parseFullDirsContent(content: string): readonly string[] {
  return content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => validateFullCheckDir(line, "整份查目录名单"));
}

async function assertRepoDirExists(repoRoot: string, dir: string): Promise<void> {
  const validDir = validateFullCheckDir(dir, "整份查目录名单");
  let stats;
  try {
    stats = await stat(join(repoRoot, validDir));
  } catch (err: unknown) {
    if (isEnoentError(err) || isEnotdirError(err)) {
      throw new Error(`整份查目录名单中的目录不存在：${validDir}`, { cause: err });
    }
    throw new Error(`无法读取整份查目录名单中的目录：${validDir}（${formatUnknownError(err)}）`, {
      cause: err,
    });
  }
  if (!stats.isDirectory()) {
    throw new Error(`整份查目录名单中的路径不是目录：${validDir}`);
  }
}

async function readFullDirsFile(repoRoot: string, filePath: string): Promise<readonly string[]> {
  let content: string;
  try {
    content = await readFile(resolve(repoRoot, filePath), "utf8");
  } catch (err: unknown) {
    throw new Error(`整份查目录名单文件不存在或无法读取：${filePath}（${formatUnknownError(err)}）`, {
      cause: err,
    });
  }
  const dirs = parseFullDirsContent(content);
  if (dirs.length === 0) {
    throw new Error(`整份查目录名单文件为空，没有有效目录行：${filePath}`);
  }
  for (const dir of dirs) {
    await assertRepoDirExists(repoRoot, dir);
  }
  return dirs;
}

function isUnderFullCheckDirs(
  filePath: string,
  fullCheckDirs: readonly string[],
): boolean {
  const normalized = filePath.replace(/\\/gu, "/");
  return fullCheckDirs.some((dir) => normalized === dir || normalized.startsWith(`${dir}/`));
}

export function checkFileComments(
  filePath: string,
  content: string,
): readonly CommentViolation[] {
  const comments = extractComments(filePath, content);
  const segments = groupCommentSegments(filePath, content, comments);
  const violations: CommentViolation[] = [];
  for (const segment of segments) {
    if (!isAllowedCommentSegment(filePath, content, segment)) {
      violations.push({
        file: filePath,
        line: segment.startLine,
        message: VIOLATION_MESSAGE,
      });
    }
  }
  return violations;
}

function readDiffEntry(
  parts: readonly string[],
  idx: number,
): { readonly entry: DiffEntry | null; readonly nextIdx: number } {
  const status = parts[idx];
  if (status === undefined) {
    return { entry: null, nextIdx: parts.length };
  }
  if (status.startsWith("R") || status.startsWith("C")) {
    const oldPath = parts[idx + 1];
    const newPath = parts[idx + 2];
    const entry =
      oldPath !== undefined && newPath !== undefined
        ? { status, oldPath, newPath }
        : null;
    return { entry, nextIdx: idx + 3 };
  }
  const path = parts[idx + 1];
  const entry =
    path !== undefined && !status.startsWith("D")
      ? { status, oldPath: status.startsWith("A") ? null : path, newPath: path }
      : null;
  return { entry, nextIdx: idx + 2 };
}

function parseNameStatusZ(output: string): readonly DiffEntry[] {
  const parts = output.split("\0").filter((entry) => entry.length > 0);
  const entries: DiffEntry[] = [];
  let idx = 0;
  while (idx < parts.length) {
    const parsed = readDiffEntry(parts, idx);
    if (parsed.entry !== null) {
      entries.push(parsed.entry);
    }
    idx = parsed.nextIdx;
  }
  return entries;
}

async function resolveMergeBase(repoRoot: string, baseRef: string): Promise<string> {
  const out = await runCommandBuffer(
    "git",
    ["--no-optional-locks", "merge-base", "HEAD", baseRef],
    repoRoot,
  );
  const sha = UTF8_DECODER.decode(out).trim();
  if (sha.length === 0) {
    throw new Error(`无法计算与 ${baseRef} 的共同分叉点`);
  }
  return sha;
}

async function readFileAtCommit(
  repoRoot: string,
  commitSha: string,
  filePath: string,
): Promise<{ readonly ok: true; readonly content: string } | { readonly ok: false; readonly reason: "missing_or_binary" }> {
  try {
    const buf = await runCommandBuffer(
      "git",
      ["--no-optional-locks", "show", `${commitSha}:${filePath}`],
      repoRoot,
    );
    if (buf.includes(0)) {
      return { ok: false, reason: "missing_or_binary" };
    }
    return { ok: true, content: UTF8_DECODER.decode(buf) };
  } catch {
    return { ok: false, reason: "missing_or_binary" };
  }
}

async function checkDiffEntry(
  repoRoot: string,
  mergeBase: string,
  entry: DiffEntry,
): Promise<readonly CommentViolation[]> {
  if (entry.status === "R100" || entry.status === "C100") {
    return [];
  }
  const newContent = await readRepoTrackedFileText(repoRoot, entry.newPath);
  if (newContent === null) {
    return [];
  }
  if (entry.oldPath === null) {
    return checkFileComments(entry.newPath, newContent);
  }
  const oldFile = await readFileAtCommit(repoRoot, mergeBase, entry.oldPath);
  if (!oldFile.ok || oldFile.content.length === 0) {
    return checkFileComments(entry.newPath, newContent);
  }
  const oldSegments = groupCommentSegments(
    entry.oldPath,
    oldFile.content,
    extractComments(entry.oldPath, oldFile.content),
  );
  const newSegments = groupCommentSegments(
    entry.newPath,
    newContent,
    extractComments(entry.newPath, newContent),
  );
  const touched = findTouchedSegments(oldSegments, newSegments);
  const violations: CommentViolation[] = [];
  for (const segment of touched) {
    if (!isAllowedCommentSegment(entry.newPath, newContent, segment)) {
      violations.push({
        file: entry.newPath,
        line: segment.startLine,
        message: VIOLATION_MESSAGE,
      });
    }
  }
  return violations;
}

export async function checkRepoComments(options: {
  readonly repoRoot: string;
  readonly baseRef?: string;
  readonly fullCheckDirs?: readonly string[];
}): Promise<CommentCheckResult> {
  const baseRef = options.baseRef ?? "origin/main";
  const normalizedDirs = (options.fullCheckDirs ?? []).map((dir) =>
    validateFullCheckDir(dir, "整份查目录参数"),
  );
  const trackedFiles = (await listGitTrackedFiles(options.repoRoot)).filter(isCheckedCommentFile);
  const trackedSet = new Set(trackedFiles);
  const fullCheckedSet = new Set<string>();
  const violations: CommentViolation[] = [];

  for (const file of trackedFiles) {
    if (!isUnderFullCheckDirs(file, normalizedDirs)) continue;
    fullCheckedSet.add(file);
    const content = await readRepoTrackedFileText(options.repoRoot, file);
    if (content !== null) {
      violations.push(...checkFileComments(file, content));
    }
  }

  const mergeBase = await resolveMergeBase(options.repoRoot, baseRef);
  const diffOut = await runCommandBuffer(
    "git",
    ["--no-optional-locks", "diff", "-M", "--name-status", "-z", mergeBase],
    options.repoRoot,
  );
  const diffEntries = parseNameStatusZ(UTF8_DECODER.decode(diffOut)).filter(
    (entry) =>
      trackedSet.has(entry.newPath) &&
      !fullCheckedSet.has(entry.newPath),
  );

  let checkedFiles = fullCheckedSet.size;
  for (const entry of diffEntries) {
    checkedFiles += 1;
    violations.push(...(await checkDiffEntry(options.repoRoot, mergeBase, entry)));
  }

  violations.sort((a, b) => {
    const fileOrder = a.file.localeCompare(b.file);
    return fileOrder !== 0 ? fileOrder : a.line - b.line;
  });
  return {
    ok: violations.length === 0,
    checkedFiles,
    violations,
  };
}

function formatViolations(violations: readonly CommentViolation[]): string {
  return violations
    .map((v) => `${v.file}:${String(v.line)}: ${v.message}`)
    .join("\n");
}

function readSingleOption(
  name: string,
  list: readonly string[] | undefined,
): string | undefined {
  if (list === undefined || list.length === 0) {
    return undefined;
  }
  if (list.length > 1) {
    throw new Error(`参数 --${name} 不能重复传入（收到 ${String(list.length)} 次）`);
  }
  return list[0];
}

export function parseCommentCliArgs(args: readonly string[]): {
  readonly baseRef: string;
  readonly repoRoot: string;
  readonly fullDirsFile: string | undefined;
  readonly fullDirs: readonly string[];
} {
  const { values } = parseArgs({
    args: [...args],
    options: {
      base: { type: "string", multiple: true },
      "repo-root": { type: "string", multiple: true },
      "full-dir": { type: "string", multiple: true },
      "full-dirs-file": { type: "string", multiple: true },
    },
  });
  return {
    baseRef: readSingleOption("base", values.base) ?? "origin/main",
    repoRoot: readSingleOption("repo-root", values["repo-root"]) ?? process.cwd(),
    fullDirsFile: readSingleOption("full-dirs-file", values["full-dirs-file"]),
    fullDirs: (values["full-dir"] ?? []).map((dir) =>
      validateFullCheckDir(dir, "--full-dir 参数"),
    ),
  };
}

async function runCli(): Promise<void> {
  const cliArgs = parseCommentCliArgs(process.argv.slice(2));
  const fileDirs =
    cliArgs.fullDirsFile !== undefined
      ? await readFullDirsFile(cliArgs.repoRoot, cliArgs.fullDirsFile)
      : [];
  const result = await checkRepoComments({
    repoRoot: cliArgs.repoRoot,
    baseRef: cliArgs.baseRef,
    fullCheckDirs: [...fileDirs, ...cliArgs.fullDirs],
  });
  if (!result.ok) {
    process.stderr.write(
      `注释检查未通过，共 ${String(result.violations.length)} 处问题：\n${formatViolations(result.violations)}\n`,
    );
    process.exitCode = 1;
    return;
  }
  process.stdout.write(
    `注释检查通过：已检查 ${String(result.checkedFiles)} 个文件。\n`,
  );
}

runCliIfMain(import.meta.url, "注释检查", runCli);
