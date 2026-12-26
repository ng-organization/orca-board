import type { EnvRecord } from "./argv.ts";
import {
  GIT_DISALLOWED_GLOBAL_FLAGS,
  GIT_GLOBAL_BOOLEAN_FLAGS,
  GIT_GLOBAL_EQUALS_FLAGS,
  GIT_GLOBAL_EXIT_FLAGS,
  GIT_GLOBAL_VALUE_FLAGS,
} from "./constants.ts";
import { findDisallowedGitEnvVars } from "./env-policy.ts";

export type GitGlobalParseResult =
  | { readonly kind: "exit_flag"; readonly globalArgs: readonly string[] }
  | { readonly kind: "no_subcommand"; readonly globalArgs: readonly string[] }
  | {
      readonly kind: "deny";
      readonly code:
        | "unrecognized_global_flag"
        | "disallowed_global_flag"
        | "disallowed_env_var"
        | "missing_global_flag_value";
      readonly detail: string;
    }
  | {
      readonly kind: "subcommand";
      readonly subcommand: string;
      readonly subcommandIndex: number;
      readonly globalArgs: readonly string[];
      readonly subcommandArgs: readonly string[];
      readonly chdirPaths: readonly string[];
      readonly repoPath?: string;
    };

/**
 * Exact (key, value) pairs allowed with `-c` in `guard` mode:
 * - Hardening / display flags used by `@orca-board/leak-scan` & IDE integrations
 *   (all strictly disabling external execution or normalizing paths).
 */
const ALLOWED_EXACT_GIT_CONFIG_PAIRS: Readonly<Record<string, string>> = {
  "core.hookspath": "/dev/null",
  "core.fsmonitor": "false",
  "core.pager": "cat",
  "core.sshcommand": "false",
  "core.quotepath": "false",
  "diff.noprefix": "false",
};

const TRUSTED_DEFAULT_GH_PATHS: readonly string[] = [
  "/usr/bin/gh",
  "/usr/local/bin/gh", // STOPGAP(#1705)
  "/opt/homebrew/bin/gh", // STOPGAP(#1705)
];

const UNTRUSTED_GH_DIR_PREFIXES: readonly string[] = [
  "/tmp/",
  "/var/tmp/",
  "/var/folders/",
  "/dev/shm/",
  "/private/tmp/",
  "/private/var/tmp/",
  "/private/var/folders/",
];

const CREDENTIAL_HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/u;
const SAFE_GH_PATH_SEGMENT_RE = /^[A-Za-z0-9._+-]+$/u;

function isTrustedGhBinaryPath(candidate: string): boolean {
  if (!candidate.startsWith("/") || !candidate.endsWith("/gh")) return false;
  if (UNTRUSTED_GH_DIR_PREFIXES.some((prefix) => candidate.startsWith(prefix))) return false;
  const segments = candidate.slice(1).split("/");
  if (segments.length < 2) return false;
  return segments.every(
    (seg) => seg.length > 0 && seg !== "." && seg !== ".." && SAFE_GH_PATH_SEGMENT_RE.test(seg),
  );
}

function isAllowedCredentialHelperKey(key: string): boolean {
  if (key === "credential.helper") return true;
  if (!key.startsWith("credential.https://") || !key.endsWith(".helper")) return false;
  const host = key.slice("credential.https://".length, -".helper".length);
  return CREDENTIAL_HOST_RE.test(host);
}

function buildAllowedGhHelperValues(trustedGhPaths?: readonly string[]): ReadonlySet<string> {
  const validCallerPaths = (trustedGhPaths ?? []).filter((p) => isTrustedGhBinaryPath(p));
  const activePaths = validCallerPaths.length > 0 ? validCallerPaths : TRUSTED_DEFAULT_GH_PATHS;
  const allowed = new Set<string>(["", "!gh auth git-credential"]);
  for (const ghPath of activePaths) {
    allowed.add(`!"${ghPath}" auth git-credential`);
    allowed.add(`!${ghPath} auth git-credential`);
  }
  return allowed;
}

/**
 * Narrow `-c` (key, value) whitelist for `guard` mode using exact string comparison:
 * 1. `credential.helper` / `credential.https://<host>.helper` equal to `""`,
 *    `!gh auth git-credential`, or `!"<trusted-gh-path>" auth git-credential` /
 *    `!<trusted-gh-path> auth git-credential` (never arbitrary dirs, `/tmp`, or `..`)
 * 2. Exact external-exec-disabling / display pairs (`core.hooksPath=/dev/null`,
 *    `core.fsmonitor=false`, `core.pager=cat`, `core.sshCommand=false`,
 *    `core.quotepath=false`, `diff.noprefix=false`).
 */
export function isAllowedGitConfigOverride(
  rawEntry: string,
  trustedGhPaths?: readonly string[],
): boolean {
  if (/[\0\r\n]/u.test(rawEntry)) return false;
  const eqIdx = rawEntry.indexOf("=");
  if (eqIdx <= 0) return false;
  const key = rawEntry.slice(0, eqIdx).toLowerCase();
  const value = rawEntry.slice(eqIdx + 1);
  if (isAllowedCredentialHelperKey(key)) {
    return buildAllowedGhHelperValues(trustedGhPaths).has(value);
  }
  const expected = ALLOWED_EXACT_GIT_CONFIG_PAIRS[key];
  return expected !== undefined && value === expected;
}

export function joinPosixPaths(paths: readonly string[]): string | undefined {
  let acc: string | undefined;
  for (const raw of paths) {
    if (raw.length === 0) continue;
    if (acc === undefined || raw.startsWith("/")) {
      acc = raw;
    } else {
      acc = acc.endsWith("/") ? `${acc}${raw}` : `${acc}/${raw}`;
    }
  }
  return acc;
}

function isDisallowedGlobalFlag(arg: string): boolean {
  if (GIT_DISALLOWED_GLOBAL_FLAGS.has(arg)) return true;
  const eqIdx = arg.indexOf("=");
  if (eqIdx > 2 && GIT_DISALLOWED_GLOBAL_FLAGS.has(arg.slice(0, eqIdx))) return true;
  return false;
}

function stepSingleGlobalFlag(arg: string, chdirPaths: string[]): "matched" | "unmatched" {
  if (GIT_GLOBAL_BOOLEAN_FLAGS.has(arg)) return "matched";
  if (arg.startsWith("-C") && arg.length > 2) {
    chdirPaths.push(arg.slice(2));
    return "matched";
  }
  const eqIdx = arg.indexOf("=");
  if (eqIdx > 2 && GIT_GLOBAL_EQUALS_FLAGS.has(arg.slice(0, eqIdx))) {
    return "matched";
  }
  return "unmatched";
}

type GlobalTokenOutcome =
  | { readonly kind: "advance"; readonly nextIndex: number }
  | { readonly kind: "done"; readonly result: GitGlobalParseResult };

function stepConfigFlagToken(
  args: readonly string[],
  index: number,
  arg: string,
  trustedGhPaths?: readonly string[],
): GlobalTokenOutcome {
  if (arg === "-c") {
    const val = args[index + 1];
    if (val === undefined) {
      return { kind: "done", result: { kind: "deny", code: "missing_global_flag_value", detail: arg } };
    }
    return isAllowedGitConfigOverride(val, trustedGhPaths)
      ? { kind: "advance", nextIndex: index + 2 }
      : { kind: "done", result: { kind: "deny", code: "disallowed_global_flag", detail: `-c ${val}` } };
  }
  const attachedVal = arg.slice(2);
  return isAllowedGitConfigOverride(attachedVal, trustedGhPaths)
    ? { kind: "advance", nextIndex: index + 1 }
    : { kind: "done", result: { kind: "deny", code: "disallowed_global_flag", detail: arg } };
}

function stepLeadingGlobalToken(params: {
  readonly args: readonly string[];
  readonly index: number;
  readonly arg: string;
  readonly chdirPaths: string[];
  readonly trustedGhPaths?: readonly string[];
}): GlobalTokenOutcome {
  const { args, index, arg, chdirPaths, trustedGhPaths } = params;
  if (arg === "-c" || (arg.startsWith("-c") && arg.length > 2)) {
    return stepConfigFlagToken(args, index, arg, trustedGhPaths);
  }
  if (isDisallowedGlobalFlag(arg)) {
    return { kind: "done", result: { kind: "deny", code: "disallowed_global_flag", detail: arg } };
  }
  if (GIT_GLOBAL_EXIT_FLAGS.has(arg)) {
    return { kind: "done", result: { kind: "exit_flag", globalArgs: args.slice(0, index) } };
  }
  if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
    const val = args[index + 1];
    if (val === undefined) {
      return { kind: "done", result: { kind: "deny", code: "missing_global_flag_value", detail: arg } };
    }
    if (arg === "-C") chdirPaths.push(val);
    return { kind: "advance", nextIndex: index + 2 };
  }
  if (stepSingleGlobalFlag(arg, chdirPaths) === "matched") {
    return { kind: "advance", nextIndex: index + 1 };
  }
  if (arg.startsWith("-")) {
    return { kind: "done", result: { kind: "deny", code: "unrecognized_global_flag", detail: arg } };
  }
  const repoPath = joinPosixPaths(chdirPaths);
  return {
    kind: "done",
    result: {
      kind: "subcommand",
      subcommand: arg,
      subcommandIndex: index,
      globalArgs: args.slice(0, index),
      subcommandArgs: args.slice(index + 1),
      chdirPaths,
      ...(repoPath !== undefined ? { repoPath } : {}),
    },
  };
}

/**
 * Parses leading Git global options strictly:
 * - Rejects behavior-changing/dangerous env vars explicitly in `guard` mode
 * - Allows only narrow whitelisted `-c (key, value)` pairs in `guard` mode
 * - Rejects `--config-env`, `--exec-path`, `--git-dir`, `--work-tree`, `--bare` and any unknown leading flag
 */
export function parseGitGlobalArgs(
  args: readonly string[],
  env?: EnvRecord,
  trustedGhPaths?: readonly string[],
): GitGlobalParseResult {
  const deniedEnv = findDisallowedGitEnvVars(env, "guard");
  if (deniedEnv[0] !== undefined) {
    return { kind: "deny", code: "disallowed_env_var", detail: deniedEnv[0] };
  }
  const chdirPaths: string[] = [];
  for (let i = 0; i < args.length; ) {
    const arg = args[i];
    if (arg === undefined) break;
    const outcome = stepLeadingGlobalToken({
      args,
      index: i,
      arg,
      chdirPaths,
      ...(trustedGhPaths !== undefined ? { trustedGhPaths } : {}),
    });
    if (outcome.kind === "done") return outcome.result;
    i = outcome.nextIndex;
  }
  return { kind: "no_subcommand", globalArgs: args };
}

/**
 * Removes the temporary `core.hooksPath` entry injected by git push wrapper
 * from `GIT_CONFIG_PARAMETERS`.
 */
export function stripInjectedHooksPathParam(
  rawParams: string | undefined,
  injectedHooksDir: string,
): string | undefined {
  if (rawParams === undefined || rawParams.length === 0) return undefined;
  const token = `'core.hooksPath'='${injectedHooksDir.replaceAll("'", "'\\''")}'`;
  let cleaned = rawParams;
  if (cleaned === token) cleaned = "";
  else if (cleaned.endsWith(` ${token}`)) cleaned = cleaned.slice(0, -(token.length + 1));
  else if (cleaned.startsWith(`${token} `)) cleaned = cleaned.slice(token.length + 1);
  else cleaned = cleaned.replace(` ${token} `, " ");
  const trimmed = cleaned.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}
