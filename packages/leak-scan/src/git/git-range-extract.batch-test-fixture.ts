import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deflateSync } from "node:zlib";
import { resolveNonShimGitBinary } from "./git-binary-resolve.ts";

export const FAKE_SECRETS = {
  msg: "FAKE_SECRET_MSG_1578",
  author: "FAKE_SECRET_AUTHOR_1578",
  path: "FAKE_SECRET_PATH_1578",
  renamed: "FAKE_SECRET_RENAMED_1578",
  body: "FAKE_SECRET_BODY_1578",
  tag: "FAKE_SECRET_TAG_1578",
} as const;

export const SHARED_BLOB_CONTENT = "shared-content-1578\n";
export const NEWLINE_SPACE_PATH = "dir with space/line1\nline2.txt";
export const SECRET_FILE_PATH = `docs/${FAKE_SECRETS.path}.txt`;
export const RENAMED_OLD_PATH = `${FAKE_SECRETS.renamed}.txt`;
export const RENAMED_NEW_PATH = "after-rename.txt";
export const SUBMODULE_PATH = "submod-link";
export const ANNOTATED_TAG_REF = "refs/tags/v1.0.0-ann";
export const LIGHTWEIGHT_TAG_REF = "refs/tags/v1.0.0-light";
export const PLAIN_UTF8_TEXT = Buffer.from([
  0xe7, 0xbc, 0x96, 0xe9, 0x80, 0xa0, 0xe7, 0x9a, 0x84, 0xe4, 0xb8, 0x80, 0xe5, 0x8f, 0xa5, 0xe8,
  0xaf, 0xb4, 0xe6, 0x98, 0x8e, 0xe6, 0x96, 0x87, 0xe5, 0xad, 0x97,
]).toString("utf8");
export const GARBLED_LATIN1_TEXT = Buffer.from(PLAIN_UTF8_TEXT, "utf8").toString("latin1");
const GBK_ZHONGWEN_BYTES = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]);
const GBK_MARKER_SUFFIX = " gbk-marker-1578\n";
export const GBK_DECODED_LINE = `${Buffer.from([0xe4, 0xb8, 0xad, 0xe6, 0x96, 0x87]).toString("utf8")} gbk-marker-1578`;
const DEFAULT_TEST_IDENTITY = "Test User <test@example.invalid>";
export const SECRET_AUTHOR_NAME = `Author ${FAKE_SECRETS.author}`;
export const SECRET_AUTHOR_EMAIL = "author@example.invalid";

export type FakeGitMode =
  | "batch_exit_error"
  | "batch_drop_one"
  | "batch_extra_one"
  | "batch_wrong_type"
  | "batch_missing_type"
  | "batch_truncate"
  | "batch_check_exit_error"
  | "batch_check_drop_one"
  | "batch_check_missing"
  | "diff_tree_garbage"
  | "diff_tree_misaligned"
  | "diff_tree_no_commit_id"
  | "diff_tree_drop_one"
  | "diff_tree_exit_error"
  | "diff_tree_garbage_after_commit"
  | "log_bad_fields"
  | "log_drop_one";

export interface ComplexRepoFixture {
  readonly tempDir: string;
  readonly repoDir: string;
  readonly realGitBin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly shas: {
    readonly root: string;
    readonly empty: string;
    readonly specialAndRename: string;
    readonly dupAndSubmod: string;
    readonly parentA: string;
    readonly parentB: string;
    readonly merge: string;
    readonly garbled: string;
    readonly gbk: string;
    readonly annotatedTag: string;
    readonly sharedBlob: string;
  };
  readonly setLogOutputEncoding: (encoding: string) => void;
  readonly cleanup: () => void;
}

export interface SimpleRepoFixture {
  readonly tempDir: string;
  readonly repoDir: string;
  readonly realGitBin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly shas: readonly [string, string, string];
  readonly blobShas: readonly [string, string, string];
  readonly blobSizes: readonly [number, number, number];
  readonly cleanup: () => void;
}

export interface FakeGitWrapper {
  readonly gitBin: string;
  readonly logFile: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

function makeBaseEnv(
  homeDir: string,
  timestamp: number,
  authorName = "Test User",
  authorEmail = "test@example.invalid",
): Record<string, string | undefined> {
  const stamp = `${String(timestamp)} +0000`;
  return {
    PATH: process.env["PATH"],
    HOME: homeDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_AUTHOR_DATE: stamp,
    GIT_COMMITTER_NAME: "Test User",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
    GIT_COMMITTER_DATE: stamp,
  };
}

function runGit(
  gitBin: string,
  repoDir: string,
  env: Readonly<Record<string, string | undefined>>,
  args: readonly string[],
  input?: string | Buffer,
): string {
  return execFileSync(gitBin, args, {
    cwd: repoDir,
    env,
    ...(input !== undefined ? { input } : {}),
    stdio: ["pipe", "pipe", "pipe"],
  })
    .toString("utf8")
    .trim();
}

function writeRepoFile(repoDir: string, relPath: string, content: string | Buffer): void {
  const full = join(repoDir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function writeLooseCommitObject(repoDir: string, content: Buffer): string {
  const object = Buffer.concat([Buffer.from(`commit ${String(content.length)}\0`), content]);
  const sha = createHash("sha1").update(object).digest("hex");
  const dir = join(repoDir, ".git", "objects", sha.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, sha.slice(2)), deflateSync(object));
  return sha;
}

function writeRawCommit(params: {
  readonly gitBin: string;
  readonly repoDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly tree: string;
  readonly parent: string;
  readonly timestamp: number;
  readonly message: Buffer;
  readonly encoding?: string;
}): string {
  const stamp = `${String(params.timestamp)} +0000`;
  const headerLines = [
    `tree ${params.tree}`,
    `parent ${params.parent}`,
    `author ${DEFAULT_TEST_IDENTITY} ${stamp}`,
    `committer ${DEFAULT_TEST_IDENTITY} ${stamp}`,
    ...(params.encoding !== undefined ? [`encoding ${params.encoding}`] : []),
    "",
    "",
  ];
  return writeLooseCommitObject(
    params.repoDir,
    Buffer.concat([Buffer.from(headerLines.join("\n"), "utf8"), params.message]),
  );
}

function createMergeCommit(
  gitBin: string,
  repoDir: string,
  baseEnv: Readonly<Record<string, string | undefined>>,
  dupAndSubmod: string,
): { readonly parentA: string; readonly parentB: string; readonly merge: string } {
  writeRepoFile(repoDir, "merge-only-a.txt", "only-a\n");
  writeRepoFile(repoDir, "merge-shared.txt", "from-a\n");
  runGit(gitBin, repoDir, makeBaseEnv(repoDir, 1700000500), ["add", "merge-only-a.txt", "merge-shared.txt"]);
  runGit(gitBin, repoDir, makeBaseEnv(repoDir, 1700000500), ["commit", "-q", "-m", "parent a commit"]);
  const parentA = runGit(gitBin, repoDir, baseEnv, ["rev-parse", "HEAD"]);

  runGit(gitBin, repoDir, baseEnv, ["checkout", "-q", "-b", "side", dupAndSubmod]);
  writeRepoFile(repoDir, "merge-only-b.txt", "only-b\n");
  writeRepoFile(repoDir, "merge-shared.txt", "from-b\n");
  runGit(gitBin, repoDir, makeBaseEnv(repoDir, 1700000600), ["add", "merge-only-b.txt", "merge-shared.txt"]);
  runGit(gitBin, repoDir, makeBaseEnv(repoDir, 1700000600), ["commit", "-q", "-m", "parent b commit"]);
  const parentB = runGit(gitBin, repoDir, baseEnv, ["rev-parse", "HEAD"]);

  runGit(gitBin, repoDir, baseEnv, ["checkout", "-q", "main"]);
  try {
    execFileSync(gitBin, ["merge", "--no-commit", "--no-ff", "side"], {
      cwd: repoDir,
      env: makeBaseEnv(repoDir, 1700000700),
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch (err: unknown) {
    if (err === null || typeof err !== "object" || !("status" in err) || err.status !== 1) {
      throw err;
    }
  }
  writeRepoFile(repoDir, "merge-shared.txt", "from-merged\n");
  runGit(gitBin, repoDir, makeBaseEnv(repoDir, 1700000700), ["add", "merge-shared.txt"]);
  runGit(gitBin, repoDir, makeBaseEnv(repoDir, 1700000700), ["commit", "-q", "-m", "merge two parents"]);
  const merge = runGit(gitBin, repoDir, baseEnv, ["rev-parse", "HEAD"]);
  return { parentA, parentB, merge };
}

function createEncodedTailCommits(params: {
  readonly gitBin: string;
  readonly repoDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly mergeSha: string;
}): { readonly garbled: string; readonly gbk: string; readonly annotatedTag: string } {
  const tree = runGit(params.gitBin, params.repoDir, params.env, ["rev-parse", `${params.mergeSha}^{tree}`]);
  const garbled = writeRawCommit({
    gitBin: params.gitBin,
    repoDir: params.repoDir,
    env: params.env,
    tree,
    parent: params.mergeSha,
    timestamp: 1700000800,
    message: Buffer.from(GARBLED_LATIN1_TEXT, "utf8"),
  });
  const gbk = writeRawCommit({
    gitBin: params.gitBin,
    repoDir: params.repoDir,
    env: params.env,
    tree,
    parent: garbled,
    timestamp: 1700000900,
    message: Buffer.concat([GBK_ZHONGWEN_BYTES, Buffer.from(GBK_MARKER_SUFFIX, "utf8")]),
    encoding: "GBK",
  });
  runGit(params.gitBin, params.repoDir, params.env, ["update-ref", "refs/heads/main", gbk]);
  runGit(params.gitBin, params.repoDir, makeBaseEnv(params.repoDir, 1700001000), [
    "tag",
    "-a",
    "v1.0.0-ann",
    gbk,
    "-m",
    `release ${FAKE_SECRETS.tag}`,
  ]);
  const annotatedTag = runGit(params.gitBin, params.repoDir, params.env, ["rev-parse", ANNOTATED_TAG_REF]);
  runGit(params.gitBin, params.repoDir, params.env, ["tag", "v1.0.0-light", gbk]);
  return { garbled, gbk, annotatedTag };
}

export function createComplexRepoFixture(): ComplexRepoFixture {
  const tempDir = mkdtempSync(join(tmpdir(), "orca-batch-1578-complex-"));
  const repoDir = join(tempDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const realGitBin = resolveNonShimGitBinary("git", process.env);
  const env = makeBaseEnv(repoDir, 1700000100);

  runGit(realGitBin, repoDir, env, ["init", "-q", "-b", "main"]);
  runGit(realGitBin, repoDir, env, ["config", "i18n.logOutputEncoding", "ISO-8859-1"]);

  writeRepoFile(repoDir, "root.txt", SHARED_BLOB_CONTENT);
  writeRepoFile(repoDir, RENAMED_OLD_PATH, "will-rename\n");
  runGit(realGitBin, repoDir, env, ["add", "--all"]);
  runGit(realGitBin, repoDir, env, ["commit", "-q", "-m", "root commit 1578"]);
  const root = runGit(realGitBin, repoDir, env, ["rev-parse", "HEAD"]);
  const sharedBlob = runGit(realGitBin, repoDir, env, ["rev-parse", "HEAD:root.txt"]);

  runGit(realGitBin, repoDir, makeBaseEnv(repoDir, 1700000200), ["commit", "-q", "--allow-empty", "-m", "empty commit 1578"]);
  const empty = runGit(realGitBin, repoDir, env, ["rev-parse", "HEAD"]);

  runGit(realGitBin, repoDir, env, ["mv", RENAMED_OLD_PATH, RENAMED_NEW_PATH]);
  writeRepoFile(repoDir, NEWLINE_SPACE_PATH, "newline-space-body\n");
  writeRepoFile(repoDir, SECRET_FILE_PATH, `${FAKE_SECRETS.body}\n`);
  writeRepoFile(repoDir, "dup-a.txt", SHARED_BLOB_CONTENT);
  const secretEnv = makeBaseEnv(repoDir, 1700000300, SECRET_AUTHOR_NAME, SECRET_AUTHOR_EMAIL);
  runGit(realGitBin, repoDir, secretEnv, ["add", "--all"]);
  runGit(realGitBin, repoDir, secretEnv, ["commit", "-q", "-m", `rename and secrets ${FAKE_SECRETS.msg}`]);
  const specialAndRename = runGit(realGitBin, repoDir, env, ["rev-parse", "HEAD"]);

  writeRepoFile(repoDir, "dup-b.txt", SHARED_BLOB_CONTENT);
  runGit(realGitBin, repoDir, env, ["add", "dup-b.txt"]);
  runGit(realGitBin, repoDir, env, ["update-index", "--add", "--cacheinfo", `160000,${root},${SUBMODULE_PATH}`]);
  runGit(realGitBin, repoDir, makeBaseEnv(repoDir, 1700000400), ["commit", "-q", "-m", "add duplicate blob and submodule"]);
  const dupAndSubmod = runGit(realGitBin, repoDir, env, ["rev-parse", "HEAD"]);

  const { parentA, parentB, merge } = createMergeCommit(realGitBin, repoDir, env, dupAndSubmod);
  const { garbled, gbk, annotatedTag } = createEncodedTailCommits({
    gitBin: realGitBin,
    repoDir,
    env,
    mergeSha: merge,
  });

  return {
    tempDir,
    repoDir,
    realGitBin,
    env: { PATH: process.env["PATH"], HOME: repoDir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    shas: { root, empty, specialAndRename, dupAndSubmod, parentA, parentB, merge, garbled, gbk, annotatedTag, sharedBlob },
    setLogOutputEncoding: (encoding: string): void => {
      runGit(realGitBin, repoDir, env, ["config", "i18n.logOutputEncoding", encoding]);
    },
    cleanup: (): void => {
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

export function createSimpleRepoFixture(): SimpleRepoFixture {
  const tempDir = mkdtempSync(join(tmpdir(), "orca-batch-1578-simple-"));
  const repoDir = join(tempDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  const realGitBin = resolveNonShimGitBinary("git", process.env);
  const baseEnv = makeBaseEnv(repoDir, 1700000000);
  runGit(realGitBin, repoDir, baseEnv, ["init", "-q", "-b", "main"]);

  const specs = [
    { path: "a.txt", body: "alpha-1111\n", message: "first commit", stamp: 1700000001 },
    { path: "b.txt", body: "beta-22222222222222222222\n", message: "second commit", stamp: 1700000002 },
    { path: "c.txt", body: "alpha-1111\n", message: "third commit dup", stamp: 1700000003 },
  ] as const;

  const commitShas: string[] = [];
  const blobShas: string[] = [];
  const blobSizes: number[] = [];
  for (const spec of specs) {
    writeRepoFile(repoDir, spec.path, spec.body);
    const stepEnv = makeBaseEnv(repoDir, spec.stamp);
    runGit(realGitBin, repoDir, stepEnv, ["add", spec.path]);
    runGit(realGitBin, repoDir, stepEnv, ["commit", "-q", "-m", spec.message]);
    commitShas.push(runGit(realGitBin, repoDir, baseEnv, ["rev-parse", "HEAD"]));
    blobShas.push(runGit(realGitBin, repoDir, baseEnv, ["rev-parse", `HEAD:${spec.path}`]));
    blobSizes.push(Buffer.byteLength(spec.body, "utf8"));
  }

  return {
    tempDir,
    repoDir,
    realGitBin,
    env: { PATH: process.env["PATH"], HOME: repoDir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    shas: [commitShas[0] ?? "", commitShas[1] ?? "", commitShas[2] ?? ""],
    blobShas: [blobShas[0] ?? "", blobShas[1] ?? "", blobShas[2] ?? ""],
    blobSizes: [blobSizes[0] ?? 0, blobSizes[1] ?? 0, blobSizes[2] ?? 0],
    cleanup: (): void => {
      rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

export function deleteLooseObject(repoDir: string, sha: string): void {
  unlinkSync(join(repoDir, ".git", "objects", sha.slice(0, 2), sha.slice(2)));
}

export function writeFakeSecretsGitleaksConfig(tempDir: string): string {
  const configPath = join(tempDir, "fake-1578-gitleaks.toml");
  const patterns = Object.entries(FAKE_SECRETS).map(([key, value]) =>
    [
      "[[rules]]",
      `id = "fake-1578-${key}"`,
      `regex = '''${value}'''`,
      "",
    ].join("\n"),
  );
  writeFileSync(configPath, patterns.join("\n"), "utf8");
  return configPath;
}

export function writeEmptyPrivateConfig(tempDir: string): string {
  const configPath = join(tempDir, "empty-private.toml");
  writeFileSync(configPath, "", "utf8");
  return configPath;
}

function buildFakeGitScriptBody(): string {
  return [
    "#!/bin/sh",
    "set -eu",
    'printf "%s\\n" "$*" >> "$TEST_FAKE_GIT_LOG"',
    'has_arg() {',
    '  needle="$1"',
    "  shift",
    '  for a in "$@"; do',
    '    if [ "$a" = "$needle" ]; then return 0; fi',
    "  done",
    "  return 1",
    "}",
    'in_file="$TEST_FAKE_GIT_TMP/stdin.tmp"',
    'out_file="$TEST_FAKE_GIT_TMP/stdout.tmp"',
    'if has_arg "cat-file" "$@" && has_arg "--batch" "$@"; then',
    '  cat > "$in_file"',
    '  line_count=$(wc -l < "$in_file")',
    '  case "$TEST_FAKE_GIT_MODE" in',
    '    batch_exit_error)',
    '      head -n 1 "$in_file" | "$TEST_REAL_GIT" "$@" || true',
    "      exit 3 ;;",
    '    batch_drop_one)',
    '      if [ "$line_count" -gt 1 ]; then',
    '        head -n "$((line_count - 1))" "$in_file" | "$TEST_REAL_GIT" "$@"',
    "        exit $?",
    "      fi ;;",
    '    batch_extra_one)',
    '      if [ "$line_count" -gt 0 ]; then',
    '        { cat "$in_file"; tail -n 1 "$in_file"; } | "$TEST_REAL_GIT" "$@"',
    "        exit $?",
    "      fi ;;",
    '    batch_wrong_type)',
    '      first_sha=$(head -n 1 "$in_file")',
    '      printf "%s tag 3\\nabc\\n" "$first_sha"',
    "      exit 0 ;;",
    '    batch_missing_type)',
    '      if [ "$line_count" -gt 0 ]; then',
    '        { head -n "$((line_count - 1))" "$in_file"; printf "%040d\\n" 0; } | "$TEST_REAL_GIT" "$@"',
    "        exit $?",
    "      fi ;;",
    '    batch_truncate)',
    '      "$TEST_REAL_GIT" "$@" < "$in_file" > "$out_file"',
    '      total=$(wc -c < "$out_file")',
    '      if [ "$total" -gt 4 ]; then',
    '        head -c "$((total - 4))" "$out_file"',
    "      fi",
    "      exit 0 ;;",
    "  esac",
    '  exec "$TEST_REAL_GIT" "$@" < "$in_file"',
    "fi",
    'if has_arg "cat-file" "$@" && has_arg "--batch-check" "$@"; then',
    '  cat > "$in_file"',
    '  line_count=$(wc -l < "$in_file")',
    '  case "$TEST_FAKE_GIT_MODE" in',
    '    batch_check_exit_error)',
    "      exit 3 ;;",
    '    batch_check_drop_one)',
    '      if [ "$line_count" -gt 1 ]; then',
    '        head -n "$((line_count - 1))" "$in_file" | "$TEST_REAL_GIT" "$@"',
    "        exit $?",
    "      fi ;;",
    '    batch_check_missing)',
    '      if [ "$line_count" -gt 0 ]; then',
    '        { head -n "$((line_count - 1))" "$in_file"; printf "%040d\\n" 0; } | "$TEST_REAL_GIT" "$@"',
    "        exit $?",
    "      fi ;;",
    "  esac",
    '  exec "$TEST_REAL_GIT" "$@" < "$in_file"',
    "fi",
    'if has_arg "diff-tree" "$@" && has_arg "--stdin" "$@"; then',
    '  case "$TEST_FAKE_GIT_MODE" in',
    '    diff_tree_garbage)',
    '      printf "garbage-not-a-diff-line\\0"',
    '      exec "$TEST_REAL_GIT" "$@" ;;',
    '    diff_tree_misaligned)',
    '      printf ":100644 100644\\0only-one-path\\0"',
    "      exit 0 ;;",
    '    diff_tree_no_commit_id)',
    '      exec "$TEST_REAL_GIT" "$@" --no-commit-id ;;',
    '    diff_tree_drop_one)',
    '      sed "\\$d" > "$in_file"',
    '      exec "$TEST_REAL_GIT" "$@" < "$in_file" ;;',
    '    diff_tree_exit_error)',
    '      "$TEST_REAL_GIT" "$@"',
    "      exit 3 ;;",
    '    diff_tree_garbage_after_commit)',
    '      "$TEST_REAL_GIT" "$@"',
    '      printf "garbage-not-a-diff-line\\0"',
    "      exit 0 ;;",
    "  esac",
    '  exec "$TEST_REAL_GIT" "$@"',
    "fi",
    'if has_arg "log" "$@" && has_arg "--stdin" "$@"; then',
    '  cat > "$in_file"',
    '  line_count=$(wc -l < "$in_file")',
    '  case "$TEST_FAKE_GIT_MODE" in',
    '    log_bad_fields)',
    '      first_sha=$(head -n 1 "$in_file")',
    '      printf "%s\\0only-one-field\\0" "$first_sha"',
    "      exit 0 ;;",
    '    log_drop_one)',
    '      if [ "$line_count" -gt 1 ]; then',
    '        head -n "$((line_count - 1))" "$in_file" | "$TEST_REAL_GIT" "$@"',
    "        exit $?",
    "      fi ;;",
    "  esac",
    '  exec "$TEST_REAL_GIT" "$@" < "$in_file"',
    "fi",
    'exec "$TEST_REAL_GIT" "$@"',
    "",
  ].join("\n");
}

export function createFakeGitWrapper(
  tempDir: string,
  realGitBin: string,
  baseEnv: Readonly<Record<string, string | undefined>>,
  mode: FakeGitMode,
): FakeGitWrapper {
  const wrapDir = mkdtempSync(join(tempDir, "fake-git-"));
  const gitBin = join(wrapDir, "git");
  const logFile = join(wrapDir, "calls.log");
  writeFileSync(gitBin, buildFakeGitScriptBody(), "utf8");
  chmodSync(gitBin, 0o755);
  writeFileSync(logFile, "", "utf8");
  return {
    gitBin,
    logFile,
    env: {
      ...baseEnv,
      TEST_REAL_GIT: realGitBin,
      TEST_FAKE_GIT_LOG: logFile,
      TEST_FAKE_GIT_TMP: wrapDir,
      TEST_FAKE_GIT_MODE: mode,
    },
  };
}
