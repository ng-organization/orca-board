import {
  LOCAL_MACHINE_CODE,
  type SpawnWorkGroupInput,
  type WorkflowNode,
} from "@orca-board/contract";
import type { HerdrClientPort, RemoteExecParams } from "../adapters/herdr-types.ts";
import type { WorkGroupServiceError } from "./work-group-access.ts";

const GIT_PRETESTS_TIMEOUT_SECONDS = 30;
const LS_TREE_PATH_CHUNK_SIZE = 200;
const HEX_OBJECT_SHA_PATTERN = /^[0-9a-f]{40,64}$/iu;

export const WORKFLOW_NODE_SPAWN_CHECK_IDS = [
  "pretests_unchanged",
  "vendor_differs_from_worker",
  "model_id_available",
] as const;

const KNOWN_SPAWN_NODE_CHECKS: ReadonlySet<string> = new Set(WORKFLOW_NODE_SPAWN_CHECK_IDS);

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

interface ValidatedPretestsArgs {
  readonly machine: string;
  readonly repoPath: string;
  readonly pretestsCommit: string;
  readonly headCommit: string;
}

function hasUnsafeText(raw: string): boolean {
  return raw.trim().length === 0 || raw.includes("\0");
}

type PretestsFailureResult = {
  readonly ok: false;
  readonly reason: string;
  readonly message: string;
};

function validatePretestsArgs(
  input: CheckPretestsUnchangedInput,
): { readonly ok: true; readonly value: ValidatedPretestsArgs } | PretestsFailureResult {
  if (
    hasUnsafeText(input.machine) ||
    hasUnsafeText(input.repoPath) ||
    hasUnsafeText(input.pretestsCommit) ||
    hasUnsafeText(input.headCommit)
  ) {
    return {
      ok: false,
      reason: "invalid_pretests_input",
      message: 'Workflow check "pretests_unchanged" failed: machine, repoPath, pretestsCommit, and headCommit must be non-empty without NUL bytes.',
    };
  }
  const pretestsCommit = input.pretestsCommit.trim();
  const headCommit = input.headCommit.trim();
  if (pretestsCommit.startsWith("-") || headCommit.startsWith("-")) {
    return {
      ok: false,
      reason: "invalid_commit_ref",
      message: 'Workflow check "pretests_unchanged" failed: pretestsCommit and headCommit must not start with "-".',
    };
  }
  return {
    ok: true,
    value: { machine: input.machine.trim(), repoPath: input.repoPath.trim(), pretestsCommit, headCommit },
  };
}

function buildGitExecParams(machine: string, repoPath: string, gitArgs: readonly string[]): RemoteExecParams {
  const isLocal = machine === LOCAL_MACHINE_CODE;
  return {
    machineName: machine,
    ...(isLocal ? { onLocalCore: true } : {}),
    argv: ["git", "-C", repoPath, ...gitArgs],
    timeoutSeconds: GIT_PRETESTS_TIMEOUT_SECONDS,
  };
}

function gitCommandFailed(machine: string, code: number | null, stderr: string): PretestsFailureResult {
  const trimmed = stderr.trim();
  const detail = trimmed.length > 0 ? trimmed : `git exited with code ${String(code ?? "null")}`;
  return { ok: false, reason: "git_command_failed", message: `Workflow check "pretests_unchanged" git command failed on "${machine}": ${detail}` };
}

async function execGitRawOnMachine(
  deps: PretestsCheckDeps,
  machine: string,
  repoPath: string,
  gitArgs: readonly string[],
): Promise<{ readonly ok: true; readonly code: number | null; readonly stdout: string; readonly stderr: string } | PretestsFailureResult> {
  let res;
  try {
    res = await deps.client.execOnMachine(buildGitExecParams(machine, repoPath, gitArgs));
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: "git_exec_error", message: `Workflow check "pretests_unchanged" failed executing git on "${machine}": ${detail}` };
  }
  if (res.timed_out) {
    return { ok: false, reason: "git_timeout", message: `Workflow check "pretests_unchanged" timed out executing git on "${machine}".` };
  }
  return { ok: true, code: res.code ?? null, stdout: res.stdout.toString("utf8"), stderr: res.stderr.toString("utf8") };
}

async function execGitOnMachine(
  deps: PretestsCheckDeps,
  machine: string,
  repoPath: string,
  gitArgs: readonly string[],
): Promise<{ readonly ok: true; readonly stdout: string } | PretestsFailureResult> {
  const res = await execGitRawOnMachine(deps, machine, repoPath, gitArgs);
  if (!res.ok) return res;
  return res.code === 0 ? { ok: true, stdout: res.stdout } : gitCommandFailed(machine, res.code, res.stderr);
}

async function resolveFirstParentSha(
  deps: PretestsCheckDeps,
  args: ValidatedPretestsArgs,
  commitSha: string,
): Promise<{ readonly ok: true; readonly parentSha: string | undefined } | PretestsFailureResult> {
  const raw = await execGitRawOnMachine(deps, args.machine, args.repoPath, ["rev-parse", "--verify", "--quiet", `${commitSha}^1`]);
  if (!raw.ok) return raw;
  if (raw.code === 0) {
    const parentSha = raw.stdout.trim();
    if (!HEX_OBJECT_SHA_PATTERN.test(parentSha)) {
      return { ok: false, reason: "commit_not_found", message: `Workflow check "pretests_unchanged" failed: first parent of "${commitSha}" resolved to unexpected object id "${parentSha}".` };
    }
    return { ok: true, parentSha };
  }
  if (raw.code === 1 && raw.stdout.trim().length === 0 && raw.stderr.trim().length === 0) {
    return { ok: true, parentSha: undefined };
  }
  return gitCommandFailed(args.machine, raw.code, raw.stderr);
}

async function resolveCommitSha(
  deps: PretestsCheckDeps,
  args: ValidatedPretestsArgs,
  refLabel: "pretestsCommit" | "headCommit",
  refValue: string,
): Promise<{ readonly ok: true; readonly sha: string } | { readonly ok: false; readonly reason: string; readonly message: string }> {
  const out = await execGitOnMachine(deps, args.machine, args.repoPath, ["rev-parse", "--verify", "--quiet", `${refValue}^{commit}`]);
  if (!out.ok) {
    if (out.reason === "git_timeout" || out.reason === "git_exec_error") {
      return out;
    }
    return {
      ok: false,
      reason: "commit_not_found",
      message: `Workflow check "pretests_unchanged" failed: ${refLabel} "${refValue}" could not be verified in "${args.repoPath}" on "${args.machine}".`,
    };
  }
  const sha = out.stdout.trim();
  if (!HEX_OBJECT_SHA_PATTERN.test(sha)) {
    return {
      ok: false,
      reason: "commit_not_found",
      message: `Workflow check "pretests_unchanged" failed: ${refLabel} "${refValue}" resolved to unexpected object id "${sha}".`,
    };
  }
  return { ok: true, sha };
}

function parseDiffTreeProtectedBlobs(
  stdout: string,
): { readonly ok: true; readonly blobs: Map<string, string> } | { readonly ok: false; readonly reason: string; readonly message: string } {
  const blobs = new Map<string, string>();
  if (stdout.length === 0) return { ok: true, blobs };
  const parts = stdout.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i] ?? "";
    const filePath = parts[i + 1] ?? "";
    if (meta.length === 0 && filePath.length === 0) continue;
    const dstSha = meta.startsWith(":") ? meta.slice(1).trim().split(/\s+/u)[3] : undefined;
    if (filePath.length === 0 || dstSha === undefined || !HEX_OBJECT_SHA_PATTERN.test(dstSha)) {
      return { ok: false, reason: "diff_tree_parse_failed", message: 'Workflow check "pretests_unchanged" failed: could not parse git diff-tree output.' };
    }
    blobs.set(filePath, dstSha.toLowerCase());
  }
  return { ok: true, blobs };
}

function collectLsTreeBlobs(stdout: string, into: Map<string, string>): void {
  for (const record of stdout.split("\0")) {
    if (record.length === 0) continue;
    const tabIdx = record.indexOf("\t");
    if (tabIdx <= 0) continue;
    const headerTokens = record.slice(0, tabIdx).trim().split(/\s+/u);
    const objType = headerTokens[1];
    const objSha = headerTokens[2];
    const filePath = record.slice(tabIdx + 1);
    if (objType === "blob" && objSha !== undefined && HEX_OBJECT_SHA_PATTERN.test(objSha) && filePath.length > 0) {
      into.set(filePath, objSha.toLowerCase());
    }
  }
}

async function readHeadBlobsForPaths(
  deps: PretestsCheckDeps,
  args: ValidatedPretestsArgs,
  headSha: string,
  paths: readonly string[],
): Promise<{ readonly ok: true; readonly blobs: Map<string, string> } | { readonly ok: false; readonly reason: string; readonly message: string }> {
  const blobs = new Map<string, string>();
  for (let offset = 0; offset < paths.length; offset += LS_TREE_PATH_CHUNK_SIZE) {
    const chunk = paths.slice(offset, offset + LS_TREE_PATH_CHUNK_SIZE);
    const out = await execGitOnMachine(deps, args.machine, args.repoPath, ["ls-tree", "-z", headSha, "--", ...chunk]);
    if (!out.ok) return out;
    collectLsTreeBlobs(out.stdout, blobs);
  }
  return { ok: true, blobs };
}

/**
 * Verifies on `input.machine` via `git` that every file added or modified in
 * `input.pretestsCommit` retains the exact same git blob SHA at `input.headCommit`.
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

  const diffArgs = parentRes.parentSha === undefined
    ? ["diff-tree", "--root", "-r", "--no-commit-id", "--no-renames", "--diff-filter=AMT", "-z", pretestsShaRes.sha]
    : ["diff-tree", "-r", "--no-commit-id", "--no-renames", "--diff-filter=AMT", "-z", parentRes.parentSha, pretestsShaRes.sha];
  const diffOut = await execGitOnMachine(deps, args.machine, args.repoPath, diffArgs);
  if (!diffOut.ok) return diffOut;

  const parsedProtected = parseDiffTreeProtectedBlobs(diffOut.stdout);
  if (!parsedProtected.ok) return parsedProtected;
  if (parsedProtected.blobs.size === 0) return { ok: true };

  const headBlobsRes = await readHeadBlobsForPaths(deps, args, headShaRes.sha, [...parsedProtected.blobs.keys()]);
  if (!headBlobsRes.ok) return headBlobsRes;

  const tampered: string[] = [];
  for (const [filePath, expectedSha] of parsedProtected.blobs) {
    if (headBlobsRes.blobs.get(filePath) !== expectedSha) tampered.push(filePath);
  }
  if (tampered.length > 0) {
    return {
      ok: false,
      reason: "pretests_modified",
      message: `Workflow check "pretests_unchanged" failed: pre-written test file(s) modified, deleted, or renamed: ${tampered.join(", ")}`,
    };
  }
  return { ok: true };
}

export function resolveSpawnWorkflowNode(
  workflow: readonly WorkflowNode[],
  input: SpawnWorkGroupInput,
): { readonly ok: true; readonly node: WorkflowNode | undefined } | WorkGroupServiceError {
  if (input.workflowNode === undefined) return { ok: true, node: undefined };
  const node = workflow.find((item) => item.id === input.workflowNode);
  if (node === undefined) {
    return { ok: false, code: "INVALID_INPUT", field: "workflowNode", message: `Unknown workflow node "${input.workflowNode}" in work group "${input.groupId}" locked workflow table.` };
  }
  for (const checkId of node.checks) {
    if (!KNOWN_SPAWN_NODE_CHECKS.has(checkId)) {
      return { ok: false, code: "INVALID_INPUT", field: "workflowNode", message: `Workflow node "${node.id}" declares unsupported spawn check "${checkId}".` };
    }
  }
  if (node.checks.includes("pretests_unchanged")) {
    const p = input.pretests;
    if (p === undefined || p.repoPath.trim().length === 0 || p.pretestsCommit.trim().length === 0 || p.headCommit.trim().length === 0) {
      return { ok: false, code: "INVALID_INPUT", field: "pretests", message: `Workflow node "${node.id}" check "pretests_unchanged" requires pretests ({ repoPath, pretestsCommit, headCommit }).` };
    }
  }
  return { ok: true, node };
}

export async function runPretestsWorkflowGate(
  client: Pick<HerdrClientPort, "execOnMachine">,
  machine: string,
  node: WorkflowNode,
  pretests: SpawnWorkGroupInput["pretests"],
): Promise<{ readonly ok: true } | WorkGroupServiceError> {
  if (pretests === undefined) {
    return { ok: false, code: "INVALID_INPUT", field: "pretests", message: `Workflow node "${node.id}" check "pretests_unchanged" requires pretests ({ repoPath, pretestsCommit, headCommit }).` };
  }
  const checked = await checkPretestsUnchanged(
    { client },
    { machine, repoPath: pretests.repoPath, pretestsCommit: pretests.pretestsCommit, headCommit: pretests.headCommit },
  );
  if (!checked.ok) {
    return { ok: false, code: "INVALID_INPUT", field: "pretests", message: `Workflow node "${node.id}" check "pretests_unchanged" failed: ${checked.message}` };
  }
  return { ok: true };
}
