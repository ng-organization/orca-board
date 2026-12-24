import { captureReadOnlyGitText, verifyGitBinary } from "./git-command.ts";
import { runGitTextOrError, type GitExecContext } from "./git-extract.ts";
import { parseTagTargetSha, readGitObjectViews, type GitObjectView } from "./git-range-tags.ts";
import { askRemoteHistory, findPublishedBoundary, type RemoteHistory, type UnaskableCause } from "../remote-history/git-remote-history.ts";
import { isZeroSha, type PrePushUpdate } from "../shared/types.ts";

/**
 * Why nothing recorded locally for the remote may be skipped. `not_configured_url`:
 * the push does not go to the URL configured for its remote name.
 */
export type FullHistoryReason = Exclude<RemoteHistory["kind"], "known"> | "not_configured_url";

async function isConfiguredPushTarget(
  ctx: GitExecContext,
  remoteName: string,
  remoteUrl: string,
): Promise<boolean> {
  if (remoteName.length === 0) return false;
  const cfgRes = await captureReadOnlyGitText(
    ctx.gitBin,
    ["config", "--get", `remote.${remoteName}.url`],
    ctx.cwd,
    ctx.env,
  );
  const configuredUrl = cfgRes.stdout.replace(/\r?\n$/u, "");
  return (
    cfgRes.exitCode === 0 &&
    configuredUrl.length > 0 &&
    (remoteUrl.trim().length === 0 || remoteUrl === configuredUrl)
  );
}

/**
 * Verifies the git binary and, when the push goes to the URL configured for
 * `remoteName`, asks that URL which commits it already has. The URL is used
 * byte for byte: trimming it could name a different repository.
 */
export async function preparePrePushContext(params: {
  readonly ctx: GitExecContext;
  readonly updates: readonly PrePushUpdate[];
  readonly remoteName?: string;
  readonly remoteUrl?: string;
  readonly onFullHistory?: (reason: FullHistoryReason, cause?: UnaskableCause) => void;
}): Promise<
  | { readonly ok: true; readonly publishedCommits: readonly string[] }
  | { readonly ok: false; readonly message: string }
> {
  const { ctx } = params;
  const gitErr = await verifyGitBinary(ctx.gitBin, ctx.cwd, ctx.env);
  if (gitErr !== null) return { ok: false, message: gitErr };

  const remoteName = params.remoteName?.trim() ?? "";
  const remoteUrl = params.remoteUrl ?? "";
  if (params.updates.every((update) => isZeroSha(update.localSha))) {
    return { ok: true, publishedCommits: [] };
  }
  if (!(await isConfiguredPushTarget(ctx, remoteName, remoteUrl))) {
    params.onFullHistory?.("not_configured_url");
    return { ok: true, publishedCommits: [] };
  }
  const history = await askRemoteHistory({ ctx, remoteName, pushUrl: remoteUrl });
  if (history.kind === "known") return { ok: true, publishedCommits: history.commits };
  params.onFullHistory?.(history.kind, history.kind === "unaskable" ? history.cause : undefined);
  return { ok: true, publishedCommits: [] };
}

type OnTag = (tagSha: string, rawTag: string, view?: GitObjectView) => void;

/** Hands `onTag` what git printed for one tag, then every reading of the object. */
async function reportTag(
  ctx: GitExecContext,
  sha: string,
  printed: string,
  onTag: OnTag,
): Promise<{ readonly ok: false; readonly message: string } | null> {
  onTag(sha, printed);
  const read = await readGitObjectViews(ctx, "tag", [sha]);
  if (!read.ok) return read;
  for (const view of read.objects.flat()) onTag(sha, view.text, view);
  return null;
}

/**
 * Peels nested annotated git tags starting at `initialSha`, invoking `onTag` for
 * each unique tag object and returning the final peeled object SHA and type. `onTag` is
 * first given what `git cat-file tag` prints, then, one call each and with `view`, every
 * reading of the object by its own encoding.
 */
export async function peelAnnotatedTagChain(params: {
  readonly ctx: GitExecContext;
  readonly initialSha: string;
  readonly seenTagShas: Set<string>;
  readonly onTag: OnTag;
}): Promise<
  | { readonly ok: true; readonly targetSha: string; readonly finalType: string }
  | { readonly ok: false; readonly message: string }
> {
  const { ctx, seenTagShas, onTag } = params;
  let targetSha = params.initialSha;
  let typeRes = await runGitTextOrError(ctx, ["cat-file", "-t", targetSha], "git cat-file -t");
  if (!typeRes.ok) return typeRes;

  while (typeRes.stdout.trim() === "tag") {
    const tagRes = await runGitTextOrError(ctx, ["cat-file", "tag", targetSha], "git cat-file tag");
    if (!tagRes.ok) return tagRes;
    if (!seenTagShas.has(targetSha)) {
      seenTagShas.add(targetSha);
      const failed = await reportTag(ctx, targetSha, tagRes.stdout, onTag);
      if (failed !== null) return failed;
    }
    const nextSha = parseTagTargetSha(tagRes.stdout);
    if (nextSha === null || nextSha === targetSha) break;
    targetSha = nextSha;
    typeRes = await runGitTextOrError(ctx, ["cat-file", "-t", targetSha], "git cat-file -t");
    if (!typeRes.ok) return typeRes;
  }
  return { ok: true, targetSha, finalType: typeRes.stdout.trim() };
}

/**
 * Computes the `git rev-list` revision arguments covering commits newly
 * introduced by a single pre-push ref update. Only what the remote itself vouched
 * for is left out: the commits it acknowledged, and the one git just read from
 * the ref being updated.
 */
export async function buildPrePushUpdateRevArgs(params: {
  readonly ctx: GitExecContext;
  readonly update: PrePushUpdate;
  readonly targetSha: string;
  readonly publishedCommits: readonly string[];
}): Promise<readonly string[]> {
  const { ctx, update, targetSha } = params;
  const hasRemoteCommit =
    !isZeroSha(update.remoteSha) &&
    (
      await captureReadOnlyGitText(
        ctx.gitBin,
        ["cat-file", "-e", `${update.remoteSha}^{commit}`],
        ctx.cwd,
        ctx.env,
      )
    ).exitCode === 0;
  const boundary = await findPublishedBoundary(ctx, targetSha, params.publishedCommits);
  const published = [...(hasRemoteCommit ? [update.remoteSha] : []), ...(boundary ?? [])];
  return published.length > 0 ? [targetSha, "--not", ...published] : [targetSha];
}

export interface TreeBlobEntry {
  readonly blobSha: string;
  readonly relPath: string;
}

/**
 * Lists all blob entries under a git tree object via `git ls-tree -r -z`.
 */
export async function listTreeBlobs(
  ctx: GitExecContext,
  treeSha: string,
): Promise<{ readonly ok: true; readonly entries: readonly TreeBlobEntry[] } | { readonly ok: false; readonly message: string }> {
  const lsRes = await runGitTextOrError(ctx, ["ls-tree", "-r", "-z", treeSha], "git ls-tree");
  if (!lsRes.ok) return lsRes;
  const entries: TreeBlobEntry[] = [];
  for (const entry of lsRes.stdout.split("\0")) {
    const tabIdx = entry.indexOf("\t");
    if (entry.length === 0 || tabIdx === -1) continue;
    const metaParts = entry.slice(0, tabIdx).split(/\s+/u);
    const blobSha = metaParts[2];
    const relPath = entry.slice(tabIdx + 1);
    if (metaParts[1] !== "blob" || blobSha === undefined) continue;
    entries.push({ blobSha, relPath });
  }
  return { ok: true, entries };
}
