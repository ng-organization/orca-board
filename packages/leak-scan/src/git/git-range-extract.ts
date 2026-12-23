import {
  captureReadOnlyGitText,
  formatGitFailure,
  verifyGitBinary,
} from "./git-command.ts";
import {
  buildCommitMetaVirtualFile,
  extractSingleChangedEntry,
  parseRawDiffTreeZ,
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

async function readCommitMetadata(
  ctx: GitRangeCtx,
  sha: string,
): Promise<
  | {
      readonly ok: true;
      readonly parents: readonly string[];
      readonly authorName: string;
      readonly authorEmail: string;
      readonly committerName: string;
      readonly committerEmail: string;
      readonly message: string;
    }
  | { readonly ok: false; readonly message: string }
> {
  const res = await captureReadOnlyGitText(
    ctx.gitBin,
    ["log", "-n", "1", "--format=%P%x00%an%x00%ae%x00%cn%x00%ce%x00%B", sha],
    ctx.cwd,
    ctx.env,
  );
  if (res.exitCode !== 0) {
    return { ok: false, message: formatGitFailure("git log -n 1", res.exitCode, res.stderr) };
  }
  const fields = res.stdout.split("\0");
  const parentsRaw = (fields[0] ?? "").trim();
  return {
    ok: true,
    parents: parentsRaw.length > 0 ? parentsRaw.split(/\s+/) : [],
    authorName: fields[1] ?? "",
    authorEmail: fields[2] ?? "",
    committerName: fields[3] ?? "",
    committerEmail: fields[4] ?? "",
    message: fields.slice(5).join("\0"),
  };
}

async function extractCommitChangedFiles(params: {
  readonly ctx: GitRangeCtx;
  readonly sha: string;
  readonly commitIndex: number;
  readonly shortSha: string;
  readonly limits: GitRangeLimits;
  readonly totalBytesRef: { value: number };
  readonly virtualFiles: ScanVirtualFile[];
  readonly blobCache: Map<string, Buffer>;
}): Promise<
  | { readonly ok: true; readonly changedFiles: readonly ExtractedGitChangedFile[] }
  | GitRangeExtractFailure
> {
  const diffTree = await captureReadOnlyGitText(
    params.ctx.gitBin,
    ["diff-tree", "-r", "--root", "--no-commit-id", "-m", "-M", "-z", "--no-abbrev", params.sha],
    params.ctx.cwd,
    params.ctx.env,
  );
  if (diffTree.exitCode !== 0) {
    return {
      ok: false,
      code: "git_error",
      message: formatGitFailure("git diff-tree", diffTree.exitCode, diffTree.stderr),
    };
  }
  const deduped = new Map<string, RawDiffEntry>();
  for (const entry of parseRawDiffTreeZ(diffTree.stdout)) {
    const key = `${entry.status}\0${entry.oldPath ?? ""}\0${entry.path}\0${entry.newSha}`;
    if (!deduped.has(key)) deduped.set(key, entry);
  }
  const scopePrefix = `commit #${String(params.commitIndex)} (${params.shortSha})`;
  const changedFiles: ExtractedGitChangedFile[] = [];
  let fileIndex = 0;
  for (const entry of deduped.values()) {
    fileIndex += 1;
    const res = await extractSingleChangedEntry({
      ctx: params.ctx,
      scopePrefix,
      fileIndex,
      entry,
      limits: params.limits,
      totalBytesRef: params.totalBytesRef,
      virtualFiles: params.virtualFiles,
      blobCache: params.blobCache,
    });
    if (!res.ok) return res;
    changedFiles.push(res.file);
  }
  return { ok: true, changedFiles };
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

async function extractSingleCommit(params: {
  readonly ctx: GitRangeCtx;
  readonly sha: string;
  readonly commitIndex: number;
  readonly limits: GitRangeLimits;
  readonly totalBytesRef: { value: number };
  readonly virtualFiles: ScanVirtualFile[];
  readonly blobCache: Map<string, Buffer>;
}): Promise<
  | { readonly ok: true; readonly commit: ExtractedGitCommit }
  | GitRangeExtractFailure
> {
  const shortSha = params.sha.slice(0, 8);
  const meta = await readCommitMetadata(params.ctx, params.sha);
  if (!meta.ok) return { ok: false, code: "git_error", message: meta.message };

  const filesRes = await extractCommitChangedFiles({
    ctx: params.ctx,
    sha: params.sha,
    commitIndex: params.commitIndex,
    shortSha,
    limits: params.limits,
    totalBytesRef: params.totalBytesRef,
    virtualFiles: params.virtualFiles,
    blobCache: params.blobCache,
  });
  if (!filesRes.ok) return filesRes;

  const commit: ExtractedGitCommit = {
    sha: params.sha,
    shortSha,
    parents: meta.parents,
    authorName: meta.authorName,
    authorEmail: meta.authorEmail,
    committerName: meta.committerName,
    committerEmail: meta.committerEmail,
    message: meta.message,
    changedFiles: filesRes.changedFiles,
  };
  const metaVf = buildCommitMetaVirtualFile(commit, params.commitIndex);
  if (metaVf !== null) params.virtualFiles.push(metaVf);
  return { ok: true, commit };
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
  const blobCache = new Map<string, Buffer>();

  for (const [idx, sha] of listRes.shas.entries()) {
    const commitRes = await extractSingleCommit({
      ctx: params,
      sha,
      commitIndex: idx + 1,
      limits,
      totalBytesRef,
      virtualFiles,
      blobCache,
    });
    if (!commitRes.ok) return commitRes;
    commits.push(commitRes.commit);
  }

  const appended = await appendObjectReadings(params, commits, virtualFiles);
  if (appended !== null) return appended;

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
