import { decodeBytesToScanLines, detectBinaryBytes } from "../shared/binary-text.ts";
import {
  captureReadOnlyGitBuffer,
  captureReadOnlyGitText,
  formatGitFailure,
} from "./git-command.ts";
import {
  formatPathToken,
  isZeroSha,
  type ScanSourceLine,
  type ScanVirtualFile,
} from "../shared/types.ts";

const FULL_HEX_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const OCTAL_MODE_RE = /^[0-7]{6}$/u;
const DIFF_STATUS_RE = /^(?:[AMDT]|[RC]\d{0,3})$/u;
const DECIMAL_SIZE_RE = /^\d+$/u;

export interface GitRangeLimits {
  readonly maxCommits?: number;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
}

export interface GitTagInput {
  readonly refName: string;
  readonly sha: string;
}

export interface ExtractedGitChangedFile {
  readonly status: "A" | "M" | "R" | "C" | "D" | "T";
  readonly oldPath?: string;
  readonly path: string;
  readonly oldMode: string;
  readonly newMode: string;
  readonly blobSha?: string;
  readonly sizeBytes?: number;
  readonly isBinary?: boolean;
  readonly bytes?: Buffer;
}

export interface ExtractedGitCommit {
  readonly sha: string;
  readonly shortSha: string;
  readonly parents: readonly string[];
  readonly authorName: string;
  readonly authorEmail: string;
  readonly committerName: string;
  readonly committerEmail: string;
  readonly message: string;
  readonly changedFiles: readonly ExtractedGitChangedFile[];
}

export interface ExtractedGitTag {
  readonly refName: string;
  readonly sha: string;
  readonly content: string;
}

export type GitRangeExtractFailure = {
  readonly ok: false;
  readonly code: "invalid_git" | "git_error" | "limit_exceeded";
  readonly limitKind?: "max_commits" | "max_file_bytes" | "max_total_bytes";
  readonly message: string;
};

export type GitRangeExtractOutcome =
  | {
      readonly ok: true;
      readonly commits: readonly ExtractedGitCommit[];
      readonly tags: readonly ExtractedGitTag[];
      readonly virtualFiles: readonly ScanVirtualFile[];
      readonly totalFileBytes: number;
    }
  | GitRangeExtractFailure;

export interface RawDiffEntry {
  readonly status: "A" | "M" | "R" | "C" | "D" | "T";
  readonly oldMode: string;
  readonly newMode: string;
  readonly newSha: string;
  readonly oldPath?: string;
  readonly path: string;
}

export interface GitRangeCtx {
  readonly gitBin: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

function normalizeStatusCode(raw: string): "A" | "M" | "R" | "C" | "D" | "T" {
  const ch = raw[0];
  if (ch === "A" || ch === "M" || ch === "R" || ch === "C" || ch === "D" || ch === "T") {
    return ch;
  }
  return "M";
}

export function parseRawDiffTreeZ(output: string): readonly RawDiffEntry[] {
  const tokens = output.split("\0");
  const entries: RawDiffEntry[] = [];
  for (let i = 0; i < tokens.length; ) {
    const header = tokens[i] ?? "";
    if (!header.startsWith(":")) {
      i += 1;
      continue;
    }
    const parts = header.slice(1).split(" ");
    const oldMode = parts[0] ?? "";
    const newMode = parts[1] ?? "";
    const newSha = parts[3] ?? "";
    const status = normalizeStatusCode(parts[4] ?? "M");
    const firstPath = tokens[i + 1];
    if (firstPath === undefined) break;

    if (status === "R" || status === "C") {
      const secondPath = tokens[i + 2];
      if (secondPath === undefined) break;
      entries.push({ status, oldMode, newMode, newSha, oldPath: firstPath, path: secondPath });
      i += 3;
    } else {
      entries.push({ status, oldMode, newMode, newSha, path: firstPath });
      i += 2;
    }
  }
  return entries;
}

export function buildCommitMetaVirtualFile(
  commit: ExtractedGitCommit,
  commitIndex: number,
): ScanVirtualFile | null {
  const scope = `commit #${String(commitIndex)} (${commit.shortSha})`;
  const lines: ScanSourceLine[] = [];
  if (commit.authorName.length > 0 || commit.authorEmail.length > 0) {
    lines.push({
      location: `${scope}, author`,
      text: `${commit.authorName} <${commit.authorEmail}>`,
    });
  }
  if (commit.committerName.length > 0 || commit.committerEmail.length > 0) {
    lines.push({
      location: `${scope}, committer`,
      text: `${commit.committerName} <${commit.committerEmail}>`,
    });
  }
  for (const [idx, line] of commit.message.split("\n").entries()) {
    if (line.trim().length > 0) {
      lines.push({
        location: `${scope}, message line ${String(idx + 1)}`,
        text: line,
      });
    }
  }
  return lines.length > 0
    ? { locationPrefix: `${scope} metadata`, safeLocationPrefix: `${scope} metadata`, lines }
    : null;
}

async function readBlobSize(ctx: GitRangeCtx, blobSha: string): Promise<number | null> {
  const res = await captureReadOnlyGitText(ctx.gitBin, ["cat-file", "-s", blobSha], ctx.cwd, ctx.env);
  if (res.exitCode !== 0) return null;
  const parsed = Number.parseInt(res.stdout.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseStrictStatusCode(raw: string): "A" | "M" | "R" | "C" | "D" | "T" | null {
  if (!DIFF_STATUS_RE.test(raw)) return null;
  const ch = raw[0];
  if (ch === "A" || ch === "M" || ch === "R" || ch === "C" || ch === "D" || ch === "T") {
    return ch;
  }
  return null;
}

function parseStrictDiffHeader(
  header: string,
): { readonly oldMode: string; readonly newMode: string; readonly newSha: string; readonly status: RawDiffEntry["status"] } | null {
  if (!header.startsWith(":")) return null;
  const parts = header.slice(1).split(" ");
  if (parts.length !== 5) return null;
  const [oldMode, newMode, oldSha, newSha, rawStatus] = parts;
  if (
    oldMode === undefined ||
    newMode === undefined ||
    oldSha === undefined ||
    newSha === undefined ||
    rawStatus === undefined
  ) {
    return null;
  }
  if (
    !OCTAL_MODE_RE.test(oldMode) ||
    !OCTAL_MODE_RE.test(newMode) ||
    !FULL_HEX_SHA_RE.test(oldSha) ||
    !FULL_HEX_SHA_RE.test(newSha)
  ) {
    return null;
  }
  const status = parseStrictStatusCode(rawStatus);
  if (status === null) return null;
  return { oldMode, newMode, newSha, status };
}

function readBatchDiffEntry(
  tokens: readonly string[],
  startIndex: number,
  header: { readonly oldMode: string; readonly newMode: string; readonly newSha: string; readonly status: RawDiffEntry["status"] },
): { readonly ok: true; readonly entry: RawDiffEntry; readonly nextIndex: number } | GitRangeExtractFailure {
  const firstPath = tokens[startIndex + 1];
  if (firstPath === undefined || firstPath.length === 0) {
    return {
      ok: false,
      code: "git_error",
      message: "git diff-tree --stdin returned malformed path entry",
    };
  }
  if (header.status === "R" || header.status === "C") {
    const secondPath = tokens[startIndex + 2];
    if (secondPath === undefined || secondPath.length === 0) {
      return {
        ok: false,
        code: "git_error",
        message: "git diff-tree --stdin returned malformed rename/copy entry",
      };
    }
    return {
      ok: true,
      entry: {
        status: header.status,
        oldMode: header.oldMode,
        newMode: header.newMode,
        newSha: header.newSha,
        oldPath: firstPath,
        path: secondPath,
      },
      nextIndex: startIndex + 3,
    };
  }
  return {
    ok: true,
    entry: {
      status: header.status,
      oldMode: header.oldMode,
      newMode: header.newMode,
      newSha: header.newSha,
      path: firstPath,
    },
    nextIndex: startIndex + 2,
  };
}

function appendDedupedCommitEntry(
  byCommit: Map<string, Map<string, RawDiffEntry>>,
  commitSha: string,
  entry: RawDiffEntry,
): void {
  const deduped = byCommit.get(commitSha);
  if (deduped === undefined) return;
  const key = `${entry.status}\0${entry.oldPath ?? ""}\0${entry.path}\0${entry.newSha}`;
  if (!deduped.has(key)) deduped.set(key, entry);
}

export function parseBatchDiffTreeZ(
  output: string,
  expectedShas: ReadonlySet<string>,
):
  | { readonly ok: true; readonly byCommit: Map<string, Map<string, RawDiffEntry>> }
  | GitRangeExtractFailure {
  const byCommit = new Map<string, Map<string, RawDiffEntry>>();
  if (output.length === 0) return { ok: true, byCommit };
  if (!output.endsWith("\0")) {
    return { ok: false, code: "git_error", message: "git diff-tree --stdin output was truncated" };
  }
  const tokens = output.slice(0, -1).split("\0");
  let currentSha: string | null = null;
  for (let i = 0; i < tokens.length; ) {
    const token = tokens[i] ?? "";
    if (FULL_HEX_SHA_RE.test(token) && expectedShas.has(token)) {
      currentSha = token;
      if (!byCommit.has(currentSha)) byCommit.set(currentSha, new Map());
      i += 1;
      continue;
    }
    if (currentSha === null) {
      return { ok: false, code: "git_error", message: "git diff-tree --stdin output missing commit id header" };
    }
    const header = parseStrictDiffHeader(token);
    if (header === null) {
      return { ok: false, code: "git_error", message: "git diff-tree --stdin returned malformed diff header" };
    }
    const parsed = readBatchDiffEntry(tokens, i, header);
    if (!parsed.ok) return parsed;
    appendDedupedCommitEntry(byCommit, currentSha, parsed.entry);
    i = parsed.nextIndex;
  }
  return { ok: true, byCommit };
}

export function isReadableBlobEntry(entry: RawDiffEntry): boolean {
  return (
    entry.status !== "D" &&
    entry.newMode !== "160000" &&
    !isZeroSha(entry.newSha) &&
    entry.newSha.length >= 40
  );
}

export function checkBlobLimits(
  blobSha: string,
  sizeBytes: number,
  limits: GitRangeLimits,
  totalBytesRef: { value: number },
): GitRangeExtractFailure | null {
  if (limits.maxFileBytes !== undefined && sizeBytes > limits.maxFileBytes) {
    return {
      ok: false,
      code: "limit_exceeded",
      limitKind: "max_file_bytes",
      message: `blob ${blobSha.slice(0, 8)} exceeds maxFileBytes (${String(sizeBytes)} > ${String(limits.maxFileBytes)})`,
    };
  }
  totalBytesRef.value += sizeBytes;
  if (limits.maxTotalBytes !== undefined && totalBytesRef.value > limits.maxTotalBytes) {
    return {
      ok: false,
      code: "limit_exceeded",
      limitKind: "max_total_bytes",
      message: `total extracted bytes exceed maxTotalBytes (${String(totalBytesRef.value)} > ${String(limits.maxTotalBytes)})`,
    };
  }
  return null;
}

function pushOldRenamePathVirtualFile(
  scopePrefix: string,
  fileIndex: number,
  entry: RawDiffEntry,
  virtualFiles: ScanVirtualFile[],
): void {
  if (entry.oldPath === undefined || entry.oldPath === entry.path) return;
  const safeScope = `${scopePrefix}, file #${String(fileIndex)} renamed-from`;
  virtualFiles.push({
    relPath: entry.oldPath,
    locationPrefix: `${safeScope} (${formatPathToken(entry.oldPath)})`,
    safeLocationPrefix: safeScope,
    lines: [],
  });
}

export function pushBlobVirtualFiles(
  scopePrefix: string,
  fileIndex: number,
  entry: RawDiffEntry,
  bytes: Buffer,
  virtualFiles: ScanVirtualFile[],
): void {
  const safeScope = `${scopePrefix}, file #${String(fileIndex)}`;
  const filePrefix = `${safeScope} (${formatPathToken(entry.path)})`;
  virtualFiles.push({
    relPath: entry.path,
    locationPrefix: filePrefix,
    safeLocationPrefix: safeScope,
    lines: decodeBytesToScanLines(bytes, filePrefix),
  });
  pushOldRenamePathVirtualFile(scopePrefix, fileIndex, entry, virtualFiles);
}

export function buildMetadataOnlyChangedFile(
  scopePrefix: string,
  fileIndex: number,
  entry: RawDiffEntry,
  virtualFiles: ScanVirtualFile[],
): ExtractedGitChangedFile {
  if (entry.status !== "D") {
    const safeScope = `${scopePrefix}, file #${String(fileIndex)}`;
    virtualFiles.push({
      relPath: entry.path,
      locationPrefix: `${safeScope} (${formatPathToken(entry.path)})`,
      safeLocationPrefix: safeScope,
      lines: [],
    });
    pushOldRenamePathVirtualFile(scopePrefix, fileIndex, entry, virtualFiles);
  }
  return {
    status: entry.status,
    ...(entry.oldPath !== undefined ? { oldPath: entry.oldPath } : {}),
    path: entry.path,
    oldMode: entry.oldMode,
    newMode: entry.newMode,
  };
}

async function readCachedBlob(
  ctx: GitRangeCtx,
  blobSha: string,
  blobCache: Map<string, Buffer> | undefined,
): Promise<{ readonly ok: true; readonly bytes: Buffer } | GitRangeExtractFailure> {
  const cached = blobCache?.get(blobSha);
  if (cached !== undefined) return { ok: true, bytes: cached };
  const blobRes = await captureReadOnlyGitBuffer(
    ctx.gitBin,
    ["cat-file", "blob", blobSha],
    ctx.cwd,
    ctx.env,
  );
  if (blobRes.exitCode !== 0) {
    return {
      ok: false,
      code: "git_error",
      message: formatGitFailure("git cat-file blob", blobRes.exitCode, blobRes.stderr),
    };
  }
  blobCache?.set(blobSha, blobRes.stdout);
  return { ok: true, bytes: blobRes.stdout };
}

export async function readBlobSizesBatch(
  ctx: GitRangeCtx,
  blobShas: readonly string[],
): Promise<
  | { readonly ok: true; readonly sizes: Map<string, number> }
  | GitRangeExtractFailure
> {
  const sizes = new Map<string, number>();
  if (blobShas.length === 0) return { ok: true, sizes };
  const res = await captureReadOnlyGitBuffer(
    ctx.gitBin,
    ["cat-file", "--batch-check"],
    ctx.cwd,
    ctx.env,
    { stdin: `${blobShas.join("\n")}\n` },
  );
  if (res.exitCode !== 0) {
    return {
      ok: false,
      code: "git_error",
      message: formatGitFailure("git cat-file --batch-check", res.exitCode, res.stderr),
    };
  }
  if (res.stdout.length === 0 || res.stdout[res.stdout.length - 1] !== 0x0a) {
    return {
      ok: false,
      code: "git_error",
      message: "git cat-file --batch-check output was empty or truncated",
    };
  }
  const lines = res.stdout.subarray(0, -1).toString("latin1").split("\n");
  if (lines.length !== blobShas.length) {
    return {
      ok: false,
      code: "git_error",
      message: `git cat-file --batch-check line count mismatch (${String(lines.length)} != ${String(blobShas.length)})`,
    };
  }
  for (const [idx, expectedSha] of blobShas.entries()) {
    const line = lines[idx] ?? "";
    const parts = line.split(" ");
    const [foundSha, foundType, sizeText] = parts;
    const parsedSize =
      sizeText !== undefined && DECIMAL_SIZE_RE.test(sizeText) ? Number(sizeText) : Number.NaN;
    if (
      parts.length !== 3 ||
      foundSha !== expectedSha ||
      foundType !== "blob" ||
      !Number.isSafeInteger(parsedSize)
    ) {
      return {
        ok: false,
        code: "git_error",
        message: `git cat-file --batch-check did not return blob ${expectedSha.slice(0, 8)}`,
      };
    }
    sizes.set(expectedSha, parsedSize);
  }
  return { ok: true, sizes };
}

export async function extractSingleChangedEntry(params: {
  readonly ctx: GitRangeCtx;
  readonly scopePrefix: string;
  readonly fileIndex: number;
  readonly entry: RawDiffEntry;
  readonly limits: GitRangeLimits;
  readonly totalBytesRef: { value: number };
  readonly virtualFiles: ScanVirtualFile[];
  readonly blobCache?: Map<string, Buffer>;
}): Promise<
  | { readonly ok: true; readonly file: ExtractedGitChangedFile }
  | GitRangeExtractFailure
> {
  const { ctx, scopePrefix, fileIndex, entry, limits, totalBytesRef, virtualFiles } = params;
  if (!isReadableBlobEntry(entry)) {
    return { ok: true, file: buildMetadataOnlyChangedFile(scopePrefix, fileIndex, entry, virtualFiles) };
  }

  const cachedBytes = params.blobCache?.get(entry.newSha);
  const sizeBytes =
    cachedBytes !== undefined ? cachedBytes.length : await readBlobSize(ctx, entry.newSha);
  if (sizeBytes === null) {
    return { ok: false, code: "git_error", message: `failed to read size of blob ${entry.newSha}` };
  }
  const limitErr = checkBlobLimits(entry.newSha, sizeBytes, limits, totalBytesRef);
  if (limitErr !== null) return limitErr;

  const blobRes = await readCachedBlob(ctx, entry.newSha, params.blobCache);
  if (!blobRes.ok) return blobRes;
  pushBlobVirtualFiles(scopePrefix, fileIndex, entry, blobRes.bytes, virtualFiles);
  return {
    ok: true,
    file: {
      status: entry.status,
      ...(entry.oldPath !== undefined ? { oldPath: entry.oldPath } : {}),
      path: entry.path,
      oldMode: entry.oldMode,
      newMode: entry.newMode,
      blobSha: entry.newSha,
      sizeBytes,
      isBinary: detectBinaryBytes(blobRes.bytes),
      bytes: blobRes.bytes,
    },
  };
}
