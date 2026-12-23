import { runGitTextOrError, type GitExecContext } from "./git-extract.ts";
import { readGitObjectViews, readObjectTexts, type GitObjectView, type ObjectTexts } from "./git-range-tags.ts";
import {
  appendBinaryFallbackFiles,
  collectFilesWithTextHunks,
  extractBareBlobObject,
  extractTreeBlobObjects,
  parseAddedFilesFromDiff,
  type PrePushAddedBlob,
  type PrePushAddedFile,
  type PrePushAddedLine,
} from "./git-pre-push-added-blobs.ts";
import {
  buildPrePushUpdateRevArgs,
  peelAnnotatedTagChain,
  preparePrePushContext,
} from "./git-pre-push-range.ts";
import { formatRefToken, isZeroSha, type PrePushUpdate } from "../shared/types.ts";

export type { PrePushAddedBlob, PrePushAddedFile, PrePushAddedLine };

export interface PrePushAddedCommit extends ObjectTexts {
  readonly sha: string;
  readonly shortSha: string;
  readonly files: readonly PrePushAddedFile[];
  readonly addedPaths?: readonly string[];
}

export interface PrePushAddedTag extends ObjectTexts {
  readonly otherTagNames?: readonly string[];
  readonly sha: string;
  readonly shortSha: string;
  readonly refToken: string;
  readonly tagName?: string;
}

export interface PrePushAddedRef {
  readonly kind: "branch" | "tag" | "other";
  readonly name: string;
  readonly refToken: string;
}

export type ExtractPrePushAddedOutcome =
  | {
      readonly ok: true;
      readonly commits: readonly PrePushAddedCommit[];
      readonly tags: readonly PrePushAddedTag[];
      readonly blobs: readonly PrePushAddedBlob[];
      readonly refs: readonly PrePushAddedRef[];
    }
  | { readonly ok: false; readonly message: string };

const TAG_NAME_HEADER_RE = /^tag (.+)$/mu;

function extractAnnotatedTagBody(rawTag: string): string {
  const sepIdx = rawTag.indexOf("\n\n");
  return sepIdx === -1 ? "" : rawTag.slice(sepIdx + 2);
}

function extractAnnotatedTagName(rawTag: string): string {
  const sepIdx = rawTag.indexOf("\n\n");
  const header = sepIdx === -1 ? rawTag : rawTag.slice(0, sepIdx);
  return TAG_NAME_HEADER_RE.exec(header)?.[1]?.trim() ?? "";
}

function buildAddedTag(
  { sha, rawTag, views }: { readonly sha: string; readonly rawTag: string; readonly views: readonly GitObjectView[] },
  refToken: string,
): PrePushAddedTag | null {
  const message = extractAnnotatedTagBody(rawTag);
  const tagName = extractAnnotatedTagName(rawTag);
  const texts = readObjectTexts(views, message, ["tagger"]);
  const otherTagNames = views.map((view) => extractAnnotatedTagName(view.text)).filter((name) => name.length > 0);
  const said = [tagName, texts.message, ...texts.otherMessages, ...otherTagNames, ...texts.people];
  if (said.every((text) => text.trim().length === 0)) return null;
  return {
    sha,
    shortSha: sha.slice(0, 8),
    refToken,
    ...(tagName.length > 0 ? { tagName } : {}),
    ...texts,
    otherTagNames,
  };
}

function classifyPushedRemoteRef(remoteRef: string): PrePushAddedRef | null {
  const trimmed = remoteRef.trim();
  if (trimmed.length === 0) return null;
  const refToken = formatRefToken(trimmed);
  if (trimmed.startsWith("refs/heads/")) {
    const name = trimmed.slice("refs/heads/".length);
    return name.length > 0 ? { kind: "branch", name, refToken } : null;
  }
  if (trimmed.startsWith("refs/tags/")) {
    const name = trimmed.slice("refs/tags/".length);
    return name.length > 0 ? { kind: "tag", name, refToken } : null;
  }
  const name = trimmed.startsWith("refs/") ? trimmed.slice("refs/".length) : trimmed;
  return name.length > 0 ? { kind: "other", name, refToken } : null;
}

async function peelUpdateTags(params: {
  readonly ctx: GitExecContext;
  readonly refToken: string;
  readonly initialSha: string;
  readonly seenTags: Set<string>;
  readonly tags: PrePushAddedTag[];
}): Promise<
  | { readonly ok: true; readonly targetSha: string; readonly finalType: string }
  | { readonly ok: false; readonly message: string }
> {
  const found: { readonly sha: string; readonly rawTag: string; readonly views: GitObjectView[] }[] = [];
  const peeled = await peelAnnotatedTagChain({
    ctx: params.ctx,
    initialSha: params.initialSha,
    seenTagShas: params.seenTags,
    onTag: (sha, rawTag, view) => {
      if (view === undefined) found.push({ sha, rawTag, views: [] });
      else found.at(-1)?.views.push(view);
    },
  });
  for (const tag of found) {
    const added = buildAddedTag(tag, params.refToken);
    if (added !== null) params.tags.push(added);
  }
  return peeled;
}

async function extractCommitAddedContent(
  ctx: GitExecContext,
  sha: string,
  views: readonly GitObjectView[],
): Promise<{ readonly ok: true; readonly commit: PrePushAddedCommit } | { readonly ok: false; readonly message: string }> {
  const msgRes = await runGitTextOrError(ctx, ["log", "-n", "1", "--format=%B", sha], "git log -n 1");
  if (!msgRes.ok) return msgRes;

  const diffRes = await runGitTextOrError(
    ctx,
    [
      "-c",
      "core.quotepath=false",
      "-c",
      "diff.noprefix=false",
      "diff-tree",
      "-r",
      "--root",
      "-p",
      "--cc",
      "--no-commit-id",
      "-U0",
      "--no-color",
      "--no-renames",
      sha,
    ],
    "git diff-tree",
  );
  if (!diffRes.ok) return diffRes;

  const files: PrePushAddedFile[] = [...parseAddedFilesFromDiff(diffRes.stdout)];
  const addedPaths: string[] = [];
  const binaryErr = await appendBinaryFallbackFiles({
    ctx,
    sha,
    filesWithTextHunk: collectFilesWithTextHunks(diffRes.stdout),
    files,
    addedPaths,
  });
  if (binaryErr !== null) return { ok: false, message: binaryErr };

  return {
    ok: true,
    commit: {
      sha,
      shortSha: sha.slice(0, 8),
      ...readObjectTexts(views, msgRes.stdout, ["author", "committer"]),
      files,
      addedPaths,
    },
  };
}

async function collectCommitsForRange(params: {
  readonly ctx: GitExecContext;
  readonly revArgs: readonly string[];
  readonly seenCommits: Set<string>;
  readonly commits: PrePushAddedCommit[];
}): Promise<string | null> {
  const { ctx, revArgs, seenCommits, commits } = params;
  const revList = await runGitTextOrError(ctx, ["rev-list", "--reverse", ...revArgs], "git rev-list");
  if (!revList.ok) return revList.message;

  const shas = revList.stdout
    .split(/\r?\n/u)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const read = await readGitObjectViews(ctx, "commit", shas);
  if (!read.ok) return read.message;
  for (const [idx, sha] of shas.entries()) {
    if (seenCommits.has(sha)) continue;
    seenCommits.add(sha);
    const extracted = await extractCommitAddedContent(ctx, sha, read.objects[idx] ?? []);
    if (!extracted.ok) return extracted.message;
    commits.push(extracted.commit);
  }
  return null;
}

async function processSingleAddedUpdate(params: {
  readonly ctx: GitExecContext;
  readonly update: PrePushUpdate;
  readonly publishedCommits: readonly string[];
  readonly seenRanges: Set<string>;
  readonly seenCommits: Set<string>;
  readonly seenTags: Set<string>;
  readonly seenObjects: Set<string>;
  readonly seenRemoteRefs: Set<string>;
  readonly commits: PrePushAddedCommit[];
  readonly tags: PrePushAddedTag[];
  readonly blobs: PrePushAddedBlob[];
  readonly refs: PrePushAddedRef[];
}): Promise<string | null> {
  const { ctx, update } = params;
  if (isZeroSha(update.localSha)) return null;

  if (!params.seenRemoteRefs.has(update.remoteRef)) {
    params.seenRemoteRefs.add(update.remoteRef);
    const classifiedRef = classifyPushedRemoteRef(update.remoteRef);
    if (classifiedRef !== null) params.refs.push(classifiedRef);
  }

  const refToken = formatRefToken(update.localRef);
  const peeled = await peelUpdateTags({
    ctx,
    refToken,
    initialSha: update.localSha,
    seenTags: params.seenTags,
    tags: params.tags,
  });
  if (!peeled.ok) return peeled.message;

  if (peeled.finalType === "blob") {
    if (params.seenObjects.has(peeled.targetSha)) return null;
    params.seenObjects.add(peeled.targetSha);
    return extractBareBlobObject({ ctx, blobSha: peeled.targetSha, refToken, blobs: params.blobs });
  }
  if (peeled.finalType === "tree") {
    if (params.seenObjects.has(peeled.targetSha)) return null;
    params.seenObjects.add(peeled.targetSha);
    return extractTreeBlobObjects({ ctx, treeSha: peeled.targetSha, refToken, blobs: params.blobs });
  }
  if (peeled.finalType !== "commit") {
    return `unrecognized git object type: ${peeled.finalType}`;
  }
  const revArgs = await buildPrePushUpdateRevArgs({
    ctx,
    update,
    targetSha: peeled.targetSha,
    publishedCommits: params.publishedCommits,
  });
  const rangeKey = revArgs.join("\0");
  if (params.seenRanges.has(rangeKey)) return null;
  params.seenRanges.add(rangeKey);
  return collectCommitsForRange({ ctx, revArgs, seenCommits: params.seenCommits, commits: params.commits });
}

/**
 * Extracts newly pushed commit messages, added/renamed file paths, newly added
 * diff lines (with multi-encoding fallback for `-diff`/NUL/UTF-16 blobs),
 * annotated tag names/bodies, pushed ref names, and bare blob/tree targets.
 */
export async function extractPrePushAddedTexts(params: {
  readonly updates: readonly PrePushUpdate[];
  readonly remoteName?: string;
  readonly remoteUrl?: string;
  readonly gitBin: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<ExtractPrePushAddedOutcome> {
  const prepared = await preparePrePushContext({
    ctx: params,
    updates: params.updates,
    ...(params.remoteName !== undefined ? { remoteName: params.remoteName } : {}),
    ...(params.remoteUrl !== undefined ? { remoteUrl: params.remoteUrl } : {}),
  });
  if (!prepared.ok) return prepared;

  const commits: PrePushAddedCommit[] = [];
  const tags: PrePushAddedTag[] = [];
  const blobs: PrePushAddedBlob[] = [];
  const refs: PrePushAddedRef[] = [];
  const seenRanges = new Set<string>();
  const seenCommits = new Set<string>();
  const seenTags = new Set<string>();
  const seenObjects = new Set<string>();
  const seenRemoteRefs = new Set<string>();

  for (const update of params.updates) {
    const err = await processSingleAddedUpdate({
      ctx: params,
      update,
      publishedCommits: prepared.publishedCommits,
      seenRanges,
      seenCommits,
      seenTags,
      seenObjects,
      seenRemoteRefs,
      commits,
      tags,
      blobs,
      refs,
    });
    if (err !== null) return { ok: false, message: err };
  }
  return { ok: true, commits, tags, blobs, refs };
}
