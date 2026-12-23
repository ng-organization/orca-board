import { captureReadOnlyGitText, verifyGitBinary } from "./git-command.ts";
import { runGitTextOrError, type GitExecContext } from "./git-extract.ts";
import { parseTagTargetSha } from "./git-range-tags.ts";
import { askRemoteHistory, findPublishedBoundary, type RemoteHistory } from "./git-remote-history.ts";
import { isZeroSha, type PrePushUpdate } from "../shared/types.ts";

/** Why a push is scanned from the first commit instead of from what the remote has. */
export type FullHistoryReason = "nothing_shared" | "unaskable";

/**
 * `null`: the push does not go to the URL configured for its remote name, so
 * only the commit git itself reports for the updated ref is excluded.
 */
export type PushedRemoteHistory = RemoteHistory | null;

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
  const configuredUrl = cfgRes.stdout.trim();
  return (
    cfgRes.exitCode === 0 &&
    configuredUrl.length > 0 &&
    (remoteUrl.length === 0 || remoteUrl === configuredUrl)
  );
}

/**
 * Verifies the git binary and, when the push goes to the URL configured for
 * `remoteName`, asks that URL which commits it already has.
 */
export async function preparePrePushContext(params: {
  readonly ctx: GitExecContext;
  readonly updates: readonly PrePushUpdate[];
  readonly remoteName?: string;
  readonly remoteUrl?: string;
  readonly onFullHistory?: (reason: FullHistoryReason) => void;
}): Promise<
  | { readonly ok: true; readonly remoteHistory: PushedRemoteHistory }
  | { readonly ok: false; readonly message: string }
> {
  const { ctx } = params;
  const gitErr = await verifyGitBinary(ctx.gitBin, ctx.cwd, ctx.env);
  if (gitErr !== null) return { ok: false, message: gitErr };

  const remoteName = params.remoteName?.trim() ?? "";
  const remoteUrl = params.remoteUrl?.trim() ?? "";
  const pushesContent = params.updates.some((update) => !isZeroSha(update.localSha));
  if (!pushesContent || !(await isConfiguredPushTarget(ctx, remoteName, remoteUrl))) {
    return { ok: true, remoteHistory: null };
  }
  const remoteHistory = await askRemoteHistory({ ctx, remoteName, pushUrl: remoteUrl });
  if (remoteHistory.kind !== "known") params.onFullHistory?.(remoteHistory.kind);
  return { ok: true, remoteHistory };
}

/**
 * Peels nested annotated git tags starting at `initialSha`, invoking `onTag`
 * once per unique tag object and returning the final peeled object SHA and type.
 */
export async function peelAnnotatedTagChain(params: {
  readonly ctx: GitExecContext;
  readonly initialSha: string;
  readonly seenTagShas: Set<string>;
  readonly onTag: (tagSha: string, rawTag: string) => void;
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
      onTag(targetSha, tagRes.stdout);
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
 * introduced by a single pre-push ref update. Whatever cannot be shown to be on
 * the remote already is included.
 */
export async function buildPrePushUpdateRevArgs(params: {
  readonly ctx: GitExecContext;
  readonly update: PrePushUpdate;
  readonly targetSha: string;
  readonly remoteHistory: PushedRemoteHistory;
}): Promise<readonly string[]> {
  const { ctx, update, targetSha, remoteHistory } = params;
  if (remoteHistory !== null && remoteHistory.kind !== "known") return [targetSha];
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
  const boundary = await findPublishedBoundary(ctx, targetSha, remoteHistory?.commits ?? []);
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
