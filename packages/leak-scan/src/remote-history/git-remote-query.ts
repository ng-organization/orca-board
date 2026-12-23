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
  | { readonly kind: "negotiate"; readonly url: string; readonly tipGlob: string };

export interface RemoteQueryResult {
  /** `null` when git could not be started, was killed, or ran out of time. */
  readonly exitCode: number | null;
  readonly stdout: string;
  /** May quote the remote URL (and credentials in it): never print it. */
  readonly stderr: string;
}

function buildQueryArgs(query: RemoteQuery): readonly string[] {
  return query.kind === "resolve-url"
    ? ["ls-remote", "--get-url", "--", query.url]
    : ["fetch", "--negotiate-only", `--negotiation-tip=${query.tipGlob}`, "--", query.url];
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
 * Runs one of the two fixed git commands that ask about the push URL. The child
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
    const finish = (exitCode: number | null): void => {
      params.deadline.removeEventListener("abort", onDeadline);
      stopForwarding();
      resolvePromise({
        exitCode,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    };
    const onDeadline = (): void => {
      killProcessGroup(child);
      finish(null);
    };
    params.deadline.addEventListener("abort", onDeadline);
    if (params.deadline.aborted) onDeadline();
    child.stdout.on("data", (c: Buffer) => stdout.push(c));
    child.stderr.on("data", (c: Buffer) => stderr.push(c));
    child.on("error", () => { finish(null); });
    child.on("close", finish);
  });
}
