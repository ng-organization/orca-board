import { XDG_CONFIG_HOME_ENV, XDG_DATA_HOME_ENV } from "@orca-board/host-runtime";
import type { EnvRecord } from "./argv.ts";

/**
 * Single-source environment whitelist for `guard` mode when invoking real `git`
 * (alias lookup, remote URL lookup, pre-push extraction, push, and passthrough).
 *
 * Every entry exists for a concrete developer workflow reason (system paths,
 * terminal/locale, SSH agent, GPG/SSH signing, validated interactive editor,
 * commit identity, HTTPS proxy/CA).
 */
export const GIT_GUARD_ENV_WHITELIST: ReadonlySet<string> = new Set([
  // System & process essentials (locate ~/.gitconfig, ~/.ssh, ~/.gnupg, helpers, temp files)
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  XDG_CONFIG_HOME_ENV,
  XDG_DATA_HOME_ENV,
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",

  // Terminal & locale (display, colors, UTF-8 commit messages, timestamps)
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "CLICOLOR",
  "CLICOLOR_FORCE",
  "COLUMNS",
  "LINES",
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "LC_COLLATE",
  "LC_TIME",
  "TZ",

  // SSH transport & agent (never SSH_ASKPASS / GIT_SSH / GIT_SSH_COMMAND)
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "SSH_CONNECTION",
  "SSH_TTY",

  // GPG & SSH commit/tag signing (pinentry & desktop keyring sockets)
  "GNUPGHOME",
  "GPG_TTY",
  "GPG_AGENT_INFO",
  "DBUS_SESSION_BUS_ADDRESS",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XAUTHORITY",

  // Interactive commit/rebase editor (guard mode only; validated against command injection)
  "EDITOR",
  "VISUAL",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",

  // Author & committer identity
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_AUTHOR_DATE",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_COMMITTER_DATE",

  // Non-interactive terminal prompt toggle (exact "0" or "1" only)
  "GIT_TERMINAL_PROMPT",

  // HTTPS proxy & TLS CA bundle (never GIT_SSL_NO_VERIFY)
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
]);

/**
 * Fast-path passthrough variables kept so downstream hooks or nested shim calls
 * preserve role restrictions, local-only push markers, and conversation roots.
 */
const FAST_PATH_PASSTHROUGH_ENV_KEYS: readonly string[] = [
  "ORCA_ROLE",
  "ORCA_ROLE_BRANCH",
  "ORCA_BOARD_PUSH_LOCAL_ONLY",
  "CLAUDE_CONFIG_DIR",
  "AGY_SWAP_HOME",
  "AGY_SWAP_GEMINI_DIR",
];

/**
 * Stricter environment whitelist used by the pure-bash fast-path shim launcher:
 * drops interactive editor, shell, and desktop keyring socket variables, while
 * preserving role/local-only markers and conversation directory pointers.
 */
export const GIT_AI_ENV_WHITELIST: ReadonlySet<string> = new Set([
  ...[...GIT_GUARD_ENV_WHITELIST].filter(
    (key) =>
      key !== "EDITOR" &&
      key !== "VISUAL" &&
      key !== "GIT_EDITOR" &&
      key !== "GIT_SEQUENCE_EDITOR" &&
      key !== "GIT_TERMINAL_PROMPT" &&
      key !== "SHELL" &&
      key !== "DBUS_SESSION_BUS_ADDRESS" &&
      key !== "DISPLAY" &&
      key !== "WAYLAND_DISPLAY" &&
      key !== "XAUTHORITY",
  ),
  ...FAST_PATH_PASSTHROUGH_ENV_KEYS,
]);

/**
 * Behavior-changing / config-injecting / repo-switching environment variables
 * explicitly DENIED (never silently dropped) in `guard` mode.
 */
export const GIT_GUARD_DENIED_ENV_KEYS: ReadonlySet<string> = new Set([
  "GIT_CONFIG",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_SYSTEM",
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_SUPER_PREFIX",
  "GIT_ATTR_SOURCE",
  "GIT_TEMPLATE_DIR",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
  "GIT_PAGER",
  "GIT_EXTERNAL_DIFF",
  "GIT_PROXY_COMMAND",
  "GIT_UPLOAD_PACK",
  "GIT_RECEIVE_PACK",
  "SSH_ASKPASS",
  "LD_PRELOAD",
  "BASH_ENV",
  "ENV",
]);

/**
 * Benign hook/test-isolation vars stripped in `guard` mode (e.g. real `git`
 * automatically sets `GIT_EXEC_PATH` and `GIT_PREFIX` inside repo hooks, and
 * test harnesses set `GIT_CONFIG_GLOBAL=/dev/null` + `GIT_CONFIG_NOSYSTEM=1`).
 */
const GUARD_STRIPPED_BENIGN_GIT_VARS: ReadonlySet<string> = new Set([
  "GIT_EXEC_PATH",
  "GIT_PREFIX",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
]);

const EDITOR_ENV_KEYS: ReadonlySet<string> = new Set([
  "EDITOR",
  "VISUAL",
  "GIT_EDITOR",
  "GIT_SEQUENCE_EDITOR",
]);

const TRUSTED_EDITOR_PREFIXES: readonly string[] = [
  "",
  "/bin/",
  "/usr/bin/",
  "/usr/local/bin/", // STOPGAP(#1705)
  "/opt/homebrew/bin/", // STOPGAP(#1705)
];

/**
 * Exact positive whitelist of known interactive editors and the small set of
 * safe non-scripting flags each accepts (never `-c`, `+cmd`, `-e`, `-s`, `-S`,
 * `--eval`, `--batch`, or arbitrary scriptable tools like `sed`/`tee`).
 */
const ALLOWED_EDITOR_FLAGS_BY_NAME: Readonly<Record<string, ReadonlySet<string>>> = {
  vi: new Set(),
  vim: new Set(["-f", "--nofork"]),
  nvim: new Set(),
  nano: new Set(["-w", "--nowrap", "-t", "--tempfile"]),
  emacs: new Set(["-nw", "--no-window-system"]),
  emacsclient: new Set(["-t", "-nw", "-c", "--tty", "--create-frame"]),
  code: new Set(["-w", "--wait", "-n", "--new-window", "-r", "--reuse-window"]),
  "code-insiders": new Set(["-w", "--wait", "-n", "--new-window", "-r", "--reuse-window"]),
  cursor: new Set(["-w", "--wait", "-n", "--new-window", "-r", "--reuse-window"]),
  subl: new Set(["-w", "--wait", "-n", "--new-window"]),
  micro: new Set(),
  helix: new Set(),
  hx: new Set(),
  pico: new Set(["-w", "-t"]),
  gedit: new Set(["-w", "--wait", "-s", "--standalone"]),
  kate: new Set(["-b", "--block", "-n", "--new"]),
  zed: new Set(["-w", "--wait", "-n", "--new"]),
};

const ALLOWED_EDITOR_BIN_TO_NAME: ReadonlyMap<string, string> = new Map(
  Object.keys(ALLOWED_EDITOR_FLAGS_BY_NAME).flatMap((name) =>
    TRUSTED_EDITOR_PREFIXES.map((prefix): readonly [string, string] => [`${prefix}${name}`, name]),
  ),
);

const ALLOWED_TERMINAL_PROMPT_VALUES: ReadonlySet<string> = new Set(["0", "1"]);

const GIT_ENV_ALLOWLIST_BY_MODE: Readonly<Record<"guard", ReadonlySet<string>>> = {
  guard: GIT_GUARD_ENV_WHITELIST,
};

function hasOnlyPrintableAsciiSpaces(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

/**
 * Strict positive whitelist for editor environment variables (`EDITOR`,
 * `VISUAL`, `GIT_EDITOR`, `GIT_SEQUENCE_EDITOR`) passed by Git to `sh -c`:
 * accepts ONLY exact `:` / `true`, or an exact known interactive editor binary
 * with zero or more exact whitelisted non-scripting flags.
 */
export function isSafeEditorEnvValue(raw: string): boolean {
  if (!hasOnlyPrintableAsciiSpaces(raw)) return false;
  const tokens = raw.split(" ").filter((t) => t.length > 0);
  const first = tokens[0];
  if (first === undefined) return false;
  if (tokens.length === 1 && (first === ":" || first === "true")) return true;
  const editorName = ALLOWED_EDITOR_BIN_TO_NAME.get(first);
  if (editorName === undefined) return false;
  const allowedFlags = ALLOWED_EDITOR_FLAGS_BY_NAME[editorName];
  if (allowedFlags === undefined) return false;
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined || !allowedFlags.has(tok)) return false;
  }
  return true;
}

function isAllowedWhitelistedEnvValue(key: string, val: string): boolean {
  if (EDITOR_ENV_KEYS.has(key)) return isSafeEditorEnvValue(val);
  if (key === "GIT_TERMINAL_PROMPT") return ALLOWED_TERMINAL_PROMPT_VALUES.has(val);
  return true;
}

/**
 * Claude Code adds exactly this value to read-only commands; it only makes git stricter
 * (bare repositories nested in a directory are not auto-discovered). Compared as one whole
 * string because the same variable can also carry aliases, hook paths or credential helpers.
 */
const ALLOWED_GIT_CONFIG_PARAMETERS = "'safe.bareRepository=explicit'";

function isAllowedGitConfigParameters(key: string, val: string): boolean {
  return key === "GIT_CONFIG_PARAMETERS" && val === ALLOWED_GIT_CONFIG_PARAMETERS;
}

/**
 * Produces a clean environment for real `git`: only whitelisted variables, plus the one
 * exact `GIT_CONFIG_PARAMETERS` value above.
 */
export function sanitizeGitEnv(
  env: EnvRecord | undefined,
  mode: "guard" = "guard",
): Record<string, string> {
  const out: Record<string, string> = {};
  if (env === undefined) return out;
  const allowSet = GIT_ENV_ALLOWLIST_BY_MODE[mode];
  for (const [key, val] of Object.entries(env)) {
    if (val === undefined) continue;
    if (!allowSet.has(key) && !isAllowedGitConfigParameters(key, val)) continue;
    if (!isAllowedWhitelistedEnvValue(key, val)) continue;
    out[key] = val;
  }
  return out;
}

function isDisallowedGitEnvKey(
  key: string,
  val: string,
  allowSet: ReadonlySet<string>,
): boolean {
  if (isAllowedGitConfigParameters(key, val)) return false;
  if (
    GIT_GUARD_DENIED_ENV_KEYS.has(key) ||
    key.startsWith("GIT_CONFIG_KEY_") ||
    key.startsWith("GIT_CONFIG_VALUE_") ||
    key.startsWith("DYLD_")
  ) {
    return true;
  }
  if (EDITOR_ENV_KEYS.has(key) && !isSafeEditorEnvValue(val)) {
    return true;
  }
  if (key === "GIT_TERMINAL_PROMPT" && !ALLOWED_TERMINAL_PROMPT_VALUES.has(val)) {
    return true;
  }
  if (key.startsWith("GIT_") && !allowSet.has(key) && !GUARD_STRIPPED_BENIGN_GIT_VARS.has(key)) {
    return true;
  }
  return false;
}

/**
 * Lists disallowed environment variables that must be rejected explicitly
 * (never silently dropped) in `guard` mode.
 */
export function findDisallowedGitEnvVars(
  env: EnvRecord | undefined,
  mode: "guard" = "guard",
): readonly string[] {
  if (env === undefined) return [];
  const allowSet = GIT_ENV_ALLOWLIST_BY_MODE[mode];
  const bad: string[] = [];
  for (const [key, val] of Object.entries(env)) {
    if (val === undefined || val.length === 0) continue;
    if (isDisallowedGitEnvKey(key, val, allowSet)) bad.push(key);
  }
  return bad.sort();
}
