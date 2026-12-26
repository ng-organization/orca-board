import { captureReadOnlyGitBuffer, captureReadOnlyGitText } from "../git/git-command.ts";
import type { GitExecContext } from "../git/git-extract.ts";
import { runRemoteQuery, washGitMessage, type RemoteQuery, type RemoteQueryResult } from "./git-remote-query.ts";

/**
 * Why the remote gave no usable answer. `message` is git's own, washed, and may be
 * empty; after a timeout it is what git said about an earlier question, if anything.
 */
export type UnaskableCause =
  | { readonly kind: "url_rewritten" | "no_url" }
  | { readonly kind: "git" | "timeout"; readonly message: string };

/**
 * What the remote behind a push URL said about the commits this repository has
 * on record for it. Anything but `known` means: none of them may be skipped.
 */
export type RemoteHistory =
  | { readonly kind: "known"; readonly commits: readonly string[] }
  | { readonly kind: "nothing_shared" }
  | { readonly kind: "unaskable"; readonly cause: UnaskableCause };

export interface AskRemoteHistoryParams {
  readonly ctx: GitExecContext;
  readonly remoteName: string;
  readonly pushUrl: string;
}

/** Upper bound for all questions to one remote together; past it the remote counts as unaskable. */
const ASK_REMOTE_TIMEOUT_MS = 15_000;
const COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
/**
 * What git (LC_ALL=C) dies with when it ran out of commits to offer before the
 * remote was satisfied. An empty remote causes it, but so do a tracking ref the
 * remote never had and a large number of refs it does have: it proves nothing.
 */
const NEGOTIATION_GAVE_UP = "expected 'acknowledgments'";

function listAcknowledged(answer: RemoteQueryResult): readonly string[] {
  if (answer.exitCode !== 0) return [];
  return answer.stdout.split(/\r?\n/u).filter((line) => COMMIT_SHA_RE.test(line));
}

/** The only proof that a remote shares nothing: it answered, and has no refs. */
function listsNothing(refs: RemoteQueryResult): boolean {
  return refs.exitCode === 0 && refs.stdout.trim().length === 0;
}

function explainFailure(result: RemoteQueryResult, url: string, earlier?: RemoteQueryResult): UnaskableCause {
  const told = result.timedOut ? earlier : result;
  // A killed git may have been cut off mid-sentence.
  const said = told === undefined || told.timedOut ? "" : told.stderr;
  const cleanup = result.cleanupError;
  const combined = cleanup !== undefined && said.length > 0 ? `${cleanup}\n${said}` : (cleanup ?? said);
  return { kind: result.timedOut ? "timeout" : "git", message: washGitMessage(combined, url) };
}

/**
 * The tracking ref of the remote's main branch. Guessing wrong is harmless: the
 * remote still has to acknowledge the commits, so at worst more gets scanned.
 */
async function findMainTrackingRef(ctx: GitExecContext, remoteName: string): Promise<string | null> {
  const prefix = `refs/remotes/${remoteName}/`;
  for (const branch of ["HEAD", "main", "master"]) {
    const found = await captureReadOnlyGitText(
      ctx.gitBin,
      ["rev-parse", "--verify", "--quiet", "--symbolic-full-name", `${prefix}${branch}`],
      ctx.cwd,
      ctx.env,
    );
    const ref = found.stdout.trim();
    if (found.exitCode === 0 && ref.startsWith(prefix)) return ref;
  }
  return null;
}

type AskRemote = (query: RemoteQuery) => Promise<RemoteQueryResult>;

/** The commits the remote just listed as its branches and tags, an annotated tag counting as what it points to. */
function listAdvertised(refs: RemoteQueryResult): ReadonlySet<string> {
  if (refs.exitCode !== 0) return new Set();
  const shaByRef = new Map<string, string>();
  for (const line of refs.stdout.split(/\r?\n/u)) {
    const [sha = "", ref = ""] = line.split("\t");
    // git lists `<tag>^{}`, the peeled tag, right after the tag itself.
    if (COMMIT_SHA_RE.test(sha) && /^refs\/(?:heads|tags)\//u.test(ref)) shaByRef.set(ref.replace(/\^\{\}$/u, ""), sha);
  }
  return new Set(shaByRef.values());
}

/** The tracked commits the remote listed itself; a tracking ref it never had or has deleted is not among them. */
async function findTrackedAmong(params: AskRemoteHistoryParams, advertised: ReadonlySet<string>): Promise<readonly string[]> {
  if (advertised.size === 0) return [];
  const { gitBin, cwd, env } = params.ctx;
  const tracked = await captureReadOnlyGitText(gitBin, ["rev-parse", `--remotes=${params.remoteName}`], cwd, env);
  if (tracked.exitCode !== 0) return [];
  return [...new Set(tracked.stdout.split(/\r?\n/u))].filter((sha) => advertised.has(sha));
}

/**
 * Asking about all tracking refs at once failed, whatever went wrong. The main
 * branch alone is an easier question, and the remote's own list of refs covers the
 * other branches. A dead connection fails again within the same deadline.
 */
async function askInParts(params: AskRemoteHistoryParams, ask: AskRemote, first: RemoteQueryResult): Promise<RemoteHistory> {
  const url = params.pushUrl;
  const mainRef = await findMainTrackingRef(params.ctx, params.remoteName);
  const main = mainRef === null ? first : await ask({ kind: "negotiate", url, tips: mainRef });
  const reached = main.exitCode === 0 || main.stderr.includes(NEGOTIATION_GAVE_UP);
  const refs = reached ? await ask({ kind: "list-refs", url }) : null;
  const listed = refs === null ? [] : await findTrackedAmong(params, listAdvertised(refs));
  const commits = [...new Set([...listAcknowledged(main), ...listed])];
  if (commits.length > 0) return { kind: "known", commits };
  if (refs !== null && listsNothing(refs)) return { kind: "nothing_shared" };
  return { kind: "unaskable", cause: explainFailure(refs === null || refs.exitCode === 0 ? main : refs, url, first) };
}

async function queryRemoteHistory(params: AskRemoteHistoryParams): Promise<RemoteHistory> {
  const { gitBin, cwd, env } = params.ctx;
  const url = params.pushUrl;
  const tracked = await captureReadOnlyGitText(
    gitBin,
    ["rev-list", "-n", "1", "--no-walk", `--remotes=${params.remoteName}`],
    cwd,
    env,
  );
  if (tracked.exitCode !== 0) {
    return { kind: "unaskable", cause: { kind: "git", message: washGitMessage(tracked.stderr, url) } };
  }
  if (tracked.stdout.trim().length === 0) return { kind: "known", commits: [] };

  if (url.trim().length === 0) return { kind: "unaskable", cause: { kind: "no_url" } };
  const base = { gitBin, cwd, env, deadline: AbortSignal.timeout(ASK_REMOTE_TIMEOUT_MS) };
  // fetch rewrites the URL once more (insteadOf, or a remote that happens to be named like it).
  const resolved = await runRemoteQuery({ ...base, query: { kind: "resolve-url", url } });
  if (resolved.exitCode !== 0) return { kind: "unaskable", cause: explainFailure(resolved, url) };
  if (resolved.stdout.replace(/\r?\n$/u, "") !== url) return { kind: "unaskable", cause: { kind: "url_rewritten" } };

  const ask: AskRemote = (query) => runRemoteQuery({ ...base, query });
  const first = await ask({ kind: "negotiate", url, tips: `refs/remotes/${params.remoteName}/*` });
  const commits = listAcknowledged(first);
  if (commits.length > 0) return { kind: "known", commits };
  if (first.timedOut) return { kind: "unaskable", cause: explainFailure(first, url) };
  return askInParts(params, ask, first);
}

const answers = new Map<string, Promise<RemoteHistory>>();

/**
 * Asks the push URL which of the commits under `refs/remotes/<remoteName>/` it
 * really has. Only those refs are offered, so a fabricated or left-over tracking
 * ref can never widen what counts as published. Nothing is downloaded or written.
 * A process serves one push, so each remote is asked once and the answer shared.
 */
export function askRemoteHistory(params: AskRemoteHistoryParams): Promise<RemoteHistory> {
  const key = [params.ctx.gitBin, params.ctx.cwd, params.remoteName, params.pushUrl].join("\0");
  const earlier = answers.get(key);
  if (earlier !== undefined) return earlier;
  const asked = queryRemoteHistory(params);
  answers.set(key, asked);
  return asked;
}

/**
 * Lists the newest commits reachable from `targetSha` that `knownCommits`
 * already cover. Excluding just these is equivalent to excluding all of
 * `knownCommits`, which can be far too many for a command line.
 */
export async function findPublishedBoundary(
  ctx: GitExecContext,
  targetSha: string,
  knownCommits: readonly string[],
): Promise<readonly string[] | null> {
  if (knownCommits.length === 0) return [];
  const res = await captureReadOnlyGitBuffer(
    ctx.gitBin,
    ["rev-list", "--boundary", "--stdin"],
    ctx.cwd,
    ctx.env,
    { stdin: `${[targetSha, ...knownCommits.map((sha) => `^${sha}`)].join("\n")}\n` },
  );
  if (res.exitCode !== 0) return null;
  const lines = res.stdout.toString("utf8").split("\n").filter((line) => line.length > 0);
  if (!lines.some((line) => !line.startsWith("-"))) return [targetSha];
  return lines.filter((line) => line.startsWith("-")).map((line) => line.slice(1));
}
