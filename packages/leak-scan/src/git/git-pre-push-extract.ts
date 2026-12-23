import { decodeBytesToScanLines } from "../shared/binary-text.ts";
import { captureReadOnlyGitBuffer, formatGitFailure } from "./git-command.ts";
import {
  extractGitCommitFiles,
  type ExtractFilesOutcome,
  type GitExecContext,
} from "./git-extract.ts";
import {
  buildPrePushUpdateRevArgs,
  listTreeBlobs,
  peelAnnotatedTagChain,
  preparePrePushContext,
  type FullHistoryReason,
} from "./git-pre-push-range.ts";
import type { UnaskableCause } from "../remote-history/git-remote-history.ts";
import {
  formatPathToken,
  formatRefToken,
  isZeroSha,
  type PrePushUpdate,
  type ScanSourceLine,
  type ScanVirtualFile,
} from "../shared/types.ts";

function makeLineEntries(prefix: string, stdout: string): readonly ScanSourceLine[] {
  return stdout.split("\n").map((text, idx) => ({
    location: `${prefix} line ${String(idx + 1)}`,
    text,
  }));
}

function appendPushRefNames(
  update: PrePushUpdate,
  updateIndex: number,
  seenRefs: Set<string>,
  files: ScanVirtualFile[],
): void {
  const lines: ScanSourceLine[] = [];
  for (const [label, refName] of [
    ["localRef", update.localRef],
    ["remoteRef", update.remoteRef],
  ] as const) {
    if (refName.length === 0 || seenRefs.has(refName)) continue;
    seenRefs.add(refName);
    lines.push({
      location: `push #${String(updateIndex)} ${label} (${formatRefToken(refName)}) name`,
      text: refName,
      isPath: true,
    });
  }
  if (lines.length > 0) {
    files.push({
      locationPrefix: `push #${String(updateIndex)} ref names`,
      safeLocationPrefix: `push #${String(updateIndex)} ref names`,
      lines,
    });
  }
}

function peelAnnotatedTags(
  ctx: GitExecContext,
  refToken: string,
  initialSha: string,
  seenObjects: Set<string>,
  files: ScanVirtualFile[],
): Promise<
  | { readonly ok: true; readonly targetSha: string; readonly finalType: string }
  | { readonly ok: false; readonly message: string }
> {
  return peelAnnotatedTagChain({
    ctx,
    initialSha,
    seenTagShas: seenObjects,
    onTag: (tagSha, rawTag) => {
      const prefix = `tag (${tagSha.slice(0, 8)}, ${refToken})`;
      files.push({
        locationPrefix: prefix,
        safeLocationPrefix: prefix,
        lines: makeLineEntries(prefix, rawTag),
      });
    },
  });
}

async function extractTreeFiles(
  ctx: GitExecContext,
  refToken: string,
  treeSha: string,
  files: ScanVirtualFile[],
): Promise<string | null> {
  const listed = await listTreeBlobs(ctx, treeSha);
  if (!listed.ok) return listed.message;

  const treeScope = `tree (${treeSha.slice(0, 8)}, ${refToken})`;
  for (const [idx, { blobSha, relPath }] of listed.entries.entries()) {
    const blobRes = await captureReadOnlyGitBuffer(
      ctx.gitBin,
      ["cat-file", "blob", blobSha],
      ctx.cwd,
      ctx.env,
    );
    if (blobRes.exitCode !== 0) {
      return formatGitFailure("git cat-file blob", blobRes.exitCode, blobRes.stderr);
    }
    const safeScope = `${treeScope}, file #${String(idx + 1)}`;
    const prefix = `${safeScope} (${formatPathToken(relPath)})`;
    files.push({
      relPath,
      locationPrefix: prefix,
      safeLocationPrefix: safeScope,
      lines: decodeBytesToScanLines(blobRes.stdout, prefix),
    });
  }
  return null;
}

async function extractUpdateCommitRange(params: {
  readonly ctx: GitExecContext;
  readonly update: PrePushUpdate;
  readonly targetSha: string;
  readonly publishedCommits: readonly string[];
  readonly seenRanges: Set<string>;
  readonly files: ScanVirtualFile[];
}): Promise<string | null> {
  const revArgs = await buildPrePushUpdateRevArgs(params);
  const key = revArgs.join("\0");
  if (params.seenRanges.has(key)) return null;
  params.seenRanges.add(key);

  const extracted = await extractGitCommitFiles({ ...params.ctx, revArgs });
  if (!extracted.ok) return extracted.message;
  params.files.push(...extracted.files);
  return null;
}

async function extractSinglePrePushUpdate(params: {
  readonly ctx: GitExecContext;
  readonly update: PrePushUpdate;
  readonly updateIndex: number;
  readonly publishedCommits: readonly string[];
  readonly seenRanges: Set<string>;
  readonly seenObjects: Set<string>;
  readonly seenRefs: Set<string>;
  readonly files: ScanVirtualFile[];
}): Promise<string | null> {
  const { ctx, update, updateIndex, seenObjects, seenRefs, files } = params;
  if (isZeroSha(update.localSha)) return null;

  appendPushRefNames(update, updateIndex, seenRefs, files);
  const refToken = formatRefToken(update.localRef);
  const peeled = await peelAnnotatedTags(ctx, refToken, update.localSha, seenObjects, files);
  if (!peeled.ok) return peeled.message;

  if (peeled.finalType === "blob") {
    if (seenObjects.has(peeled.targetSha)) return null;
    seenObjects.add(peeled.targetSha);
    const blobRes = await captureReadOnlyGitBuffer(
      ctx.gitBin,
      ["cat-file", "blob", peeled.targetSha],
      ctx.cwd,
      ctx.env,
    );
    if (blobRes.exitCode !== 0) {
      return formatGitFailure("git cat-file blob", blobRes.exitCode, blobRes.stderr);
    }
    const prefix = `blob (${peeled.targetSha.slice(0, 8)}, ${refToken})`;
    files.push({
      locationPrefix: prefix,
      safeLocationPrefix: prefix,
      lines: decodeBytesToScanLines(blobRes.stdout, prefix),
    });
    return null;
  }
  if (peeled.finalType === "tree") {
    if (seenObjects.has(peeled.targetSha)) return null;
    seenObjects.add(peeled.targetSha);
    return extractTreeFiles(ctx, refToken, peeled.targetSha, files);
  }
  if (peeled.finalType !== "commit") {
    return `unrecognized git object type: ${peeled.finalType}`;
  }
  return extractUpdateCommitRange({
    ctx,
    update,
    targetSha: peeled.targetSha,
    publishedCommits: params.publishedCommits,
    seenRanges: params.seenRanges,
    files,
  });
}

export async function extractPrePushFiles(params: {
  readonly updates: readonly PrePushUpdate[];
  readonly remoteName?: string;
  readonly remoteUrl?: string;
  readonly gitBin: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** Called before the slow part when the scan has to start from the first commit. */
  readonly onFullHistory?: (reason: FullHistoryReason, cause?: UnaskableCause) => void;
}): Promise<ExtractFilesOutcome> {
  const prepared = await preparePrePushContext({
    ctx: params,
    updates: params.updates,
    ...(params.onFullHistory !== undefined ? { onFullHistory: params.onFullHistory } : {}),
    ...(params.remoteName !== undefined ? { remoteName: params.remoteName } : {}),
    ...(params.remoteUrl !== undefined ? { remoteUrl: params.remoteUrl } : {}),
  });
  if (!prepared.ok) return prepared;

  const files: ScanVirtualFile[] = [];
  const seenRanges = new Set<string>();
  const seenObjects = new Set<string>();
  const seenRefs = new Set<string>();

  for (const [idx, update] of params.updates.entries()) {
    const err = await extractSinglePrePushUpdate({
      ctx: params,
      update,
      updateIndex: idx + 1,
      publishedCommits: prepared.publishedCommits,
      seenRanges,
      seenObjects,
      seenRefs,
      files,
    });
    if (err !== null) return { ok: false, message: err };
  }
  return { ok: true, files };
}
