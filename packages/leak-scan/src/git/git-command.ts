import { spawn } from "node:child_process";
import { resolveNonShimGitBinary } from "./git-binary-resolve.ts";
import { DEFAULT_GIT_COMMAND_TIMEOUT_MS, formatUnknownError } from "../shared/types.ts";

const ALLOWED_READONLY_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "--version",
  "cat-file",
  "config",
  "diff",
  "diff-tree",
  "log",
  "ls-tree",
  "rev-list",
  "rev-parse",
]);

const DIFF_CAPABLE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "diff",
  "diff-tree",
  "log",
]);

const ALLOWED_CALLER_GIT_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "core.quotepath",
  "diff.noprefix",
]);

/**
 * The commit-graph and multi-pack-index only cache what the objects say, git
 * trusts them unverified, and the push itself may run without them. Checks must
 * therefore read parents and objects from the packs, never from these caches.
 */
export const UNCACHED_HISTORY_CONFIG_ARGS: readonly string[] = [
  "-c",
  "core.commitGraph=false",
  "-c",
  "core.multiPackIndex=false",
];

const HARDENED_GIT_CONFIG_ARGS: readonly string[] = [
  ...UNCACHED_HISTORY_CONFIG_ARGS,
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.pager=cat",
  "-c",
  "core.sshCommand=false",
  "-c",
  "credential.helper=",
];

const STRIPPED_GIT_ENV_VARS: readonly string[] = [
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_EXTERNAL_DIFF",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_PAGER",
  "GIT_EDITOR",
];

/**
 * `git push` sends real objects, so checks must read real history too: ignore
 * `refs/replace/*` and the legacy `.git/info/grafts`, either of which could hide
 * commits. The graft path can never exist, which git accepts silently. The two
 * `GIT_TEST_*` switches would override UNCACHED_HISTORY_CONFIG_ARGS if inherited.
 */
export const REAL_HISTORY_GIT_ENV: Readonly<Record<string, string>> = {
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_GRAFT_FILE: "/dev/null/no-grafts",
  GIT_TEST_COMMIT_GRAPH: "0",
  GIT_TEST_MULTI_PACK_INDEX: "0",
};

interface ParsedGitArgs {
  readonly globalArgs: readonly string[];
  readonly subcommand: string;
  readonly rest: readonly string[];
}

function validateCallerConfigSpec(spec: string | undefined): void {
  if (spec === undefined || spec.length === 0) {
    throw new Error("Disallowed git -c flag without value in leak-scan");
  }
  const eqIdx = spec.indexOf("=");
  const key = (eqIdx === -1 ? spec : spec.slice(0, eqIdx)).trim().toLowerCase();
  if (!ALLOWED_CALLER_GIT_CONFIG_KEYS.has(key)) {
    throw new Error(`Disallowed git -c config key in leak-scan: ${key}`);
  }
}

function parseReadOnlyGitArgs(args: readonly string[]): ParsedGitArgs {
  const globalArgs: string[] = [];
  for (let i = 0; i < args.length; ) {
    const arg = args[i] ?? "";
    if (arg === "--version") {
      return { globalArgs, subcommand: arg, rest: args.slice(i + 1) };
    }
    if (arg === "-c") {
      const spec = args[i + 1];
      validateCallerConfigSpec(spec);
      globalArgs.push(arg, spec ?? "");
      i += 2;
      continue;
    }
    if (arg === "-C" || arg === "--git-dir" || arg === "--work-tree") {
      const value = args[i + 1];
      if (value === undefined) {
        throw new Error(`Missing value for git global flag: ${arg}`);
      }
      globalArgs.push(arg, value);
      i += 2;
      continue;
    }
    if (arg.startsWith("--git-dir=") || arg.startsWith("--work-tree=")) {
      globalArgs.push(arg);
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`Disallowed git global option in leak-scan: ${arg}`);
    }
    return { globalArgs, subcommand: arg, rest: args.slice(i + 1) };
  }
  throw new Error("Disallowed git subcommand in leak-scan: (none)");
}

export function assertReadOnlyGitArgs(args: readonly string[]): ParsedGitArgs {
  const parsed = parseReadOnlyGitArgs(args);
  if (!ALLOWED_READONLY_GIT_SUBCOMMANDS.has(parsed.subcommand)) {
    throw new Error(`Disallowed git subcommand in leak-scan: ${parsed.subcommand}`);
  }
  if (
    parsed.subcommand === "config" &&
    !parsed.rest.includes("--get") &&
    !parsed.rest.includes("--get-regexp")
  ) {
    throw new Error("Disallowed git config operation in leak-scan: only --get is permitted");
  }
  return parsed;
}

function buildHardenedGitArgs(parsed: ParsedGitArgs): readonly string[] {
  if (parsed.subcommand === "--version") {
    return ["--version", ...parsed.rest];
  }
  const subcommandFlags: string[] = [];
  if (DIFF_CAPABLE_SUBCOMMANDS.has(parsed.subcommand)) {
    if (!parsed.rest.includes("--no-ext-diff")) subcommandFlags.push("--no-ext-diff");
    if (!parsed.rest.includes("--no-textconv")) subcommandFlags.push("--no-textconv");
  }
  return [
    ...parsed.globalArgs,
    ...HARDENED_GIT_CONFIG_ARGS,
    parsed.subcommand,
    ...subcommandFlags,
    ...parsed.rest,
  ];
}

function sanitizeGitEnv(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const cleaned: Record<string, string | undefined> = { ...env };
  for (const key of STRIPPED_GIT_ENV_VARS) {
    Reflect.deleteProperty(cleaned, key);
  }
  for (const key of Object.keys(cleaned)) {
    if (key.startsWith("GIT_CONFIG_KEY_") || key.startsWith("GIT_CONFIG_VALUE_")) {
      Reflect.deleteProperty(cleaned, key);
    }
  }
  return { ...cleaned, ...REAL_HISTORY_GIT_ENV };
}

export interface GitCommandBufferResult {
  readonly exitCode: number;
  readonly stdout: Buffer;
  readonly stderr: string;
}

export interface GitCommandTextResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const STDIN_CHUNK_BYTES = 64 * 1024;

interface StdinWriteState {
  readonly cleanup: () => void;
  readonly getFailure: () => string | null;
}

function attachChildStdin(
  stdinStream: NodeJS.WritableStream,
  stdin: Buffer | string | undefined,
  isStopped: () => boolean,
): StdinWriteState {
  const payload =
    stdin === undefined ? undefined : typeof stdin === "string" ? Buffer.from(stdin, "utf8") : stdin;
  let offset = 0;
  let pump: (() => void) | null = null;
  let stdinError: unknown = null;
  let stdinFinished = payload === undefined || payload.length === 0;

  const cleanup = (): void => {
    if (pump !== null) {
      stdinStream.removeListener("drain", pump);
      pump = null;
    }
  };

  const getFailure = (): string | null => {
    if (payload === undefined || payload.length === 0) return null;
    if (stdinError !== null) {
      return `failed to write stdin (${formatUnknownError(stdinError)})`;
    }
    if (!stdinFinished || offset < payload.length) {
      return `incomplete stdin write (${String(offset)}/${String(payload.length)} bytes)`;
    }
    return null;
  };

  stdinStream.on("error", (err: unknown) => {
    if (stdinError === null) stdinError = err;
    cleanup();
  });
  if (payload === undefined || payload.length === 0) {
    stdinStream.end();
    return { cleanup, getFailure };
  }

  pump = (): void => {
    while (offset < payload.length) {
      if (isStopped()) {
        cleanup();
        return;
      }
      const chunk = payload.subarray(offset, offset + STDIN_CHUNK_BYTES);
      offset += chunk.length;
      if (!stdinStream.write(chunk)) {
        if (pump !== null) stdinStream.once("drain", pump);
        return;
      }
    }
    stdinFinished = true;
    cleanup();
    if (!isStopped()) stdinStream.end();
  };

  pump();
  return { cleanup, getFailure };
}

export function captureReadOnlyGitBuffer(
  gitBin: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  options?: { readonly timeoutMs?: number; readonly stdin?: Buffer | string },
): Promise<GitCommandBufferResult> {
  const parsed = assertReadOnlyGitArgs(args);
  const finalArgs = buildHardenedGitArgs(parsed);
  const childEnv = sanitizeGitEnv(env);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_GIT_COMMAND_TIMEOUT_MS;

  return new Promise((resolvePromise) => {
    let settled = false;
    let stdinState: StdinWriteState = {
      cleanup: () => undefined,
      getFailure: () => null,
    };
    const isStopped = (): boolean => settled;
    const finish = (res: GitCommandBufferResult): void => {
      if (!settled) {
        settled = true;
        stdinState.cleanup();
        resolvePromise(res);
      }
    };
    const resolvedBin = resolveNonShimGitBinary(gitBin, env);
    const child = spawn(resolvedBin, finalArgs, {
      cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdin.destroy();
      finish({
        exitCode: 124,
        stdout: Buffer.alloc(0),
        stderr: `git ${parsed.subcommand} timed out after ${String(timeoutMs / 1000)}s`,
      });
    }, timeoutMs);

    child.stdout.on("data", (c: Buffer) => stdoutChunks.push(c));
    child.stderr.on("data", (c: Buffer) => stderrChunks.push(c));
    child.on("error", (err: unknown) => {
      clearTimeout(timer);
      child.stdin.destroy();
      finish({ exitCode: 1, stdout: Buffer.alloc(0), stderr: formatUnknownError(err) });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      const rawStderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code === 0) {
        const stdinFailure = stdinState.getFailure();
        if (stdinFailure !== null) {
          const stderr =
            rawStderr.trim().length > 0 ? `${rawStderr.trim()} (${stdinFailure})` : stdinFailure;
          finish({
            exitCode: 1,
            stdout: Buffer.concat(stdoutChunks),
            stderr,
          });
          return;
        }
      }
      const stderr =
        code === null && signal !== null
          ? rawStderr.trim().length > 0
            ? `${rawStderr.trim()} (killed by signal ${signal})`
            : `killed by signal ${signal}`
          : rawStderr;
      finish({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks),
        stderr,
      });
    });
    stdinState = attachChildStdin(child.stdin, options?.stdin, isStopped);
  });
}

export async function captureReadOnlyGitText(
  gitBin: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  options?: { readonly timeoutMs?: number; readonly stdin?: Buffer | string },
): Promise<GitCommandTextResult> {
  const res = await captureReadOnlyGitBuffer(gitBin, args, cwd, env, options);
  return {
    exitCode: res.exitCode,
    stdout: res.stdout.toString("utf8"),
    stderr: res.stderr,
  };
}

export function formatGitFailure(cmd: string, exitCode: number, stderr: string): string {
  const detail = stderr.trim().replace(/\r?\n/g, " | ").slice(0, 300);
  return detail.length > 0
    ? `${cmd} failed (${detail})`
    : `${cmd} failed (exit code ${String(exitCode)})`;
}

export async function verifyGitBinary(
  gitBin: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const res = await captureReadOnlyGitText(gitBin, ["--version"], cwd, env);
  if (res.exitCode !== 0 || !/^git version\b/i.test(res.stdout.trim())) {
    return "invalid git executable (--version probe failed)";
  }
  return null;
}
