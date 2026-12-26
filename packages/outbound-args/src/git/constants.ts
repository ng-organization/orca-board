import { GENERATED_GIT_SUBCOMMAND_OPTIONS } from "./generated-options.ts";

/**
 * Allowed Git global options that consume a separate value token.
 * Note: `-c`, `--config-env`, `--git-dir`, and `--work-tree` are intentionally
 * excluded and rejected fail-closed as `disallowed_global_flag`.
 */
export const GIT_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "-C",
  "--namespace",
  "--super-prefix",
  "--attr-source",
]);

/**
 * Allowed Git global options accepted in `--flag=<value>` form.
 */
export const GIT_GLOBAL_EQUALS_FLAGS: ReadonlySet<string> = new Set([
  "--namespace",
  "--super-prefix",
  "--attr-source",
  "--list-cmds",
]);

/**
 * Allowed boolean Git global options taking no argument.
 * Note: `--bare` is intentionally excluded and rejected fail-closed.
 */
export const GIT_GLOBAL_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "-p",
  "--paginate",
  "-P",
  "--no-pager",
  "--no-replace-objects",
  "--no-lazy-fetch",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--no-advice",
]);

/**
 * Allowed Git global options that print metadata/help and exit immediately
 * without running any subcommand. Note: `--exec-path` is intentionally excluded.
 */
export const GIT_GLOBAL_EXIT_FLAGS: ReadonlySet<string> = new Set([
  "-v",
  "--version",
  "-h",
  "--help",
  "--html-path",
  "--man-path",
  "--info-path",
]);

/**
 * Explicitly disallowed Git global flags that override configuration, repository
 * location, bare mode, or executable search path.
 */
export const GIT_DISALLOWED_GLOBAL_FLAGS: ReadonlySet<string> = new Set([
  "-c",
  "--config-env",
  "--exec-path",
  "--git-dir",
  "--work-tree",
  "--bare",
]);

/**
 * Safe read-only flags accepted on the pure-bash `rev-parse` fast path (no
 * subcommand is ever fast-pathed by name alone; every token is verified).
 */
export const GIT_FAST_PATH_REV_PARSE_FLAGS: ReadonlySet<string> = new Set([
  "--is-inside-work-tree",
  "--is-inside-git-dir",
  "--is-bare-repository",
  "--is-shallow-repository",
  "--show-toplevel",
  "--show-prefix",
  "--show-cdup",
  "--git-dir",
  "--git-common-dir",
  "--absolute-git-dir",
  "--abbrev-ref",
  "--symbolic-full-name",
  "--verify",
  "--short",
  "--quiet",
  "-q",
]);

/**
 * Low-level remote-writing, transport-helper, or external-command-executing Git
 * subcommands denied outright.
 */
export const GIT_REMOTE_WRITE_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "send-pack",
  "merge-index",
  "http-push",
  "fetch-pack",
  "upload-pack",
  "upload-archive",
  "receive-pack",
  "remote-http",
  "remote-https",
  "remote-ftp",
  "remote-ftps",
  "remote-ext",
  "remote-fd",
  "remote-curl",
  "for-each-repo",
  "difftool",
  "difftool--helper",
  "mergetool",
  "filter-branch",
  "instaweb",
  "send-email",
  "request-pull",
  "http-backend",
  "http-fetch",
  "daemon",
  "shell",
  "cvsimport",
  "cvsexportcommit",
  "cvsserver",
  "p4",
  "svn",
  "archimport",
  "quiltimport",
  "citool",
  "gitk",
  "web--browse",
  "credential",
  "credential-cache",
  "credential-cache--daemon",
  "credential-store",
  "submodule--helper",
  "lfs",
  "subtree",
]);

/**
 * Deprecated built-ins (`git --list-cmds=deprecated`): not usable as plain commands.
 */
const GIT_DEPRECATED_SUBCOMMANDS: ReadonlySet<string> = new Set(["pack-redundant", "whatchanged"]);

/**
 * Allowed built-in Git subcommands whose arguments are validated fail-closed
 * against the mechanically generated option table (`GENERATED_GIT_SUBCOMMAND_OPTIONS`).
 *
 * Boundary note (kept aligned with `docs/push-guard.md`):
 * - CLI global config/repo overrides (`-c`, `--config-env`, `--exec-path`,
 *   `--git-dir`, `--work-tree`, `--bare`) are denied outright.
 * - Non-whitelisted environment variables (`GIT_CONFIG*`, `GIT_DIR`,
 *   `GIT_COMMON_DIR`, `GIT_WORK_TREE`, `GIT_SSH*`, `GIT_PAGER`, unsafe
 *   `GIT_EDITOR`, etc.) are explicitly rejected or stripped before invoking
 *   real `git` in `guard` mode.
 * - On the owner's local account, invoking `/usr/bin/git` directly by absolute
 *   path or pre-existing malicious entries inside `.git/config` remain outside
 *   the PATH shim's boundary.
 */
export const GIT_ALLOWED_SUBCOMMANDS: ReadonlySet<string> = new Set(
  Object.keys(GENERATED_GIT_SUBCOMMAND_OPTIONS).filter((name) => !GIT_DEPRECATED_SUBCOMMANDS.has(name)),
);

export const GIT_SAFE_SUBMODULE_ACTIONS: ReadonlySet<string> = new Set([
  "status",
  "summary",
  "init",
  "deinit",
  "sync",
  "absorbgitdirs",
]);

export const GIT_DISALLOWED_BISECT_ACTIONS: ReadonlySet<string> = new Set([
  "run",
  "view",
  "visualize",
]);

export const GIT_BUILTIN_MERGE_STRATEGIES: ReadonlySet<string> = new Set([
  "ort",
  "recursive",
  "resolve",
  "octopus",
  "ours",
  "subtree",
]);

export const GIT_STRATEGY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "merge",
  "pull",
  "rebase",
  "cherry-pick",
  "revert",
]);

export const GIT_SHORT_STRATEGY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "merge",
  "pull",
  "rebase",
]);

export const GIT_PUSH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--repo",
  "--push-option",
  "--recurse-submodules",
]);

export const GIT_PUSH_DISALLOWED_LONG_FLAGS: ReadonlySet<string> = new Set([
  "--receive-pack",
  "--no-receive-pack",
  "--exec",
  "--no-exec",
]);

export const GIT_PUSH_BOOLEAN_LONG_FLAGS: ReadonlySet<string> = new Set([
  "--verbose",
  "--no-verbose",
  "--quiet",
  "--no-quiet",
  "--all",
  "--no-all",
  "--branches",
  "--no-branches",
  "--mirror",
  "--no-mirror",
  "--delete",
  "--no-delete",
  "--tags",
  "--no-tags",
  "--dry-run",
  "--no-dry-run",
  "--porcelain",
  "--no-porcelain",
  "--force",
  "--no-force",
  "--force-with-lease",
  "--no-force-with-lease",
  "--force-if-includes",
  "--no-force-if-includes",
  "--set-upstream",
  "--no-set-upstream",
  "--progress",
  "--no-progress",
  "--prune",
  "--no-prune",
  "--verify",
  "--no-verify",
  "--follow-tags",
  "--no-follow-tags",
  "--signed",
  "--no-signed",
  "--atomic",
  "--no-atomic",
  "--thin",
  "--no-thin",
  "--ipv4",
  "--no-ipv4",
  "--ipv6",
  "--no-ipv6",
  "--no-recurse-submodules",
  "--no-push-option",
  "--no-repo",
]);
