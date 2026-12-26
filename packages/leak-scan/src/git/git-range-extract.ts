import { detectBinaryBytes } from "../shared/binary-text.ts";
import {
  captureReadOnlyGitBuffer,
  captureReadOnlyGitText,
  formatGitFailure,
  verifyGitBinary,
} from "./git-command.ts";
import {
  buildCommitMetaVirtualFile,
  buildMetadataOnlyChangedFile,
  checkBlobLimits,
  isReadableBlobEntry,
  parseBatchDiffTreeZ,
  parseRawDiffTreeZ,
  pushBlobVirtualFiles,
  readBlobSizesBatch,
  type ExtractedGitChangedFile,
  type ExtractedGitCommit,
  type ExtractedGitTag,
  type GitRangeCtx,
  type GitRangeExtractFailure,
  type GitRangeExtractOutcome,
  type GitRangeLimits,
  type GitTagInput,
  type RawDiffEntry,
} from "./git-range-entries.ts";
import {
  extractRequestedTagsAndRefs,
  readBlobsInBatches,
  readGitIdentity,
  readGitObjectViews,
  type GitObjectView,
} from "./git-range-tags.ts";
import type { ScanVirtualFile } from "../shared/types.ts";

export {
  parseRawDiffTreeZ,
  type ExtractedGitChangedFile,
  type ExtractedGitCommit,
  type ExtractedGitTag,
  type GitRangeExtractOutcome,
  type GitRangeLimits,
  type GitTagInput,
};

const LOG_FIELD_COUNT = 7;
const SAFE_BATCH_LOG_ENCODINGS: ReadonlySet<string> = new Set([
  "utf-8",
  "utf8",
  "us-ascii",
  "ascii",
  "iso-8859-1",
  "iso8859-1",
  "iso88591",
  "latin1",
  "latin-1",
  "windows-1252",
  "cp1252",
  "gbk",
  "gb2312",
  "gb18030",
  "big5",
  "shift_jis",
  "sjis",
  "euc-jp",
  "euc-kr",
  "koi8-r",
]);

function canBatchLogWithShaPrefix(encoding: string | undefined): boolean {
  if (encoding === undefined) return true;
  return SAFE_BATCH_LOG_ENCODINGS.has(encoding.trim().toLowerCase());
}

interface CommitMetadata {
  readonly parents: readonly string[];
  readonly authorName: string;
  readonly authorEmail: string;
  readonly committerName: string;
  readonly committerEmail: string;
  readonly message: string;
}

function parseParentsField(parentsRaw: string): readonly string[] {
  const trimmed = parentsRaw.trim();
  return trimmed.length > 0 ? trimmed.split(/\s+/) : [];
}

const LOG_OUTPUT_ENCODING_KEYS = ["i18n.logOutputEncoding", "i18n.commitEncoding"] as const;

async function readLogOutputEncoding(
  ctx: GitRangeCtx,
): Promise<{ readonly ok: true; readonly encoding: string | undefined } | GitRangeExtractFailure> {
  for (const key of LOG_OUTPUT_ENCODING_KEYS) {
    const res = await captureReadOnlyGitText(
      ctx.gitBin,
      ["config", "--get", key],
      ctx.cwd,
      ctx.env,
    );
    if (res.exitCode === 0) {
      return { ok: true, encoding: res.stdout.trim() };
    }
    if (res.exitCode !== 1) {
      return {
        ok: false,
        code: "git_error",
        message: formatGitFailure(`git config --get ${key}`, res.exitCode, res.stderr),
      };
    }
  }
  return { ok: true, encoding: undefined };
}

async function readSingleCommitMetadata(
  ctx: GitRangeCtx,
  sha: string,
): Promise<{ readonly ok: true; readonly meta: CommitMetadata } | GitRangeExtractFailure> {
  const res = await captureReadOnlyGitText(
    ctx.gitBin,
    ["log", "-n", "1", "--no-show-signature", "--format=%P%x00%an%x00%ae%x00%cn%x00%ce%x00%B", sha],
    ctx.cwd,
    ctx.env,
  );
  if (res.exitCode !== 0) {
    return {
      ok: false,
      code: "git_error",
      message: formatGitFailure("git log -n 1", res.exitCode, res.stderr),
    };
  }
  const fields = res.stdout.split("\0");
  return {
    ok: true,
    meta: {
      parents: parseParentsField(fields[0] ?? ""),
      authorName: fields[1] ?? "",
      authorEmail: fields[2] ?? "",
      committerName: fields[3] ?? "",
      committerEmail: fields[4] ?? "",
      message: fields.slice(5).join("\0"),
    },
  };
}

async function readCommitMetadataBatch(
  ctx: GitRangeCtx,
  shas: readonly string[],
): Promise<
  | { readonly ok: true; readonly metadataBySha: Map<string, CommitMetadata> }
  | GitRangeExtractFailure
> {
  const metadataBySha = new Map<string, CommitMetadata>();
  if (shas.length === 0) return { ok: true, metadataBySha };

  const encodingRes = await readLogOutputEncoding(ctx);
  if (!encodingRes.ok) return encodingRes;
  if (!canBatchLogWithShaPrefix(encodingRes.encoding)) {
    for (const sha of shas) {
      const single = await readSingleCommitMetadata(ctx, sha);
      if (!single.ok) return single;
      metadataBySha.set(sha, single.meta);
    }
    return { ok: true, metadataBySha };
  }

  const res = await captureReadOnlyGitBuffer(
    ctx.gitBin,
    [
      "log",
      "-z",
      "--no-walk=unsorted",
      "--stdin",
      "--no-show-signature",
      "--format=%H%x00%P%x00%an%x00%ae%x00%cn%x00%ce%x00%B",
    ],
    ctx.cwd,
    ctx.env,
    { stdin: `${shas.join("\n")}\n` },
  );
  if (res.exitCode !== 0) {
    return {
      ok: false,
      code: "git_error",
      message: formatGitFailure("git log --no-walk=unsorted --stdin", res.exitCode, res.stderr),
    };
  }
  if (res.stdout.length === 0 || res.stdout[res.stdout.length - 1] !== 0x00) {
    return {
      ok: false,
      code: "git_error",
      message: "git log --no-walk=unsorted --stdin output was empty or truncated",
    };
  }
  const fields = res.stdout.subarray(0, -1).toString("utf8").split("\0");
  const expectedFieldCount = shas.length * LOG_FIELD_COUNT;
  if (fields.length !== expectedFieldCount) {
    return {
      ok: false,
      code: "git_error",
      message: `git log --no-walk=unsorted --stdin field count mismatch (${String(fields.length)} != ${String(expectedFieldCount)})`,
    };
  }
  for (const [idx, expectedSha] of shas.entries()) {
    const base = idx * LOG_FIELD_COUNT;
    const foundSha = fields[base];
    if (foundSha !== expectedSha) {
      return {
        ok: false,
        code: "git_error",
        message: `git log --no-walk=unsorted --stdin commit mismatch at index ${String(idx)}`,
      };
    }
    metadataBySha.set(expectedSha, {
      parents: parseParentsField(fields[base + 1] ?? ""),
      authorName: fields[base + 2] ?? "",
      authorEmail: fields[base + 3] ?? "",
      committerName: fields[base + 4] ?? "",
      committerEmail: fields[base + 5] ?? "",
      message: fields[base + 6] ?? "",
    });
  }
  return { ok: true, metadataBySha };
}

async function extractChangedFilesBatch(
  ctx: GitRangeCtx,
  shas: readonly string[],
): Promise<
  | { readonly ok: true; readonly byCommit: Map<string, Map<string, RawDiffEntry>> }
  | GitRangeExtractFailure
> {
  if (shas.length === 0) return { ok: true, byCommit: new Map() };
  const diffTree = await captureReadOnlyGitBuffer(
    ctx.gitBin,
    ["diff-tree", "-r", "--root", "-m", "-M", "-z", "--no-abbrev", "--always", "--stdin"],
    ctx.cwd,
    ctx.env,
    { stdin: `${shas.join("\n")}\n` },
  );
  if (diffTree.exitCode !== 0) {
    return {
      ok: false,
      code: "git_error",
      message: formatGitFailure("git diff-tree --stdin", diffTree.exitCode, diffTree.stderr),
    };
  }
  const parsed = parseBatchDiffTreeZ(diffTree.stdout.toString("utf8"), new Set(shas));
  if (!parsed.ok) return parsed;
  for (const sha of shas) {
    if (!parsed.byCommit.has(sha)) {
      return {
        ok: false,
        code: "git_error",
        message: `git diff-tree --stdin missing output for commit ${sha.slice(0, 8)}`,
      };
    }
  }
  return parsed;
}

function collectUniqueReadableBlobShas(
  shas: readonly string[],
  byCommit: ReadonlyMap<string, ReadonlyMap<string, RawDiffEntry>>,
): readonly string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const sha of shas) {
    const deduped = byCommit.get(sha);
    if (deduped === undefined) continue;
    for (const entry of deduped.values()) {
      if (isReadableBlobEntry(entry) && !seen.has(entry.newSha)) {
        seen.add(entry.newSha);
        unique.push(entry.newSha);
      }
    }
  }
  return unique;
}

function checkAllBlobLimits(
  shas: readonly string[],
  byCommit: ReadonlyMap<string, ReadonlyMap<string, RawDiffEntry>>,
  blobSizes: ReadonlyMap<string, number>,
  limits: GitRangeLimits,
  totalBytesRef: { value: number },
): GitRangeExtractFailure | null {
  for (const sha of shas) {
    const deduped = byCommit.get(sha);
    if (deduped === undefined) continue;
    for (const entry of deduped.values()) {
      if (!isReadableBlobEntry(entry)) continue;
      const sizeBytes = blobSizes.get(entry.newSha);
      if (sizeBytes === undefined) {
        return {
          ok: false,
          code: "git_error",
          message: `failed to read size of blob ${entry.newSha}`,
        };
      }
      const limitErr = checkBlobLimits(entry.newSha, sizeBytes, limits, totalBytesRef);
      if (limitErr !== null) return limitErr;
    }
  }
  return null;
}

function buildSingleCommitChangedFiles(params: {
  readonly scopePrefix: string;
  readonly deduped: ReadonlyMap<string, RawDiffEntry> | undefined;
  readonly blobSizes: ReadonlyMap<string, number>;
  readonly blobCache: ReadonlyMap<string, Buffer>;
  readonly virtualFiles: ScanVirtualFile[];
}): { readonly ok: true; readonly changedFiles: ExtractedGitChangedFile[] } | GitRangeExtractFailure {
  const changedFiles: ExtractedGitChangedFile[] = [];
  if (params.deduped === undefined) return { ok: true, changedFiles };
  let fileIndex = 0;
  for (const entry of params.deduped.values()) {
    fileIndex += 1;
    if (!isReadableBlobEntry(entry)) {
      changedFiles.push(
        buildMetadataOnlyChangedFile(params.scopePrefix, fileIndex, entry, params.virtualFiles),
      );
      continue;
    }
    const bytes = params.blobCache.get(entry.newSha);
    const sizeBytes = params.blobSizes.get(entry.newSha);
    if (bytes === undefined || sizeBytes === undefined) {
      return {
        ok: false,
        code: "git_error",
        message: `missing blob content for ${entry.newSha.slice(0, 8)}`,
      };
    }
    pushBlobVirtualFiles(params.scopePrefix, fileIndex, entry, bytes, params.virtualFiles);
    changedFiles.push({
      status: entry.status,
      ...(entry.oldPath !== undefined ? { oldPath: entry.oldPath } : {}),
      path: entry.path,
      oldMode: entry.oldMode,
      newMode: entry.newMode,
      blobSha: entry.newSha,
      sizeBytes,
      isBinary: detectBinaryBytes(bytes),
      bytes,
    });
  }
  return { ok: true, changedFiles };
}

function buildCommitsFromBatch(params: {
  readonly shas: readonly string[];
  readonly metadataBySha: ReadonlyMap<string, CommitMetadata>;
  readonly byCommit: ReadonlyMap<string, ReadonlyMap<string, RawDiffEntry>>;
  readonly blobSizes: ReadonlyMap<string, number>;
  readonly blobCache: ReadonlyMap<string, Buffer>;
  readonly virtualFiles: ScanVirtualFile[];
}): { readonly ok: true; readonly commits: ExtractedGitCommit[] } | GitRangeExtractFailure {
  const commits: ExtractedGitCommit[] = [];
  for (const [idx, sha] of params.shas.entries()) {
    const commitIndex = idx + 1;
    const shortSha = sha.slice(0, 8);
    const meta = params.metadataBySha.get(sha);
    if (meta === undefined) {
      return { ok: false, code: "git_error", message: `missing metadata for commit ${shortSha}` };
    }
    const filesRes = buildSingleCommitChangedFiles({
      scopePrefix: `commit #${String(commitIndex)} (${shortSha})`,
      deduped: params.byCommit.get(sha),
      blobSizes: params.blobSizes,
      blobCache: params.blobCache,
      virtualFiles: params.virtualFiles,
    });
    if (!filesRes.ok) return filesRes;
    const commit: ExtractedGitCommit = {
      sha,
      shortSha,
      parents: meta.parents,
      authorName: meta.authorName,
      authorEmail: meta.authorEmail,
      committerName: meta.committerName,
      committerEmail: meta.committerEmail,
      message: meta.message,
      changedFiles: filesRes.changedFiles,
    };
    const metaVf = buildCommitMetaVirtualFile(commit, commitIndex);
    if (metaVf !== null) params.virtualFiles.push(metaVf);
    commits.push(commit);
  }
  return { ok: true, commits };
}

async function listCommitShas(
  ctx: GitRangeCtx,
  revArgs: readonly string[],
  maxCommits: number | undefined,
): Promise<
  | { readonly ok: true; readonly shas: readonly string[] }
  | GitRangeExtractFailure
> {
  if (revArgs.length === 0) {
    return { ok: true, shas: [] };
  }
  const revList = await captureReadOnlyGitText(
    ctx.gitBin,
    ["rev-list", "--reverse", ...revArgs],
    ctx.cwd,
    ctx.env,
  );
  if (revList.exitCode !== 0) {
    return {
      ok: false,
      code: "git_error",
      message: formatGitFailure("git rev-list", revList.exitCode, revList.stderr),
    };
  }
  const shas = revList.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (maxCommits !== undefined && shas.length > maxCommits) {
    return {
      ok: false,
      code: "limit_exceeded",
      limitKind: "max_commits",
      message: `commit count exceeds maxCommits (${String(shas.length)} > ${String(maxCommits)})`,
    };
  }
  return { ok: true, shas };
}

function readObjectMetadata({ header, body }: GitObjectView): Omit<ExtractedGitCommit, "sha" | "shortSha" | "changedFiles"> {
  const author = readGitIdentity(header, "author");
  const committer = readGitIdentity(header, "committer");
  return {
    parents: header
      .split("\n")
      .filter((line) => line.startsWith("parent "))
      .map((line) => line.slice("parent ".length)),
    authorName: author.name,
    authorEmail: author.email,
    committerName: committer.name,
    committerEmail: committer.email,
    message: body,
  };
}

/**
 * Adds, after everything `git log` said, what each commit object says by its own encoding.
 * Each reading is a file of its own, so it cannot change how the others are judged. The
 * commits returned are described by their own reading, which no i18n setting can re-encode.
 */
async function appendObjectReadings(
  ctx: GitRangeCtx,
  commits: ExtractedGitCommit[],
  virtualFiles: ScanVirtualFile[],
): Promise<GitRangeExtractFailure | null> {
  const read = await readGitObjectViews(ctx, "commit", commits.map(({ sha }) => sha));
  if (!read.ok) return { ok: false, code: "git_error", message: read.message };
  for (const [idx, commit] of commits.entries()) {
    const readings = (read.objects[idx] ?? []).map((view) => ({ ...commit, ...readObjectMetadata(view) }));
    for (const reading of readings) {
      const metaVf = buildCommitMetaVirtualFile(reading, idx + 1);
      if (metaVf !== null) virtualFiles.push(metaVf);
    }
    commits[idx] = readings[0] ?? commit;
  }
  return null;
}

async function extractCommitsBatch(params: {
  readonly ctx: GitRangeCtx;
  readonly shas: readonly string[];
  readonly limits: GitRangeLimits;
  readonly totalBytesRef: { value: number };
  readonly commits: ExtractedGitCommit[];
  readonly virtualFiles: ScanVirtualFile[];
}): Promise<GitRangeExtractFailure | null> {
  if (params.shas.length === 0) return null;
  const metaRes = await readCommitMetadataBatch(params.ctx, params.shas);
  if (!metaRes.ok) return metaRes;

  const diffRes = await extractChangedFilesBatch(params.ctx, params.shas);
  if (!diffRes.ok) return diffRes;

  const uniqueBlobShas = collectUniqueReadableBlobShas(params.shas, diffRes.byCommit);
  const sizesRes = await readBlobSizesBatch(params.ctx, uniqueBlobShas);
  if (!sizesRes.ok) return sizesRes;

  const limitErr = checkAllBlobLimits(
    params.shas,
    diffRes.byCommit,
    sizesRes.sizes,
    params.limits,
    params.totalBytesRef,
  );
  if (limitErr !== null) return limitErr;

  const blobCache = new Map<string, Buffer>();
  const blobErr = await readBlobsInBatches(params.ctx, uniqueBlobShas, sizesRes.sizes, blobCache);
  if (blobErr !== null) return blobErr;

  const built = buildCommitsFromBatch({
    shas: params.shas,
    metadataBySha: metaRes.metadataBySha,
    byCommit: diffRes.byCommit,
    blobSizes: sizesRes.sizes,
    blobCache,
    virtualFiles: params.virtualFiles,
  });
  if (!built.ok) return built;
  params.commits.push(...built.commits);

  return appendObjectReadings(params.ctx, params.commits, params.virtualFiles);
}

/**
 * Extracts all outbound content for a git revision range (commits, authors, messages,
 * changed/renamed file paths, full contents of added/modified files with binary/UTF-16 decoding,
 * nested annotated tags, lightweight tag ref names, and branch ref names) with optional limits.
 * Supports revArgs: [] for tag-only / ref-only scans.
 */
export async function extractGitRangeContent(params: {
  readonly gitBin: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly revArgs: readonly string[];
  readonly tags?: readonly GitTagInput[];
  readonly refNames?: readonly string[];
  readonly limits?: GitRangeLimits;
}): Promise<GitRangeExtractOutcome> {
  const gitErr = await verifyGitBinary(params.gitBin, params.cwd, params.env);
  if (gitErr !== null) return { ok: false, code: "invalid_git", message: gitErr };

  const limits = params.limits ?? {};
  const listRes = await listCommitShas(params, params.revArgs, limits.maxCommits);
  if (!listRes.ok) return listRes;

  const commits: ExtractedGitCommit[] = [];
  const virtualFiles: ScanVirtualFile[] = [];
  const totalBytesRef = { value: 0 };

  const batchErr = await extractCommitsBatch({
    ctx: params,
    shas: listRes.shas,
    limits,
    totalBytesRef,
    commits,
    virtualFiles,
  });
  if (batchErr !== null) return batchErr;

  const tagsRes = await extractRequestedTagsAndRefs(
    params,
    params.tags ?? [],
    params.refNames ?? [],
    virtualFiles,
  );
  if (!tagsRes.ok) return tagsRes;

  return {
    ok: true,
    commits,
    tags: tagsRes.tags,
    virtualFiles,
    totalFileBytes: totalBytesRef.value,
  };
}
