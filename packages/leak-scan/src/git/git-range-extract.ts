import {
  captureReadOnlyGitBuffer,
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
  type GitObjectViews,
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

function readCommitMetadata(
  view: GitObjectView,
): Omit<ExtractedGitCommit, "sha" | "shortSha" | "changedFiles"> {
  const author = readGitIdentity(view.header, "author");
  const committer = readGitIdentity(view.header, "committer");
  return {
    parents: view.header
      .split("\n")
      .filter((line) => line.startsWith("parent "))
      .map((line) => line.slice("parent ".length)),
    authorName: author.name,
    authorEmail: author.email,
    committerName: committer.name,
    committerEmail: committer.email,
    message: view.body,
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

export interface ListedCommit {
  readonly sha: string;
  /** What `git log` shows for it, converted as the repository's i18n settings say. */
  readonly logged: GitObjectView;
}

/** Bodies are indented by one space, so only git's own lines can start with `commit <sha>`. */
const LOGGED_FORMATS = {
  message: "--format=%w(0,1,1)%B",
  "people-and-message": "--format=%w(0,1,1)%an <%ae>%n%cn <%ce>%n%B",
} as const;
const LISTED_COMMIT_RE = /(?<=^|\n)commit ([0-9a-f]{40}(?:[0-9a-f]{24})?)\n/gu;

function toLoggedView(bytes: Buffer, content: keyof typeof LOGGED_FORMATS): GitObjectView {
  const text = bytes.toString("utf8").replace(/(?<=^|\n) /gu, "");
  if (content === "message") return { text, header: "", body: text };
  const [author = "", committer = "", ...body] = text.split("\n");
  return { text, header: `author ${author}\ncommitter ${committer}`, body: body.join("\n") };
}

/**
 * Lists a revision range together with what `git log` would show for every commit, all from
 * the one `git rev-list` that is needed anyway. Git converts each format as a whole and gives
 * up as a whole, so what goes into one format decides what gets converted.
 */
export async function listCommits(
  ctx: GitRangeCtx,
  revArgs: readonly string[],
  content: keyof typeof LOGGED_FORMATS,
): Promise<
  | { readonly ok: true; readonly commits: readonly ListedCommit[] }
  | { readonly ok: false; readonly message: string }
> {
  if (revArgs.length === 0) return { ok: true, commits: [] };
  const res = await captureReadOnlyGitBuffer(
    ctx.gitBin,
    ["rev-list", "--reverse", LOGGED_FORMATS[content], ...revArgs],
    ctx.cwd,
    ctx.env,
  );
  if (res.exitCode !== 0) {
    return { ok: false, message: formatGitFailure("git rev-list", res.exitCode, res.stderr) };
  }
  const heads = [...res.stdout.toString("latin1").matchAll(LISTED_COMMIT_RE)];
  if (res.stdout.length > 0 && heads[0]?.index !== 0) {
    return { ok: false, message: "git rev-list printed something other than commits" };
  }
  const commits = heads.map((head, idx) => ({
    sha: head[1] ?? "",
    logged: toLoggedView(res.stdout.subarray(head.index + head[0].length, heads[idx + 1]?.index), content),
  }));
  return { ok: true, commits };
}

/**
 * Being part of a longer body is not enough: `git log` stops at a NUL byte, and what follows
 * can change how the part before it is judged (it may close a code block, for one).
 */
function isAlreadyCovered(logged: GitObjectView, view: GitObjectView): boolean {
  const samePeople =
    logged.header.length === 0 ||
    (["author", "committer"] as const).every((role) => {
      const [a, b] = [readGitIdentity(logged.header, role), readGitIdentity(view.header, role)];
      return a.name === b.name && a.email === b.email;
    });
  return samePeople && view.body.trim() === logged.body.trim();
}

/**
 * Reads every reading of the listed commits. What `git log` shows is only added when it says
 * something else: garbled text can come out readable when converted once more.
 */
export async function readCommitViews(
  ctx: GitRangeCtx,
  commits: readonly ListedCommit[],
): ReturnType<typeof readGitObjectViews> {
  const res = await readGitObjectViews(ctx, "commit", commits.map(({ sha }) => sha));
  if (!res.ok) return res;
  const objects = res.objects.map((views, idx): GitObjectViews => {
    const logged = commits[idx]?.logged;
    const isCovered = logged === undefined || views.some((view) => isAlreadyCovered(logged, view));
    return isCovered ? views : [...views, logged];
  });
  return { ok: true, objects };
}

async function extractSingleCommit(params: {
  readonly ctx: GitRangeCtx;
  readonly sha: string;
  readonly views: GitObjectViews;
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

  const toCommit = (view: GitObjectView): ExtractedGitCommit => ({
    sha: params.sha,
    shortSha,
    ...readCommitMetadata(view),
    changedFiles: filesRes.changedFiles,
  });
  for (const view of params.views) {
    const metaVf = buildCommitMetaVirtualFile(toCommit(view), params.commitIndex);
    if (metaVf !== null) params.virtualFiles.push(metaVf);
  }
  return { ok: true, commit: toCommit(params.views[0]) };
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
  const listRes = await listCommits(params, params.revArgs, "people-and-message");
  if (!listRes.ok) return { ok: false, code: "git_error", message: listRes.message };
  if (limits.maxCommits !== undefined && listRes.commits.length > limits.maxCommits) {
    return {
      ok: false,
      code: "limit_exceeded",
      limitKind: "max_commits",
      message: `commit count exceeds maxCommits (${String(listRes.commits.length)} > ${String(limits.maxCommits)})`,
    };
  }
  const objectsRes = await readCommitViews(params, listRes.commits);
  if (!objectsRes.ok) return { ok: false, code: "git_error", message: objectsRes.message };

  const commits: ExtractedGitCommit[] = [];
  const virtualFiles: ScanVirtualFile[] = [];
  const totalBytesRef = { value: 0 };
  const blobCache = new Map<string, Buffer>();

  for (const [idx, views] of objectsRes.objects.entries()) {
    const commitRes = await extractSingleCommit({
      ctx: params,
      sha: listRes.commits[idx]?.sha ?? "",
      views,
      commitIndex: idx + 1,
      limits,
      totalBytesRef,
      virtualFiles,
      blobCache,
    });
    if (!commitRes.ok) return commitRes;
    commits.push(commitRes.commit);
  }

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
