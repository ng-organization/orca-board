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
  parseProbedCommits,
  readGitIdentity,
  readGitObjectViews,
  type GitObjectView,
  type GitObjectViews,
  type ListedCommit,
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

type CommitMetadata = Omit<ExtractedGitCommit, "sha" | "shortSha" | "changedFiles">;

function readCommitMetadata(view: GitObjectView): CommitMetadata {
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

/** Fields that an encoding full of NUL bytes tears apart all end up in the message. */
function readLoggedMetadata(logged: string): CommitMetadata {
  const [parents = "", authorName = "", authorEmail = "", committerName = "", committerEmail = "", ...message] =
    logged.split("\0");
  return {
    parents: parents.split(" "),
    authorName,
    authorEmail,
    committerName,
    committerEmail,
    message: message.join("\0"),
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

/**
 * For each kind of content: what to ask `git rev-list` to print along the way, only to see
 * whether the repository's i18n settings change anything, and the `git log` format whose
 * whole output is checked when they do.
 */
const LOGGED_FORMATS = {
  message: { probe: "%w(0,1,1)%B%w(0,0,0)%n=", full: "%B" },
  "people-and-message": {
    probe: "%w(0,1,1)%an <%ae>%n%cn <%ce>%n%B%w(0,0,0)%n=",
    full: "%P%x00%an%x00%ae%x00%cn%x00%ce%x00%B",
  },
} as const;
type LoggedContent = keyof typeof LOGGED_FORMATS;

/** Lists a revision range and probes, in the same `git rev-list`, how git shows every commit. */
export async function listCommits(
  ctx: GitRangeCtx,
  revArgs: readonly string[],
  content: LoggedContent,
): Promise<
  | { readonly ok: true; readonly commits: readonly ListedCommit[] }
  | { readonly ok: false; readonly message: string }
> {
  if (revArgs.length === 0) return { ok: true, commits: [] };
  const list = (flags: readonly string[]): ReturnType<typeof captureReadOnlyGitBuffer> =>
    captureReadOnlyGitBuffer(ctx.gitBin, ["rev-list", "--reverse", ...flags, ...revArgs], ctx.cwd, ctx.env);
  const probed = await list([`--format=${LOGGED_FORMATS[content].probe}`]);
  const commits = probed.exitCode === 0 ? parseProbedCommits(probed.stdout) : null;
  if (commits !== null) return { ok: true, commits };

  const plain = probed.exitCode === 0 ? await list([]) : probed;
  if (plain.exitCode !== 0) {
    return { ok: false, message: formatGitFailure("git rev-list", plain.exitCode, plain.stderr) };
  }
  const shas = plain.stdout.toString("latin1").split("\n").filter((line) => line.length > 0);
  return { ok: true, commits: shas.map((sha) => ({ sha, shown: null })) };
}

/**
 * Being part of a longer body is not enough: `git log` stops at a NUL byte, and what follows
 * can change how the part before it is judged (it may close a code block, for one).
 */
function isShownAsRead(shown: string, view: GitObjectView, content: LoggedContent): boolean {
  if (content === "message") return shown.trim() === view.body.trim();
  const [author, committer, ...body] = shown.split("\n");
  const [a, c] = [readGitIdentity(view.header, "author"), readGitIdentity(view.header, "committer")];
  return (
    author === `${a.name} <${a.email}>` &&
    committer === `${c.name} <${c.email}>` &&
    body.join("\n").trim() === view.body.trim()
  );
}

export interface ReadCommit {
  readonly sha: string;
  readonly views: GitObjectViews;
  /** All that `git log` prints for it, when that is not what `views` say; never split or cut. */
  readonly logged: string | null;
}

/**
 * Reads every reading of the listed commits. A commit that git shows differently is asked for
 * once more on its own: garbled text can come out readable when converted again, and only the
 * output for a single commit has no boundaries that its content could fake.
 */
export async function readCommits(
  ctx: GitRangeCtx,
  listed: readonly ListedCommit[],
  content: LoggedContent,
): Promise<
  | { readonly ok: true; readonly commits: readonly ReadCommit[] }
  | { readonly ok: false; readonly message: string }
> {
  const res = await readGitObjectViews(ctx, "commit", listed.map(({ sha }) => sha));
  if (!res.ok) return res;
  const commits: ReadCommit[] = [];
  for (const [idx, views] of res.objects.entries()) {
    const { sha, shown } = listed[idx] ?? { sha: "", shown: null };
    if (shown !== null && views.some((view) => isShownAsRead(shown, view, content))) {
      commits.push({ sha, views, logged: null });
      continue;
    }
    const args = ["log", "-n", "1", `--format=${LOGGED_FORMATS[content].full}`, sha];
    const log = await captureReadOnlyGitText(ctx.gitBin, args, ctx.cwd, ctx.env);
    if (log.exitCode !== 0) {
      return { ok: false, message: formatGitFailure("git log -n 1", log.exitCode, log.stderr) };
    }
    commits.push({ sha, views, logged: log.stdout });
  }
  return { ok: true, commits };
}

async function extractSingleCommit(params: {
  readonly ctx: GitRangeCtx;
  readonly source: ReadCommit;
  readonly commitIndex: number;
  readonly limits: GitRangeLimits;
  readonly totalBytesRef: { value: number };
  readonly virtualFiles: ScanVirtualFile[];
  readonly blobCache: Map<string, Buffer>;
}): Promise<
  | { readonly ok: true; readonly commit: ExtractedGitCommit }
  | GitRangeExtractFailure
> {
  const { sha, views, logged } = params.source;
  const shortSha = sha.slice(0, 8);
  const filesRes = await extractCommitChangedFiles({
    ctx: params.ctx,
    sha,
    commitIndex: params.commitIndex,
    shortSha,
    limits: params.limits,
    totalBytesRef: params.totalBytesRef,
    virtualFiles: params.virtualFiles,
    blobCache: params.blobCache,
  });
  if (!filesRes.ok) return filesRes;

  const toCommit = (metadata: CommitMetadata): ExtractedGitCommit => ({
    sha,
    shortSha,
    ...metadata,
    changedFiles: filesRes.changedFiles,
  });
  const readings = [...views.map(readCommitMetadata), ...(logged !== null ? [readLoggedMetadata(logged)] : [])];
  for (const metadata of readings) {
    const metaVf = buildCommitMetaVirtualFile(toCommit(metadata), params.commitIndex);
    if (metaVf !== null) params.virtualFiles.push(metaVf);
  }
  return { ok: true, commit: toCommit(readCommitMetadata(views[0])) };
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
  const readRes = await readCommits(params, listRes.commits, "people-and-message");
  if (!readRes.ok) return { ok: false, code: "git_error", message: readRes.message };

  const commits: ExtractedGitCommit[] = [];
  const virtualFiles: ScanVirtualFile[] = [];
  const totalBytesRef = { value: 0 };
  const blobCache = new Map<string, Buffer>();

  for (const [idx, source] of readRes.commits.entries()) {
    const commitRes = await extractSingleCommit({
      ctx: params,
      source,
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
