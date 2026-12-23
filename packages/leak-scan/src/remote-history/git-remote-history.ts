import { captureReadOnlyGitBuffer, captureReadOnlyGitText } from "../git/git-command.ts";
import type { GitExecContext } from "../git/git-extract.ts";
import { runRemoteQuery } from "./git-remote-query.ts";

/**
 * What the remote behind a push URL said about the commits this repository has
 * on record for it. Anything but `known` means: none of them may be skipped.
 */
export type RemoteHistory =
  | { readonly kind: "known"; readonly commits: readonly string[] }
  | { readonly kind: "nothing_shared" }
  | { readonly kind: "unaskable" };

export interface AskRemoteHistoryParams {
  readonly ctx: GitExecContext;
  readonly remoteName: string;
  readonly pushUrl: string;
}

/** Upper bound for asking one remote; past it the remote counts as unaskable. */
const ASK_REMOTE_TIMEOUT_MS = 15_000;
const COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
/** What git (LC_ALL=C) dies with when the remote is reachable but acknowledged no commit. */
const NOTHING_ACKNOWLEDGED = "expected 'acknowledgments'";

async function queryRemoteHistory(params: AskRemoteHistoryParams): Promise<RemoteHistory> {
  const { gitBin, cwd, env } = params.ctx;
  const tracked = await captureReadOnlyGitText(
    gitBin,
    ["rev-list", "-n", "1", "--no-walk", `--remotes=${params.remoteName}`],
    cwd,
    env,
  );
  if (tracked.exitCode !== 0) return { kind: "unaskable" };
  if (tracked.stdout.trim().length === 0) return { kind: "known", commits: [] };

  const url = params.pushUrl;
  if (url.trim().length === 0) return { kind: "unaskable" };
  const base = { gitBin, cwd, env, deadline: AbortSignal.timeout(ASK_REMOTE_TIMEOUT_MS) };
  // fetch rewrites the URL once more (insteadOf, or a remote that happens to be named like it).
  const resolved = await runRemoteQuery({ ...base, query: { kind: "resolve-url", url } });
  if (resolved.exitCode !== 0 || resolved.stdout.replace(/\r?\n$/u, "") !== url) {
    return { kind: "unaskable" };
  }
  const answer = await runRemoteQuery({
    ...base,
    query: { kind: "negotiate", url, tipGlob: `refs/remotes/${params.remoteName}/*` },
  });
  if (answer.exitCode !== 0) {
    return { kind: answer.stderr.includes(NOTHING_ACKNOWLEDGED) ? "nothing_shared" : "unaskable" };
  }
  const commits = answer.stdout.split(/\r?\n/u).filter((line) => COMMIT_SHA_RE.test(line));
  return commits.length > 0 ? { kind: "known", commits } : { kind: "nothing_shared" };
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
