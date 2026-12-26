import {
  AGENT_FILES_MAX_INDEX_FILES,
  AGENT_FILES_PATH_MAX_LENGTH,
  type AgentFilesUnavailableReason,
} from "@orca-board/contract";

const ABSOLUTE_PATH_RE = /^(?:\/|[A-Za-z]:[\\/])/u;
const GIT_STAGE_HEADER_RE = /^([0-7]{6}) [0-9a-f]+ [0-3]$/iu;
const GITLINK_MODE = "160000";
const NOT_IN_REPO_STDERR_RE =
  /not a git repository|must be run in a work tree|不是\s*git\s*仓库|必须在工作区中运行/iu;
const NON_REPO_FATAL_STDERR_RE =
  /dubious ownership|permission denied|cannot change to|no such file|unable to read current working directory/iu;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function decodeUtf8Strict(bytes: Uint8Array): string | null {
  try {
    return utf8Decoder.decode(bytes);
  } catch (err: unknown) {
    if (err instanceof TypeError) return null;
    throw err;
  }
}

export function parseGitRepoRootOutput(
  stdout: Buffer,
  maxPathLength = AGENT_FILES_PATH_MAX_LENGTH,
):
  | { readonly ok: true; readonly root: string }
  | { readonly ok: false; readonly reason: "unreadable_git_output" } {
  const decoded = decodeUtf8Strict(stdout);
  if (decoded === null) return { ok: false, reason: "unreadable_git_output" };
  const stripped = decoded.replace(/\r?\n$/u, "");
  if (
    stripped.length === 0 ||
    stripped.length > maxPathLength ||
    stripped.includes("\0") ||
    stripped.includes("\n") ||
    stripped.includes("\r") ||
    !ABSOLUTE_PATH_RE.test(stripped)
  ) {
    return { ok: false, reason: "unreadable_git_output" };
  }
  const normalized =
    stripped.length > 1 && stripped.endsWith("/") ? stripped.replace(/\/+$/u, "") : stripped;
  return { ok: true, root: normalized };
}

export interface ParseGitLsFilesOptions {
  readonly streamTruncated?: boolean;
  readonly maxFiles?: number;
  readonly maxPathLength?: number;
}

type DecodedLsFilesRecord =
  | { readonly kind: "keep"; readonly path: string }
  | { readonly kind: "delete"; readonly path: string }
  | { readonly kind: "skip" }
  | { readonly kind: "overlong" }
  | { readonly kind: "invalid" };

function classifyRelativePath(path: string, maxPathLength: number): DecodedLsFilesRecord {
  if (
    path.length === 0 ||
    path === "." ||
    path === ".." ||
    path.startsWith("/") ||
    path.endsWith("/")
  ) {
    return { kind: "skip" };
  }
  if (path.length > maxPathLength) return { kind: "overlong" };
  return { kind: "keep", path };
}

// https://git-scm.com/docs/git-ls-files
function decodeLsFilesRecord(rawSlice: Uint8Array, maxPathLength: number): DecodedLsFilesRecord {
  if (rawSlice.length === 0) return { kind: "skip" };
  const decoded = decodeUtf8Strict(rawSlice);
  if (decoded === null) return { kind: "invalid" };

  if (decoded.startsWith("? ")) {
    return classifyRelativePath(decoded.slice(2), maxPathLength);
  }
  if (decoded.length < 3 || decoded[1] !== " ") {
    return { kind: "invalid" };
  }
  const tabIdx = decoded.indexOf("\t", 2);
  if (tabIdx === -1) return { kind: "invalid" };
  const headerMatch = GIT_STAGE_HEADER_RE.exec(decoded.slice(2, tabIdx));
  if (headerMatch === null) return { kind: "invalid" };

  const tag = decoded[0];
  const mode = headerMatch[1];
  const path = decoded.slice(tabIdx + 1);

  if (tag === "R") return { kind: "delete", path };
  if (tag === "S" || tag === "s" || mode === GITLINK_MODE) return { kind: "skip" };
  return classifyRelativePath(path, maxPathLength);
}

interface ParsedLsFilesAccumulator {
  readonly kept: Set<string>;
  readonly deleted: Set<string>;
  indexTruncated: boolean;
}

function applyDecodedRecord(
  record: DecodedLsFilesRecord,
  acc: ParsedLsFilesAccumulator,
  maxFiles: number,
): boolean {
  if (record.kind === "invalid") return false;
  if (record.kind === "delete") {
    acc.deleted.add(record.path);
    acc.kept.delete(record.path);
    return true;
  }
  if (record.kind === "overlong") {
    acc.indexTruncated = true;
    return true;
  }
  if (record.kind === "skip" || acc.deleted.has(record.path) || acc.kept.has(record.path)) {
    return true;
  }
  if (acc.kept.size >= maxFiles) {
    acc.indexTruncated = true;
    return true;
  }
  acc.kept.add(record.path);
  return true;
}

export function parseGitLsFilesOutput(
  stdout: Buffer,
  options: ParseGitLsFilesOptions = {},
):
  | { readonly ok: true; readonly paths: readonly string[]; readonly indexTruncated: boolean }
  | { readonly ok: false; readonly reason: "unreadable_git_output" } {
  const streamTruncated = options.streamTruncated === true;
  const maxFiles = options.maxFiles ?? AGENT_FILES_MAX_INDEX_FILES;
  const maxPathLength = options.maxPathLength ?? AGENT_FILES_PATH_MAX_LENGTH;

  if (stdout.length === 0) {
    return { ok: true, paths: [], indexTruncated: streamTruncated };
  }
  if (stdout[stdout.length - 1] !== 0 && !streamTruncated) {
    return { ok: false, reason: "unreadable_git_output" };
  }

  const acc: ParsedLsFilesAccumulator = {
    kept: new Set<string>(),
    deleted: new Set<string>(),
    indexTruncated: streamTruncated,
  };
  let start = 0;
  while (start < stdout.length) {
    const nullIndex = stdout.indexOf(0, start);
    if (nullIndex === -1) {
      acc.indexTruncated = true;
      break;
    }
    const record = decodeLsFilesRecord(stdout.subarray(start, nullIndex), maxPathLength);
    start = nullIndex + 1;
    if (!applyDecodedRecord(record, acc, maxFiles)) {
      return { ok: false, reason: "unreadable_git_output" };
    }
  }

  return { ok: true, paths: [...acc.kept], indexTruncated: acc.indexTruncated };
}

export function classifyGitExitReason(
  step: "rev_parse" | "ls_files",
  exitCode: number | null | undefined,
  stderrText: string,
): AgentFilesUnavailableReason {
  if (exitCode === 127) return "git_not_found";
  if (step === "rev_parse" && exitCode === 128) {
    if (NOT_IN_REPO_STDERR_RE.test(stderrText) || !NON_REPO_FATAL_STDERR_RE.test(stderrText)) {
      return "not_in_git_repo";
    }
  }
  return "git_command_failed";
}
