import { extractBinaryQuoteCandidateLines } from "./binary-quote-extract.ts";
import { captureReadOnlyGitBuffer, formatGitFailure } from "./git-command.ts";
import { parseDiffEntries, type DiffLocationFormatter } from "./diff-parser.ts";
import { runGitTextOrError, type GitExecContext } from "./git-extract.ts";
import { listTreeBlobs } from "./git-pre-push-range.ts";
import { isZeroSha } from "../shared/types.ts";

export interface PrePushAddedLine {
  readonly lineNumber: number;
  readonly text: string;
}

export interface PrePushAddedFile {
  readonly path: string;
  readonly addedLines: readonly PrePushAddedLine[];
}

export interface PrePushAddedBlob {
  readonly sha: string;
  readonly shortSha: string;
  readonly refToken: string;
  readonly path?: string;
  readonly lines: readonly PrePushAddedLine[];
}

interface CombinedRawDiffEntry {
  readonly path: string;
  readonly newMode: string;
  readonly oldShas: readonly string[];
  readonly newSha: string;
  readonly status: string;
}

const LINE_NUMBER_FORMATTER: DiffLocationFormatter = {
  filePrefix: (prefix, filePath) => `${prefix}${filePath}`,
  fileLine: (prefix, filePath, lineNumber) => `${prefix}${filePath}\0${String(lineNumber)}`,
};

const TEXT_HUNK_HEADER_RE = /^@{2,}\s+(?:-\d+(?:,\d+)?\s+)+\+\d+(?:,\d+)?\s+@{2,}/u;

function decodeBlobToAddedLines(bytes: Buffer): readonly PrePushAddedLine[] {
  return extractBinaryQuoteCandidateLines(bytes);
}

function parseCombinedRawDiffZ(output: string): readonly CombinedRawDiffEntry[] {
  const tokens = output.split("\0");
  const out: CombinedRawDiffEntry[] = [];
  for (let i = 0; i < tokens.length; ) {
    const header = tokens[i] ?? "";
    if (!header.startsWith(":")) {
      i += 1;
      continue;
    }
    let colons = 0;
    while (colons < header.length && header[colons] === ":") colons += 1;
    const parts = header.slice(colons).split(" ");
    const newMode = parts[colons] ?? "";
    const oldShas = parts.slice(colons + 1, colons * 2 + 1);
    const newSha = parts[colons * 2 + 1] ?? "";
    const status = parts[colons * 2 + 2] ?? "";
    const filePath = tokens[i + 1];
    if (filePath === undefined) break;
    out.push({ path: filePath, newMode, oldShas, newSha, status });
    i += 2;
  }
  return out;
}

function isNewlyIntroducedPathEntry(entry: CombinedRawDiffEntry): boolean {
  if (entry.path.length === 0 || /^D+$/u.test(entry.status)) return false;
  return entry.oldShas.length > 0 && entry.oldShas.every(isZeroSha);
}

function shouldDecodeFallbackBlob(
  entry: CombinedRawDiffEntry,
  filesWithTextHunk: ReadonlySet<string>,
  seenPaths: ReadonlySet<string>,
): boolean {
  if (filesWithTextHunk.has(entry.path) || seenPaths.has(entry.path)) return false;
  if (/^D+$/u.test(entry.status) || entry.newMode === "160000") return false;
  if (isZeroSha(entry.newSha) || entry.newSha.length < 40) return false;
  return !entry.oldShas.includes(entry.newSha);
}

export function collectFilesWithTextHunks(diffStdout: string): ReadonlySet<string> {
  const withHunk = new Set<string>();
  let currentFile: string | null = null;
  for (const line of diffStdout.split("\n")) {
    if (line.startsWith("diff --git ")) {
      currentFile = null;
    } else if (line.startsWith("diff --cc ")) {
      currentFile = line.slice("diff --cc ".length).trim();
    } else if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      currentFile = target === "/dev/null" ? null : target.startsWith("b/") ? target.slice(2) : target;
    } else if (currentFile !== null && TEXT_HUNK_HEADER_RE.test(line)) {
      withHunk.add(currentFile);
    }
  }
  return withHunk;
}

export function parseAddedFilesFromDiff(diffStdout: string): readonly PrePushAddedFile[] {
  const entries = parseDiffEntries(diffStdout, "", LINE_NUMBER_FORMATTER);
  const files: PrePushAddedFile[] = [];
  for (const entry of entries) {
    if (entry.relPath === undefined || entry.lines.length === 0) continue;
    const addedLines: PrePushAddedLine[] = [];
    for (const line of entry.lines) {
      const sepIdx = line.location.lastIndexOf("\0");
      const rawLineNo = sepIdx === -1 ? line.location : line.location.slice(sepIdx + 1);
      const parsed = Number.parseInt(rawLineNo, 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        addedLines.push({ lineNumber: parsed, text: line.text });
      }
    }
    if (addedLines.length > 0) {
      files.push({ path: entry.relPath, addedLines });
    }
  }
  return files;
}

export async function appendBinaryFallbackFiles(params: {
  readonly ctx: GitExecContext;
  readonly sha: string;
  readonly filesWithTextHunk: ReadonlySet<string>;
  readonly files: PrePushAddedFile[];
  readonly addedPaths?: string[];
}): Promise<string | null> {
  const rawRes = await runGitTextOrError(
    params.ctx,
    [
      "-c",
      "core.quotepath=false",
      "diff-tree",
      "-r",
      "--root",
      "--cc",
      "--raw",
      "-z",
      "--no-abbrev",
      "--no-commit-id",
      "--no-renames",
      params.sha,
    ],
    "git diff-tree --raw",
  );
  if (!rawRes.ok) return rawRes.message;

  const seenAddedPaths = new Set(params.addedPaths ?? []);
  const seenPaths = new Set(params.files.map((f) => f.path));
  for (const entry of parseCombinedRawDiffZ(rawRes.stdout)) {
    if (params.addedPaths !== undefined && isNewlyIntroducedPathEntry(entry) && !seenAddedPaths.has(entry.path)) {
      seenAddedPaths.add(entry.path);
      params.addedPaths.push(entry.path);
    }
    if (!shouldDecodeFallbackBlob(entry, params.filesWithTextHunk, seenPaths)) {
      continue;
    }
    const blobRes = await captureReadOnlyGitBuffer(
      params.ctx.gitBin,
      ["cat-file", "blob", entry.newSha],
      params.ctx.cwd,
      params.ctx.env,
    );
    if (blobRes.exitCode !== 0) {
      return formatGitFailure("git cat-file blob", blobRes.exitCode, blobRes.stderr);
    }
    const addedLines = decodeBlobToAddedLines(blobRes.stdout);
    if (addedLines.length > 0) {
      seenPaths.add(entry.path);
      params.files.push({ path: entry.path, addedLines });
    }
  }
  return null;
}

export async function extractBareBlobObject(params: {
  readonly ctx: GitExecContext;
  readonly blobSha: string;
  readonly refToken: string;
  readonly path?: string;
  readonly blobs: PrePushAddedBlob[];
}): Promise<string | null> {
  const blobRes = await captureReadOnlyGitBuffer(
    params.ctx.gitBin,
    ["cat-file", "blob", params.blobSha],
    params.ctx.cwd,
    params.ctx.env,
  );
  if (blobRes.exitCode !== 0) {
    return formatGitFailure("git cat-file blob", blobRes.exitCode, blobRes.stderr);
  }
  const lines = decodeBlobToAddedLines(blobRes.stdout);
  if (lines.length > 0 || (params.path !== undefined && params.path.length > 0)) {
    params.blobs.push({
      sha: params.blobSha,
      shortSha: params.blobSha.slice(0, 8),
      refToken: params.refToken,
      ...(params.path !== undefined ? { path: params.path } : {}),
      lines,
    });
  }
  return null;
}

export async function extractTreeBlobObjects(params: {
  readonly ctx: GitExecContext;
  readonly treeSha: string;
  readonly refToken: string;
  readonly blobs: PrePushAddedBlob[];
}): Promise<string | null> {
  const listed = await listTreeBlobs(params.ctx, params.treeSha);
  if (!listed.ok) return listed.message;

  for (const { blobSha, relPath } of listed.entries) {
    const err = await extractBareBlobObject({
      ctx: params.ctx,
      blobSha,
      refToken: params.refToken,
      path: relPath,
      blobs: params.blobs,
    });
    if (err !== null) return err;
  }
  return null;
}
