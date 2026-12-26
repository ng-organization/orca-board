import { spawn, type ChildProcess } from "node:child_process";
import { REAL_HISTORY_GIT_ENV, UNCACHED_HISTORY_CONFIG_ARGS } from "../git/git-command.ts";
import { resolveNonShimGitBinary } from "../git/git-binary-resolve.ts";
import { killChildProcessGroup, type KillChildGroupOutcome } from "../shared/types.ts";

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
  readonly cleanupError?: string;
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

function killProcessGroup(child: ChildProcess): KillChildGroupOutcome {
  return killChildProcessGroup(child.pid, () => { child.kill("SIGKILL"); });
}

/** The group is detached from the terminal, so Ctrl-C has to be passed on by hand. */
function killGroupOnSignal(child: ChildProcess): () => void {
  const handlers = FORWARDED_SIGNALS.map((signal) => {
    const handler = (): void => {
      const killRes = killProcessGroup(child);
      if (!killRes.ok) process.stderr.write(`[leak-scan] ${killRes.reason}\n`);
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
    let cleanupError: string | undefined;
    const finish = (exitCode: number | null, timedOut = false): void => {
      params.deadline.removeEventListener("abort", onDeadline);
      stopForwarding();
      resolvePromise({
        exitCode,
        timedOut,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        ...(cleanupError !== undefined ? { cleanupError } : {}),
      });
    };
    const onDeadline = (): void => {
      const killRes = killProcessGroup(child);
      if (!killRes.ok) {
        cleanupError = killRes.reason;
        stderr.push(Buffer.from(`\n${killRes.reason}\n`, "utf8"));
      }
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
/** Read from each end of what git wrote: its own last word may follow megabytes from the remote. */
const MAX_READ_LENGTH = 16_000;
const MAX_LINE_LENGTH = 2_000;
/** Terminal colour and cursor codes, then every other invisible character. */
const TERMINAL_CODE_RE = /\p{Cc}\[[0-9:;<=>?]*[ -/]*[@-~]/gu;
const INVISIBLE_RE = /\p{C}/gu;

/** Quoted text is a URL, path or host unless it is one of these. */
const SAFE_QUOTED: ReadonlySet<string> = new Set(["acknowledgments", "packfile", "negotiate-only"]);
/**
 * A plain word, or several joined by commas. Addresses, domains, paths, ports, logins and
 * encoded secrets have a digit, a sign or capitals in the middle.
 */
const WORD_RE = /^(?:errno=)?(?:\p{Lu}{1,20}|[\p{L}--\p{Ll}]?[\p{L}--\p{Lu}]{1,20})(?:'\p{Ll}{1,3})?(?:,\p{Ll}{1,20})*$/v;
/** The one kind of number worth showing: an HTTP status. */
const STATUS_RE = /^[1-5]\d{2}$/u;
/** The next word may be a host or secret that looks like any other word, such as the real name behind an ssh alias. */
const BEFORE_NAME: ReadonlySet<string> = new Set([
  "host", "hostname", "by", "to", "from", "with", "for", "up", "on", "at", "server", "proxy", "basic", "bearer",
]);
/** What else git, curl and ssh put after those words. */
const NOT_A_NAME: ReadonlySet<string> = new Set([
  "a", "access", "be", "certificate", "closed", "code", "connect", "contains", "does", "error", "get", "has", "host",
  "hostname", "identification", "is", "key", "look", "name", "negotiate", "not", "open", "password", "proxy", "read",
  "remote", "resolve", "server", "status", "syntax", "the", "this", "user", "username", "verification", "verify", "write",
]);

function decodePercent(text: string): string {
  return text.replace(/(?:%[0-9a-f]{2})+/giu, (run) => Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"));
}

interface UrlSecrets {
  /** Login names, passwords and query values. */
  readonly values: readonly string[];
  readonly hosts: readonly string[];
}

/** Reads `login@host` from the front of `text`, the login ending at the last `@` of its first `loginLength` characters. */
function splitLogin(text: string, loginLength: number): UrlSecrets {
  const at = text.lastIndexOf("@", loginLength - 1);
  const login = at === -1 ? "" : text.slice(0, at);
  const colon = login.indexOf(":");
  const host = /^(?:\[([^\]]*)\]|([^:/?#]*))/u.exec(text.slice(at + 1));
  return {
    values: colon === -1 ? [login] : [login.slice(0, colon), login.slice(colon + 1)],
    hosts: [host?.[1] ?? host?.[2] ?? ""],
  };
}

/**
 * Everything in `url` that must not be shown. An `@` counts only in front of the
 * path, but an unencoded `/` or `@` in a password makes that front ambiguous, so
 * the reading that takes the last `@` of the whole URL is covered as well.
 */
function listUrlSecrets(url: string): UrlSecrets {
  const scheme = /^[^:/]*:\/\//u.exec(url)?.[0];
  const text = url.slice(scheme?.length ?? 0);
  // A local path has neither a login nor a host.
  if (scheme?.toLowerCase() === "file://" || /^(?:\.{0,2}\/|[^:]*$)/u.test(url)) return { values: [], hosts: [] };
  const frontEnd = scheme === undefined ? text.search(/:(?![^[]*\])/u) : text.search(/[/?#]/u);
  const strict = splitLogin(text, frontEnd === -1 ? text.length : frontEnd);
  const loose = splitLogin(text, text.length);
  const queryStart = url.indexOf("?");
  const params = queryStart === -1 ? [] : url.slice(queryStart + 1).split(/[&#]/u);
  return {
    values: [
      ...strict.values.flatMap((value) => [value, ...value.split("@")]),
      ...loose.values,
      ...params.map((param) => param.slice(param.indexOf("=") + 1)),
    ],
    hosts: [...strict.hosts, ...loose.hosts],
  };
}

function escapeRegExp(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/gu, "\\$&");
}

function matchWholeWord(text: string): string {
  return `(?<![\\p{L}\\p{N}])${escapeRegExp(text)}(?![\\p{L}\\p{N}])`;
}

/** Matches the URL, its path if local, and its secrets, as written and decoded. Very short ones count only as whole words. */
function buildUrlPartsRe(url: string): RegExp {
  const { values, hosts } = listUrlSecrets(url);
  const wholes = [url, url.replace(/^file:\/\//iu, "")].flatMap((text) => [text, decodePercent(text)]);
  const pieces = values
    .flatMap((value) => [value, decodePercent(value)])
    // A decoded line break puts the halves on different lines.
    .flatMap((value) => value.split(/[\p{C}\s]+/u))
    // `git@host` is the public account every forge uses, and the word is in most messages.
    .filter((piece) => piece !== "git");
  const patterns = [
    ...[...wholes, ...pieces]
      .toSorted((a, b) => b.length - a.length)
      .map((text) => (text.length < 3 && text.length > 0 ? matchWholeWord(text) : escapeRegExp(text))),
    ...hosts.filter((host) => host.length > 0).map(matchWholeWord),
  ].filter((pattern) => pattern.length > 0);
  return new RegExp(patterns.length > 0 ? patterns.join("|") : "(?!)", "giu");
}

/** Keeps a word only if it cannot be an address, name or secret; the signs around it stay. */
function washWord(word: string, previous: string): string {
  const [, open = "", core = "", close = ""] = /^([("'`]*)(.*?)([)"'`.,:;!?]*)$/u.exec(word) ?? [];
  if (core.length === 0 || core === MASK) return word;
  const quoted = /["'`]/u.test(open + close);
  const mayBeName = BEFORE_NAME.has(previous.toLowerCase().replace(/[:,]+$/u, "")) && !NOT_A_NAME.has(core.toLowerCase());
  const isStatus = STATUS_RE.test(core) && /^(?:HTTP|error:)$/u.test(previous);
  const safe = quoted ? SAFE_QUOTED.has(core) : isStatus || (WORD_RE.test(core) && !mayBeName);
  return safe ? word : `${open}${MASK}${close}`;
}

function washLine(line: string, urlParts: RegExp): string {
  const words = line
    .replace(urlParts, MASK)
    .replace(/(?<![^\s(])(['"])(.*?)\1/gu, (whole, quote: string, inner: string) =>
      SAFE_QUOTED.has(inner) ? whole : `${quote}${MASK}${quote}`)
    .split(" ");
  return words.map((word, i) => washWord(word, words[i - 1] ?? "")).join(" ");
}

/** Whole lines only, from both ends: a cut line could show half a URL or password. */
function readEnds(text: string): string {
  if (text.length <= 2 * MAX_READ_LENGTH) return text;
  const head = text.slice(0, MAX_READ_LENGTH);
  const tail = text.slice(-MAX_READ_LENGTH);
  const tailStart = tail.search(/[\r\n]/u);
  return `${head.slice(0, Math.max(head.lastIndexOf("\n"), head.lastIndexOf("\r"), 0))}\n${tailStart === -1 ? "" : tail.slice(tailStart)}`;
}

/**
 * A short, single-line version of what git said that is safe to show: only plain
 * words survive, so no URL, path, login, password, host, address or port does,
 * whether it is part of `url` or not. Lines starting with `remote:` are dropped;
 * remote text in `fatal: remote error:` or straight from an ssh server stays, washed.
 */
export function washGitMessage(stderr: string, url: string): string {
  const visible = readEnds(stderr)
    .replace(TERMINAL_CODE_RE, "")
    .split(/[\r\n]+/u)
    .map((line) => line.replace(/\s+/gu, " ").replace(INVISIBLE_RE, "").trim())
    .filter((line) => line.length > 0 && line.length <= MAX_LINE_LENGTH && !line.startsWith("remote:"));
  const isFatal = (line: string): boolean => line.startsWith("fatal:");
  const urlParts = buildUrlPartsRe(url);
  const washed = [...visible.filter(isFatal), ...visible.filter((line) => !isFatal(line))]
    .map((line) => washLine(line, urlParts))
    .join("; ");
  // Cutting may leave half of a surrogate pair behind.
  return washed.length > MAX_MESSAGE_LENGTH ? `${washed.slice(0, MAX_MESSAGE_LENGTH).replace(/\p{Cs}$/u, "")}…` : washed;
}
