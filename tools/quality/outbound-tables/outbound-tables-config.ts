export const ALLOWED_GIT_SUBCOMMANDS: readonly string[] = [
  "add", "am", "annotate", "apply", "archive", "bisect", "blame", "branch",
  "bugreport", "bundle", "cat-file", "check-attr", "check-ignore", "check-mailmap",
  "check-ref-format", "checkout", "checkout-index", "cherry", "cherry-pick",
  "clean", "clone", "column", "commit", "commit-graph", "commit-tree", "config",
  "count-objects", "describe", "diagnose", "diff", "diff-files", "diff-index",
  "diff-tree", "fast-export", "fast-import", "fetch", "fmt-merge-msg",
  "for-each-ref", "format-patch", "fsck", "fsck-objects", "gc", "grep",
  "hash-object", "help", "index-pack", "init", "init-db", "interpret-trailers",
  "log", "ls-files", "ls-remote", "ls-tree", "mailinfo", "mailsplit",
  "maintenance", "merge", "merge-base", "merge-file", "merge-index", "merge-tree",
  "mktag", "mktree", "multi-pack-index", "mv", "name-rev", "notes",
  "pack-objects", "pack-redundant", "pack-refs", "patch-id", "prune",
  "prune-packed", "pull", "range-diff", "read-tree", "rebase", "reflog",
  "remote", "repack", "replace", "rerere", "reset", "restore", "rev-list",
  "rev-parse", "revert", "rm", "shortlog", "show", "show-branch", "show-index",
  "show-ref", "sparse-checkout", "stage", "stash", "status", "stripspace",
  "submodule", "switch", "symbolic-ref", "tag", "unpack-file", "unpack-objects",
  "update-index", "update-ref", "update-server-info", "var", "verify-commit",
  "verify-pack", "verify-tag", "version", "whatchanged", "worktree", "write-tree",
];

export const GLOBAL_DISALLOWED_GIT_LONG: ReadonlySet<string> = new Set([
  "--exec", "--no-exec",
  "--extcmd", "--no-extcmd",
  "--ext-diff",
  "--open-files-in-pager", "--no-open-files-in-pager",
  "--receive-pack", "--no-receive-pack",
  "--textconv",
  "--tool", "--no-tool",
  "--upload-pack", "--no-upload-pack",
]);

export const DISALLOWED_GIT_LONG_BY_CMD: Readonly<Record<string, readonly string[]>> = {
  clone: ["--config", "--no-config", "--template", "--no-template"],
  init: ["--template", "--no-template"],
  "init-db": ["--template", "--no-template"],
};

export const DISALLOWED_GIT_SHORT_BY_CMD: Readonly<Record<string, readonly string[]>> = {
  clone: ["c", "u"],
  grep: ["O"],
  rebase: ["x"],
};

export const DIFF_CAPABLE_CMDS: ReadonlySet<string> = new Set([
  "diff", "diff-files", "diff-index", "diff-tree", "format-patch",
  "log", "range-diff", "reflog", "shortlog", "show", "whatchanged",
]);

export const REV_WALK_CMDS: ReadonlySet<string> = new Set([
  "blame", "format-patch", "log", "reflog", "rev-list", "shortlog", "show", "whatchanged",
]);

export const SHARED_REV_BOOL_LONG: readonly string[] = [
  "--abbrev-commit", "--all", "--all-match", "--ancestry-path", "--author-date-order",
  "--basic-regexp", "--boundary", "--branches", "--cherry", "--cherry-mark",
  "--cherry-pick", "--children", "--count", "--date-order", "--dense",
  "--early-output", "--extended-regexp", "--first-parent", "--fixed-strings",
  "--follow", "--full-diff", "--full-history", "--graph", "--ignore-missing",
  "--left-only", "--left-right", "--merges", "--min-parents", "--no-abbrev-commit",
  "--no-decorate", "--no-ext-diff", "--no-merges", "--no-min-parents", "--no-max-parents",
  "--no-notes", "--no-patch", "--no-renames", "--no-standard-notes", "--no-textconv", "--no-walk",
  "--not", "--notes", "--objects", "--objects-edge", "--objects-edge-aggressive",
  "--oneline", "--parents", "--patch", "--perl-regexp", "--quiet", "--raw",
  "--regexp-ignore-case", "--remotes", "--remove-empty", "--reverse", "--right-only",
  "--show-linear-break", "--show-pulls", "--show-signature", "--simplify-by-decoration",
  "--simplify-merges", "--sparse", "--stat", "--stdin", "--tags", "--topo-order",
  "--verify-signatures",
];

export const SHARED_REV_VAL_LONG: readonly string[] = [
  "--abbrev", "--after", "--author", "--before", "--branches", "--committer",
  "--date", "--decorate", "--diff-filter", "--encoding", "--exclude", "--expand-tabs",
  "--filter", "--format", "--glob", "--grep", "--grep-reflog", "--invert-grep",
  "--max-count", "--max-parents", "--min-parents", "--missing", "--notes",
  "--pretty", "--remotes", "--since", "--skip", "--tags", "--tformat", "--until",
];

export const SHARED_REV_BOOL_SHORT: readonly string[] = [
  "i", "E", "F", "P", "p", "q", "s", "u", "v", "z", "m", "c", "g", "h",
];
export const SHARED_REV_VAL_SHORT: readonly string[] = [
  "n", "S", "G", "L", "U", "C", "M", "B", "O", "X", "l", "w",
];

export interface ExtraSubcmdFlagOverride {
  readonly bl?: readonly string[];
  readonly vl?: readonly string[];
  readonly bs?: readonly string[];
  readonly vs?: readonly string[];
}

export const EXTRA_SUBCMD_FLAGS: Readonly<Record<string, ExtraSubcmdFlagOverride>> = {
  "rev-parse": {
    bl: [
      "--absolute-git-dir", "--all", "--branches", "--default", "--end-of-options",
      "--flags", "--git-common-dir", "--git-dir", "--is-bare-repository",
      "--is-inside-git-dir", "--is-inside-work-tree", "--is-shallow-repository",
      "--local-env-vars", "--no-flags", "--no-revs", "--parseopt", "--quiet",
      "--remotes", "--revs-only", "--short", "--show-cdup", "--show-object-format",
      "--show-prefix", "--show-ref-format", "--show-superproject-working-tree",
      "--show-toplevel", "--sq", "--sq-quote", "--symbolic", "--symbolic-full-name",
      "--tags", "--verify",
    ],
    vl: [
      "--abbrev-ref", "--after", "--before", "--branches", "--default",
      "--disambiguate", "--exclude", "--git-path", "--glob", "--path-format",
      "--prefix", "--remotes", "--resolve-git-dir", "--short", "--since",
      "--tags", "--until",
    ],
    bs: ["q", "v", "h"],
    vs: [],
  },
  diff: {
    bl: ["--cached", "--staged", "--merge-base", "--no-index", "--quiet", "--exit-code", "--check", "--stat", "--numstat", "--shortstat", "--summary", "--name-only", "--name-status", "--raw", "--patch", "--no-patch", "--binary", "--color", "--no-color", "--word-diff", "--compact-summary", "--ignore-all-space", "--ignore-space-change", "--ignore-space-at-eol", "--ignore-blank-lines", "--no-ext-diff", "--no-textconv", "--no-renames", "--find-renames", "--find-copies", "--histogram", "--minimal", "--patience", "--no-prefix", "--src-prefix", "--dst-prefix"],
    vl: ["--unified", "--color", "--color-moved", "--diff-filter", "--find-renames", "--find-copies", "--stat", "--word-diff", "--word-diff-regex", "--abbrev", "--inter-hunk-context", "--output", "--relative", "--src-prefix", "--dst-prefix", "--submodule", "--dirstat", "--ws-error-highlight", "--anchored", "--diff-algorithm", "--line-prefix", "--ignore-submodules"],
    bs: ["p", "u", "s", "z", "q", "w", "b", "R", "W", "M", "C", "B", "h"],
    vs: ["U", "S", "G", "L", "O", "X", "l"],
  },
  stash: {
    bl: ["--all", "--include-untracked", "--index", "--keep-index", "--no-keep-index", "--no-include-untracked", "--only-untracked", "--patch", "--quiet", "--staged", "--stat", "--verbose"],
    vl: ["--message", "--pathspec-from-file"],
    bs: ["a", "k", "p", "q", "S", "u", "v", "h"],
    vs: ["m"],
  },
  remote: {
    bl: ["--verbose", "--mirror", "--tags", "--no-tags", "--dry-run", "--prune", "--all", "--add", "--delete", "--push"],
    vl: ["--track", "--master", "--mirror"],
    bs: ["v", "f", "n", "h"],
    vs: ["t", "m"],
  },
  worktree: {
    bl: ["--force", "--detach", "--checkout", "--no-checkout", "--guess-remote", "--no-guess-remote", "--track", "--no-track", "--lock", "--porcelain", "--quiet", "--verbose", "--dry-run", "--expire", "--relative-paths"],
    vl: ["--reason", "--orphan", "--expire"],
    bs: ["f", "d", "q", "v", "n", "z", "h"],
    vs: ["b", "B"],
  },
  submodule: {
    bl: ["--quiet", "--cached", "--recursive", "--all", "--force"],
    vl: [],
    bs: ["q", "f", "h"],
    vs: [],
  },
  bisect: {
    bl: ["--no-checkout", "--first-parent", "--term-good", "--term-bad"],
    vl: ["--term-new", "--term-old", "--term-good", "--term-bad"],
    bs: ["h"],
    vs: [],
  },
};

// repoPosMode: 0 = no positional repo, 1 = positional repo slug at index 0, 2 = positional resource URL overrides GH_REPO
export type GhRepoPosMode = 0 | 1 | 2;

export const GH_READ_SUBCOMMANDS: ReadonlyArray<readonly [string, string, GhRepoPosMode]> = [
  ["auth", "login", 0], ["auth", "logout", 0], ["auth", "refresh", 0],
  ["auth", "setup-git", 0], ["auth", "status", 0], ["auth", "switch", 0], ["auth", "token", 0],
  ["cache", "list", 0],
  ["config", "get", 0], ["config", "list", 0],
  ["gist", "clone", 0], ["gist", "list", 0], ["gist", "view", 0],
  ["issue", "list", 0], ["issue", "status", 0], ["issue", "view", 2],
  ["label", "list", 0],
  ["pr", "checkout", 2], ["pr", "checks", 2], ["pr", "diff", 2],
  ["pr", "list", 0], ["pr", "status", 0], ["pr", "view", 2],
  ["project", "list", 0], ["project", "view", 0],
  ["release", "download", 0], ["release", "list", 0], ["release", "verify", 0],
  ["release", "verify-asset", 0], ["release", "view", 0],
  ["repo", "clone", 1], ["repo", "list", 0], ["repo", "view", 1],
  ["ruleset", "list", 0], ["ruleset", "view", 0],
  ["run", "download", 0], ["run", "list", 0], ["run", "view", 0], ["run", "watch", 0],
  ["search", "code", 0], ["search", "commits", 0], ["search", "issues", 0],
  ["search", "prs", 0], ["search", "repos", 0],
  ["workflow", "list", 0], ["workflow", "view", 0],
];

// Supplemental flags present in newer gh CLI releases (e.g. GitHub Actions runner)
export const EXTRA_GH_READ_FLAGS: Readonly<Record<string, ExtraSubcmdFlagOverride>> = {
  "auth:logout": { bl: ["--no-revoke"] },
};

// Remote write subcommands that carry no free-form outbound text (verified
// against real `gh <group> <action> --help`). All entries are single-repo
// operations protected by `-R/--repo` and positional URL checks.
export const GH_NO_TEXT_WRITE_SUBCOMMANDS: ReadonlyArray<readonly [string, string, GhRepoPosMode]> = [
  ["cache", "delete", 0],
  ["issue", "delete", 2],
  ["issue", "lock", 2],
  ["issue", "pin", 2],
  ["issue", "unlock", 2],
  ["issue", "unpin", 2],
  ["label", "delete", 0],
  ["pr", "lock", 2],
  ["pr", "ready", 2],
  ["pr", "unlock", 2],
  ["pr", "update-branch", 2],
  ["release", "delete", 0],
  ["release", "delete-asset", 0],
  ["run", "cancel", 0],
  ["run", "delete", 0],
  ["run", "rerun", 0],
  ["workflow", "disable", 0],
  ["workflow", "enable", 0],
];

export const EXTRA_GH_NO_TEXT_WRITE_FLAGS: Readonly<Record<string, ExtraSubcmdFlagOverride>> = {};
