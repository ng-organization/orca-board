import { spawn, type ChildProcess } from "node:child_process";
import { REAL_HISTORY_GIT_ENV, UNCACHED_HISTORY_CONFIG_ARGS } from "../git/git-command.ts";
import { resolveNonShimGitBinary } from "../git/git-binary-resolve.ts";
import { isIgnorableFsProbeError } from "../shared/types.ts";

/**
 * Unlike the read-only runner, these overrides leave `credential.helper` and
 * `core.sshCommand` alone so the query logs in exactly like the push it guards.
 * The protocol and negotiation algorithm are pinned because `--negotiate-only`
 * gives no answer under protocol v0/v1 or the `noop` algorithm.
 */
const REMOTE_QUERY_CONFIG_ARGS: readonly string[] = [
  ...UNCACHED_HISTORY_CONFIG_ARGS,
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.askPass=",
  "-c",
  "protocol.version=2",
  "-c",
  "fetch.negotiationAlgorithm=consecutive",
];

const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

export type RemoteQuery =
  | { readonly kind: "resolve-url"; readonly url: string }
  /** Asks which commits reachable from the refs matching `tips` the remote has. */
  | { readonly kind: "negotiate"; readonly url: string; readonly tips: string }
  | { readonly kind: "list-refs"; readonly url: string };

export interface RemoteQueryResult {
  /** `null` when git could not be started, was killed, or ran out of time. */
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  /** May quote the remote URL (and credentials in it): print only {@link washGitMessage} of it. */
  readonly stderr: string;
}

function buildQueryArgs(query: RemoteQuery): readonly string[] {
  switch (query.kind) {
    case "resolve-url":
      return ["ls-remote", "--get-url", "--", query.url];
    case "negotiate":
      return ["fetch", "--negotiate-only", `--negotiation-tip=${query.tips}`, "--", query.url];
    case "list-refs":
      return ["ls-remote", "--", query.url];
  }
}

/** Closes every way git, ssh or a credential helper could stop and ask a human. */
function buildQueryEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {
    ...env,
    ...REAL_HISTORY_GIT_ENV,
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
    GCM_INTERACTIVE: "never",
  };
  Reflect.deleteProperty(out, "SSH_ASKPASS");
  return out;
}

function killProcessGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (err: unknown) {
    const alreadyGone = err instanceof Error && "code" in err && err.code === "ESRCH";
    if (!alreadyGone && !isIgnorableFsProbeError(err)) throw err;
  }
}

/** The group is detached from the terminal, so Ctrl-C has to be passed on by hand. */
function killGroupOnSignal(child: ChildProcess): () => void {
  const handlers = FORWARDED_SIGNALS.map((signal) => {
    const handler = (): void => {
      killProcessGroup(child);
      stop();
      process.kill(process.pid, signal);
    };
    process.once(signal, handler);
    return { signal, handler };
  });
  const stop = (): void => {
    for (const { signal, handler } of handlers) process.removeListener(signal, handler);
  };
  return stop;
}

/**
 * Runs one of the fixed git commands that ask about the push URL. The child
 * gets its own session (no controlling terminal, so ssh cannot prompt either)
 * and its whole process group is killed once `deadline` aborts.
 */
export function runRemoteQuery(params: {
  readonly gitBin: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly query: RemoteQuery;
  readonly deadline: AbortSignal;
}): Promise<RemoteQueryResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(
      resolveNonShimGitBinary(params.gitBin, params.env),
      [...REMOTE_QUERY_CONFIG_ARGS, ...buildQueryArgs(params.query)],
      { cwd: params.cwd, env: buildQueryEnv(params.env), stdio: ["ignore", "pipe", "pipe"], detached: true },
    );
    const stopForwarding = killGroupOnSignal(child);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const finish = (exitCode: number | null, timedOut = false): void => {
      params.deadline.removeEventListener("abort", onDeadline);
      stopForwarding();
      resolvePromise({
        exitCode,
        timedOut,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    };
    const onDeadline = (): void => {
      killProcessGroup(child);
      finish(null, true);
    };
    params.deadline.addEventListener("abort", onDeadline);
    if (params.deadline.aborted) onDeadline();
    child.stdout.on("data", (c: Buffer) => stdout.push(c));
    child.stderr.on("data", (c: Buffer) => stderr.push(c));
    child.on("error", () => { finish(null); });
    child.on("close", (exitCode) => { finish(exitCode); });
  });
}

const MASK = "***";
const MAX_MESSAGE_LENGTH = 200;
/** git's own lines are far shorter; only a remote sends more, and matching patterns on it could take long. */
const MAX_LINE_LENGTH = 2_000;
/** Terminal colour and cursor codes, then every other invisible character. */
const TERMINAL_CODE_RE = /\p{Cc}\[[0-9:;<=>?]*[ -/]*[@-~]/gu;
const INVISIBLE_RE = /\p{C}/gu;
/**
 * Anything written like a URL, a login or percent-encoding, whoever it belongs
 * to: git also quotes proxies and redirect targets. A quoted URL may hold spaces.
 */
const URL_LIKE_RE = /'[^']*:\/\/[^']*'|"[^"]*:\/\/[^"]*"|\S*(?::\/\/|@|%[0-9a-f]{2})\S*/giu;

function decodePercent(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/giu, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"));
}

/** The login, password and query values of `url`, as written and decoded, cut at blanks and control characters. */
function listUrlSecrets(url: string): readonly string[] {
  const login = /^(?:[^:/]*:\/\/)?(.*)@/su.exec(url)?.[1] ?? "";
  const colon = login.indexOf(":");
  const logins = colon === -1 ? [login] : [login.slice(0, colon), login.slice(colon + 1)];
  const queryStart = url.indexOf("?");
  const params = queryStart === -1 ? [] : url.slice(queryStart + 1).split(/[&#]/u);
  const values = params.map((param) => param.slice(param.indexOf("=") + 1));
  return [...logins, ...values]
    .flatMap((value) => [value, decodePercent(value)])
    .flatMap((value) => value.split(/[\p{C}\s]+/u))
    // `git@host` is the public account every forge uses, and the word is in most messages.
    .filter((piece) => piece.length > 0 && piece !== "git")
    .toSorted((a, b) => b.length - a.length);
}

/** The host `url` names (`scheme://host`, `host:path`), or nothing for a local path. */
function getUrlHost(url: string): string {
  const rest = url.replace(/^([^:/]*:\/\/)?(?:.*@)?/su, "$1");
  const host = /^(?:[^:/]*:\/\/(\[[^\]]*\]|[^:/?#]*)|(\[[^\]]*\]|[^:/]+):)/u.exec(rest);
  return host?.[1] ?? host?.[2] ?? "";
}

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");
}

/** Matches everything in {@link listUrlSecrets} anywhere, and the host only as a whole word so a short one spares the message. */
function buildUrlPartsRe(url: string): RegExp {
  const parts = listUrlSecrets(url).map(escapeRegExp);
  const host = getUrlHost(url).replace(/^\[|\]$/gu, "");
  if (host.length > 0) parts.push(`(?<![\\p{L}\\p{N}])${escapeRegExp(host)}(?![\\p{L}\\p{N}])`);
  return new RegExp(parts.length > 0 ? parts.join("|") : "(?!)", "giu");
}

/**
 * A short, single-line version of what git said that is safe to show: no URL,
 * and no login, password, query value or host of `url`, no control characters.
 * Lines the remote wrote are left out; git's own last word comes first.
 */
export function washGitMessage(stderr: string, url: string): string {
  const visible = stderr
    .replace(TERMINAL_CODE_RE, "")
    .split(/[\r\n]+/u)
    .map((line) => line.replace(/\s/gu, " ").replace(INVISIBLE_RE, "").trim())
    .filter((line) => line.length > 0 && line.length <= MAX_LINE_LENGTH && !line.startsWith("remote:"));
  const isFatal = (line: string): boolean => line.startsWith("fatal:");
  const urlParts = buildUrlPartsRe(url);
  const washed = [...visible.filter(isFatal), ...visible.filter((line) => !isFatal(line))]
    .map((line) => (url.length > 0 ? line.replaceAll(url, MASK) : line).replace(urlParts, MASK).replace(URL_LIKE_RE, MASK))
    .join("; ");
  // Cutting may leave half of a surrogate pair behind.
  return washed.length > MAX_MESSAGE_LENGTH ? `${washed.slice(0, MAX_MESSAGE_LENGTH).replace(/\p{Cs}$/u, "")}…` : washed;
}
