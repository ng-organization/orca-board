import { listGitRemotes } from "@orca-board/leak-scan";
import { parseGhRepoRef } from "@orca-board/outbound-args";
import {
  GIT_WRAPPER_MARKERS,
  resolvePinnedRealBinary,
  type AbsolutePathResult,
} from "../git-push/shim-config.ts";
import { captureCommand } from "../scan/types.ts";

const UNSAFE_REF_CHARS_RE = /[\0\r\n\s]/u;

function resolvePinnedRealGit(
  env: Readonly<Record<string, string | undefined>>,
): Promise<AbsolutePathResult> {
  return resolvePinnedRealBinary({
    env,
    envVar: "ORCA_BOARD_REAL_GIT",
    shimEnvVar: "ORCA_BOARD_GIT_SHIM",
    label: "真 git",
    selfPaths: [],
    wrapperMarkers: GIT_WRAPPER_MARKERS,
  });
}

async function readGitOutputIfOk(
  realGit: string,
  args: readonly string[],
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const res = await captureCommand(realGit, args, cwd, env);
  return res.exitCode === 0 ? res.stdout.trim() : "";
}

export async function resolveLocalGitTargetContext(params: {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<string> {
  const realGitRes = await resolvePinnedRealGit(params.env);
  if (!realGitRes.ok) return "";
  const realGit = realGitRes.path;
  const topLevel = await readGitOutputIfOk(realGit, ["rev-parse", "--show-toplevel"], params.cwd, params.env);
  if (topLevel.length === 0) return "";

  const headRef = await readGitOutputIfOk(realGit, ["symbolic-ref", "--quiet", "HEAD"], params.cwd, params.env);
  const headTarget =
    headRef.length > 0
      ? headRef
      : await readGitOutputIfOk(realGit, ["rev-parse", "--verify", "--quiet", "HEAD"], params.cwd, params.env);
  const shortBranch = headRef.startsWith("refs/heads/") ? headRef.slice("refs/heads/".length) : "";
  const branchRemote =
    shortBranch.length > 0
      ? await readGitOutputIfOk(realGit, ["config", "--get", `branch.${shortBranch}.remote`], params.cwd, params.env)
      : "";
  const branchMerge =
    shortBranch.length > 0
      ? await readGitOutputIfOk(realGit, ["config", "--get", `branch.${shortBranch}.merge`], params.cwd, params.env)
      : "";
  const branchPr =
    shortBranch.length > 0
      ? await readGitOutputIfOk(
          realGit,
          ["config", "--get", `branch.${shortBranch}.github-pr-owner-number`],
          params.cwd,
          params.env,
        )
      : "";
  const remoteName = branchRemote.length > 0 ? branchRemote : "origin";
  const remoteUrl = await readGitOutputIfOk(
    realGit,
    ["config", "--get", `remote.${remoteName}.url`],
    params.cwd,
    params.env,
  );
  return JSON.stringify([topLevel, headTarget, branchRemote, branchMerge, branchPr, remoteUrl]);
}

function assertValidHeadToken(raw: string, label: string): void {
  if (raw.length === 0 || raw.startsWith("-") || raw.includes("..") || UNSAFE_REF_CHARS_RE.test(raw)) {
    throw new Error(`无效的 ${label}`);
  }
}

async function resolveCommitShaOrNull(
  realGit: string,
  refSpec: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const sha = await readGitOutputIfOk(
    realGit,
    ["rev-parse", "--verify", "--quiet", `${refSpec}^{commit}`],
    cwd,
    env,
  );
  return sha.length > 0 ? sha : null;
}

async function resolveOwnerQualifiedHeadCommit(params: {
  readonly realGit: string;
  readonly rawHead: string;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<string> {
  const parts = params.rawHead.split(":");
  const ownerPart = parts[0] ?? "";
  const branchPart = parts[1] ?? "";
  if (parts.length !== 2 || ownerPart.length === 0) {
    throw new Error("无效的 --head 跨仓引用格式");
  }
  assertValidHeadToken(branchPart, "--head 分支名");

  const listed = await listGitRemotes({
    gitBin: params.realGit,
    repoDir: params.cwd,
    env: params.env,
  });
  if (!listed.ok || !listed.inRepo) {
    throw new Error("无法在本地核实 --head 所属远端仓库");
  }
  const ownerLower = ownerPart.toLowerCase();
  const matchingRemotes = listed.remotes.filter(
    (remote) => parseGhRepoRef(remote.url)?.owner === ownerLower,
  );
  if (matchingRemotes.length === 0) {
    throw new Error("无法在本地读取跨 fork 的 --head 分支提交说明");
  }

  const resolvedShas = new Set<string>();
  const localRef = branchPart.startsWith("refs/heads/") ? branchPart : `refs/heads/${branchPart}`;
  const localSha = await resolveCommitShaOrNull(params.realGit, localRef, params.cwd, params.env);
  if (localSha !== null) resolvedShas.add(localSha);

  const shortBranch = branchPart.startsWith("refs/heads/")
    ? branchPart.slice("refs/heads/".length)
    : branchPart;
  for (const remote of matchingRemotes) {
    const remoteSha = await resolveCommitShaOrNull(
      params.realGit,
      `refs/remotes/${remote.name}/${shortBranch}`,
      params.cwd,
      params.env,
    );
    if (remoteSha !== null) resolvedShas.add(remoteSha);
  }
  if (resolvedShas.size !== 1) {
    throw new Error("无法在本地唯一解析 --head 指向的提交");
  }
  const [onlySha] = resolvedShas;
  if (onlySha === undefined) {
    throw new Error("无法解析 --head 指向的提交");
  }
  return onlySha;
}

async function resolveFillHeadTarget(params: {
  readonly realGit: string;
  readonly headBranch: string | undefined;
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): Promise<string> {
  if (params.headBranch === undefined) {
    return "HEAD";
  }
  const trimmed = params.headBranch.trim();
  assertValidHeadToken(trimmed, "--head 分支引用");
  if (trimmed.includes(":")) {
    return resolveOwnerQualifiedHeadCommit({
      realGit: params.realGit,
      rawHead: trimmed,
      cwd: params.cwd,
      env: params.env,
    });
  }
  const localBranchRef = trimmed.startsWith("refs/heads/") ? trimmed : `refs/heads/${trimmed}`;
  const localSha = await resolveCommitShaOrNull(
    params.realGit,
    localBranchRef,
    params.cwd,
    params.env,
  );
  if (localSha === null) {
    throw new Error(`本地不存在 --head 指定的分支（${trimmed}）`);
  }
  return localSha;
}

export async function readLocalGitFillMessages(params: {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly baseBranch?: string;
  readonly headBranch?: string;
}): Promise<string> {
  const realGitRes = await resolvePinnedRealGit(params.env);
  if (!realGitRes.ok) throw new Error(realGitRes.reason);
  const realGit = realGitRes.path;

  const headTarget = await resolveFillHeadTarget({
    realGit,
    headBranch: params.headBranch,
    cwd: params.cwd,
    env: params.env,
  });

  const candidates =
    params.baseBranch !== undefined && params.baseBranch.length > 0
      ? [`origin/${params.baseBranch}`, params.baseBranch]
      : ["origin/HEAD", "origin/main", "origin/master", "main", "master"];

  let revRange = headTarget;
  for (const ref of candidates) {
    const baseSha = await resolveCommitShaOrNull(realGit, ref, params.cwd, params.env);
    if (baseSha !== null) {
      revRange = `${ref}..${headTarget}`;
      break;
    }
  }
  const logRes = await captureCommand(
    realGit,
    ["log", "--format=%B", revRange],
    params.cwd,
    params.env,
  );
  if (logRes.exitCode !== 0) {
    const stderrText = logRes.stderr.trim();
    throw new Error(stderrText.length > 0 ? stderrText : `git log 退出码 ${String(logRes.exitCode)}`);
  }
  return logRes.stdout;
}
