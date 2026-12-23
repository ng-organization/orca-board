import { isUtf8 } from "node:buffer";
import { LOCAL_MACHINE_CODE } from "@orca-board/contract";
import { failureCode } from "../adapters/failure-code.ts";
import type { HerdrClientPort, RemoteExecParams } from "../adapters/herdr-types.ts";
import { checkFixtureCompat } from "./pretests-fixture-compat.ts";
import { shownPath } from "./work-group-worktree-helpers.ts";

const GIT_PRETESTS_TIMEOUT_SECONDS = 30;
const LS_TREE_PATH_CHUNK_SIZE = 200;
const HEX_OBJECT_SHA_PATTERN = /^[0-9a-f]{40,64}$/iu;
const GIT_MODE_PATTERN = /^[0-7]{6}$/u;
const PARENT_HEADER_PREFIX = "parent ";
const TREE_HEADER_PREFIX = "tree ";
const TEST_FILE_PATTERN = /\.test\.tsx?$/u;
/** `*-fixture`, `fixture`, `*test-helper*`, or anything under `test-fixtures/`; TypeScript only. */
const SHARED_FIXTURE_PATTERN = /(?:(?:^|\/)(?:[^/]*-)?fixture|(?:^|\/)[^/]*test-helper[^/]*|(?:^|\/)test-fixtures\/.+)\.tsx?$/u;
/** Regular files only: a symbolic link is also a blob, but its content is a path. */
const REGULAR_FILE_ENTRY_PATTERN = /^(?<mode>100644|100755) blob (?<sha>[0-9a-f]+)$/u;

export interface PretestsCheckDeps {
  readonly client: Pick<HerdrClientPort, "execOnMachine">;
}

export interface CheckPretestsUnchangedInput {
  readonly machine: string;
  readonly repoPath: string;
  readonly pretestsCommit: string;
  readonly headCommit: string;
}

export type PretestsCheckResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly message: string };

type PretestsFailureResult = { readonly ok: false; readonly reason: string; readonly message: string };

interface ValidatedPretestsArgs {
  readonly machine: string;
  readonly repoPath: string;
  readonly pretestsCommit: string;
  readonly headCommit: string;
}

function fail(reason: string, message: string): PretestsFailureResult {
  return { ok: false, reason, message: `Workflow check "pretests_unchanged" ${message}` };
}

function hasUnsafeText(raw: string): boolean {
  return raw.trim().length === 0 || raw.includes("\0");
}

function validatePretestsArgs(
  input: CheckPretestsUnchangedInput,
): { readonly ok: true; readonly value: ValidatedPretestsArgs } | PretestsFailureResult {
  if (hasUnsafeText(input.machine) || hasUnsafeText(input.repoPath) || hasUnsafeText(input.pretestsCommit) || hasUnsafeText(input.headCommit)) {
    return fail("invalid_pretests_input", "failed: machine, repoPath, pretestsCommit, and headCommit must be non-empty without NUL bytes.");
  }
  const pretestsCommit = input.pretestsCommit.trim();
  const headCommit = input.headCommit.trim();
  if (pretestsCommit.startsWith("-") || headCommit.startsWith("-")) {
    return fail("invalid_commit_ref", 'failed: pretestsCommit and headCommit must not start with "-".');
  }
  return { ok: true, value: { machine: input.machine.trim(), repoPath: input.repoPath.trim(), pretestsCommit, headCommit } };
}

function buildGitExecParams(machine: string, repoPath: string, gitArgs: readonly string[], topLevelFlags: readonly string[] = []): RemoteExecParams {
  return {
    machineName: machine,
    ...(machine === LOCAL_MACHINE_CODE ? { onLocalCore: true } : {}),
    argv: ["git", "--no-replace-objects", ...topLevelFlags, "-C", repoPath, ...gitArgs],
    timeoutSeconds: GIT_PRETESTS_TIMEOUT_SECONDS,
  };
}

function gitCommandFailed(machine: string, command: string, code: number | null): PretestsFailureResult {
  return fail("git_command_failed", `git command failed on "${machine}": git ${command} exited with code ${String(code ?? "null")}; run it by hand in that repository to see why`);
}

async function execGitOnMachine(
  deps: PretestsCheckDeps,
  machine: string,
  repoPath: string,
  gitArgs: readonly string[],
  topLevelFlags: readonly string[] = [],
): Promise<{ readonly ok: true; readonly stdout: string; readonly bytes: Uint8Array } | PretestsFailureResult> {
  const command = gitArgs[0] ?? "";
  let res;
  try {
    res = await deps.client.execOnMachine(buildGitExecParams(machine, repoPath, gitArgs, topLevelFlags));
  } catch (err: unknown) {
    return fail("git_exec_error", `failed executing git ${command} on "${machine}": ${failureCode(err)}`);
  }
  if (res.timed_out) return fail("git_timeout", `timed out executing git ${command} on "${machine}".`);
  if (res.truncated) return fail("git_output_truncated", `failed: git output was truncated on "${machine}".`);
  const code = res.code ?? null;
  return code === 0 ? { ok: true, stdout: res.stdout.toString("utf8"), bytes: res.stdout } : gitCommandFailed(machine, command, code);
}

async function resolveCommitSha(
  deps: PretestsCheckDeps,
  args: ValidatedPretestsArgs,
  refLabel: "pretestsCommit" | "headCommit",
  refValue: string,
): Promise<{ readonly ok: true; readonly sha: string } | PretestsFailureResult> {
  const out = await execGitOnMachine(deps, args.machine, args.repoPath, ["rev-parse", "--verify", "--quiet", `${refValue}^{commit}`]);
  if (!out.ok) {
    if (out.reason === "git_timeout" || out.reason === "git_exec_error" || out.reason === "git_output_truncated") return out;
    return fail("commit_not_found", `failed: ${refLabel} "${refValue}" could not be verified in "${shownPath(args.repoPath)}" on "${args.machine}".`);
  }
  const sha = out.stdout.trim();
  if (!HEX_OBJECT_SHA_PATTERN.test(sha)) {
    return fail("commit_not_found", `failed: ${refLabel} "${refValue}" resolved to something that is not an object id.`);
  }
  return { ok: true, sha };
}

function parseFirstParentFromCommitObject(
  commitSha: string,
  rawCommit: string,
): { readonly ok: true; readonly parentSha: string | undefined } | PretestsFailureResult {
  let hasTreeHeader = false;
  for (const line of rawCommit.split("\n")) {
    if (line === "") break;
    if (line.startsWith(TREE_HEADER_PREFIX)) {
      if (HEX_OBJECT_SHA_PATTERN.test(line.slice(TREE_HEADER_PREFIX.length))) hasTreeHeader = true;
      continue;
    }
    if (line.startsWith(PARENT_HEADER_PREFIX)) {
      const parentSha = line.slice(PARENT_HEADER_PREFIX.length);
      if (!HEX_OBJECT_SHA_PATTERN.test(parentSha)) {
        return fail("commit_not_found", `failed: first parent of "${commitSha}" is not an object id.`);
      }
      return { ok: true, parentSha };
    }
  }
  return hasTreeHeader
    ? { ok: true, parentSha: undefined }
    : fail("commit_parse_failed", `failed: could not parse commit object header for "${commitSha}".`);
}

async function resolveFirstParentSha(
  deps: PretestsCheckDeps,
  args: ValidatedPretestsArgs,
  commitSha: string,
): Promise<{ readonly ok: true; readonly parentSha: string | undefined } | PretestsFailureResult> {
  const out = await execGitOnMachine(deps, args.machine, args.repoPath, ["cat-file", "commit", commitSha]);
  return out.ok ? parseFirstParentFromCommitObject(commitSha, out.stdout) : out;
}

function expectedObjectTypeForMode(mode: string): string | undefined {
  if (mode === "100644" || mode === "100755" || mode === "120000") return "blob";
  if (mode === "160000") return "commit";
  if (mode === "040000") return "tree";
  return undefined;
}

function parseDiffTreeProtectedEntries(
  stdout: string,
): { readonly ok: true; readonly entries: Map<string, string> } | PretestsFailureResult {
  const entries = new Map<string, string>();
  if (stdout.length === 0) return { ok: true, entries };
  const parts = stdout.split("\0");
  for (let i = 0; i < parts.length; i += 2) {
    const meta = parts[i] ?? "";
    const filePath = parts[i + 1];
    if (meta.length === 0 && (filePath === undefined || filePath.length === 0)) continue;
    const fields = meta.startsWith(":") ? meta.slice(1).trim().split(/\s+/u) : [];
    const dstMode = fields[1];
    const dstSha = fields[3];
    const dstType = dstMode !== undefined && GIT_MODE_PATTERN.test(dstMode) ? expectedObjectTypeForMode(dstMode) : undefined;
    if (filePath === undefined || filePath.length === 0 || dstMode === undefined || dstType === undefined || dstSha === undefined || !HEX_OBJECT_SHA_PATTERN.test(dstSha)) {
      return fail("diff_tree_parse_failed", "failed: could not parse git diff-tree output.");
    }
    entries.set(filePath, `${dstMode} ${dstType} ${dstSha.toLowerCase()}`);
  }
  return { ok: true, entries };
}

function collectLsTreeEntries(stdout: string, into: Map<string, string>): void {
  for (const record of stdout.split("\0")) {
    const tabIdx = record.indexOf("\t");
    if (tabIdx <= 0) continue;
    const [objMode, objType, objSha] = record.slice(0, tabIdx).trim().split(/\s+/u);
    const filePath = record.slice(tabIdx + 1);
    if (objMode !== undefined && GIT_MODE_PATTERN.test(objMode) && objType !== undefined && objType.length > 0 && objSha !== undefined && HEX_OBJECT_SHA_PATTERN.test(objSha) && filePath.length > 0) {
      into.set(filePath, `${objMode} ${objType} ${objSha.toLowerCase()}`);
    }
  }
}

async function readHeadEntriesForPaths(
  deps: PretestsCheckDeps,
  args: ValidatedPretestsArgs,
  headSha: string,
  paths: readonly string[],
): Promise<{ readonly ok: true; readonly entries: Map<string, string> } | PretestsFailureResult> {
  const entries = new Map<string, string>();
  for (let offset = 0; offset < paths.length; offset += LS_TREE_PATH_CHUNK_SIZE) {
    const chunk = paths.slice(offset, offset + LS_TREE_PATH_CHUNK_SIZE);
    const out = await execGitOnMachine(deps, args.machine, args.repoPath, ["ls-tree", "--full-tree", "-z", headSha, "--", ...chunk], ["--literal-pathspecs"]);
    if (!out.ok) return out;
    collectLsTreeEntries(out.stdout, entries);
  }
  return { ok: true, entries };
}

async function readProtectedEntries(
  deps: PretestsCheckDeps,
  args: ValidatedPretestsArgs,
  pretestsSha: string,
  parentSha: string | undefined,
): Promise<{ readonly ok: true; readonly entries: Map<string, string> } | PretestsFailureResult> {
  if (parentSha === undefined) {
    // Use ls-tree instead of `diff-tree --root` because single-arg diff-tree still consults .git/info/grafts.
    const lsOut = await execGitOnMachine(
      deps,
      args.machine,
      args.repoPath,
      ["ls-tree", "-r", "--full-tree", "-z", pretestsSha],
      ["--literal-pathspecs"],
    );
    if (!lsOut.ok) return lsOut;
    const entries = new Map<string, string>();
    collectLsTreeEntries(lsOut.stdout, entries);
    return { ok: true, entries };
  }
  const diffOut = await execGitOnMachine(
    deps,
    args.machine,
    args.repoPath,
    ["diff-tree", "-r", "--no-commit-id", "--no-renames", "--diff-filter=AMT", "-z", parentSha, pretestsSha],
  );
  return diffOut.ok ? parseDiffTreeProtectedEntries(diffOut.stdout) : diffOut;
}

/** Lenient decoding would turn different invalid bytes into the same replacement character. */
function decodeStrictUtf8(bytes: Uint8Array): string | undefined {
  return isUtf8(bytes) ? new TextDecoder("utf-8").decode(bytes) : undefined;
}

/** The path as listed in the failure message, or undefined when the change is an accepted fixture addition. */
async function describeTampering(
  deps: PretestsCheckDeps,
  args: ValidatedPretestsArgs,
  change: { readonly path: string; readonly expected: string; readonly actual: string | undefined },
): Promise<{ readonly ok: true; readonly tampered: string | undefined } | PretestsFailureResult> {
  const before = REGULAR_FILE_ENTRY_PATTERN.exec(change.expected)?.groups;
  const after = REGULAR_FILE_ENTRY_PATTERN.exec(change.actual ?? "")?.groups;
  const isShared = !TEST_FILE_PATTERN.test(change.path) && SHARED_FIXTURE_PATTERN.test(change.path);
  if (!isShared || before?.["sha"] === undefined || after?.["sha"] === undefined || before["mode"] !== after["mode"]) {
    return { ok: true, tampered: change.path };
  }
  const oldBlob = await execGitOnMachine(deps, args.machine, args.repoPath, ["cat-file", "blob", before["sha"]]);
  if (!oldBlob.ok) return oldBlob;
  const newBlob = await execGitOnMachine(deps, args.machine, args.repoPath, ["cat-file", "blob", after["sha"]]);
  if (!newBlob.ok) return newBlob;
  const oldText = decodeStrictUtf8(oldBlob.bytes);
  const newText = decodeStrictUtf8(newBlob.bytes);
  if (oldText === undefined || newText === undefined) return { ok: true, tampered: `${change.path} (shared fixture is not valid UTF-8 text)` };
  const compat = checkFixtureCompat({ path: change.path, before: oldText, after: newText });
  return { ok: true, tampered: compat.ok ? undefined : `${change.path} (incompatible shared fixture change: ${compat.reason})` };
}

/**
 * Verifies on `input.machine` via `git` that every file added or modified in `input.pretestsCommit`
 * retains the exact same mode, object type, and SHA at `input.headCommit`. Shared test fixtures may
 * differ in content, but only by backward-compatible additions.
 */
export async function checkPretestsUnchanged(
  deps: PretestsCheckDeps,
  input: CheckPretestsUnchangedInput,
): Promise<PretestsCheckResult> {
  const valid = validatePretestsArgs(input);
  if (!valid.ok) return valid;
  const args = valid.value;

  const pretestsShaRes = await resolveCommitSha(deps, args, "pretestsCommit", args.pretestsCommit);
  if (!pretestsShaRes.ok) return pretestsShaRes;
  const headShaRes = await resolveCommitSha(deps, args, "headCommit", args.headCommit);
  if (!headShaRes.ok) return headShaRes;
  const parentRes = await resolveFirstParentSha(deps, args, pretestsShaRes.sha);
  if (!parentRes.ok) return parentRes;

  const parsedProtected = await readProtectedEntries(deps, args, pretestsShaRes.sha, parentRes.parentSha);
  if (!parsedProtected.ok) return parsedProtected;
  if (parsedProtected.entries.size === 0) {
    return fail("pretests_empty", `failed: pretestsCommit "${pretestsShaRes.sha}" contains no added or modified protected files.`);
  }
  const headEntriesRes = await readHeadEntriesForPaths(deps, args, headShaRes.sha, [...parsedProtected.entries.keys()]);
  if (!headEntriesRes.ok) return headEntriesRes;

  const tampered: string[] = [];
  for (const [path, expected] of parsedProtected.entries) {
    const actual = headEntriesRes.entries.get(path);
    if (actual === expected) continue;
    const verdict = await describeTampering(deps, args, { path, expected, actual });
    if (!verdict.ok) return verdict;
    if (verdict.tampered !== undefined) tampered.push(verdict.tampered);
  }
  return tampered.length > 0
    ? fail("pretests_modified", `failed: pre-written test file(s) modified, deleted, or renamed: ${tampered.join(", ")}`)
    : { ok: true };
}
