import { basename, dirname, posix } from "node:path";
import {
  deriveLocalProjectId,
  resolveRemoteOriginIdentity,
  type MachineCode,
  type ProjectSummary,
  type RemoteAliases,
} from "@orca-board/contract";

export type GitCommandOutcome =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly kind: "git_exit"; readonly reason: string }
  | {
      readonly ok: false;
      readonly kind: "transient";
      readonly reason: string;
      readonly durationMs?: number;
    };

export type GitRunner = (
  cwd: string,
  args: readonly string[],
) => Promise<GitCommandOutcome>;

export interface UncachedProjectOutcome {
  readonly project: ProjectSummary;
  readonly cacheable: boolean;
  readonly normalizedRemote?: string;
}

export const COMMON_DIR_ARGS: readonly string[] = [
  "rev-parse",
  "--path-format=absolute",
  "--git-common-dir",
];

const ORIGIN_ARGS: readonly string[] = ["remote", "get-url", "origin"];

const OUTER_WORKTREE_ARGS: readonly string[] = [
  "rev-parse",
  "--is-inside-work-tree",
  "--path-format=absolute",
  "--git-common-dir",
];

export const MAX_REPO_RESOLUTION_HOPS = 6;

function normalizeDisplayName(dirPath: string): string {
  const trimmed = dirPath.replace(/[\\/]+$/u, "");
  if (trimmed.length === 0) return "root";
  const base = posix.basename(trimmed.replaceAll("\\", "/"));
  return base.length > 0 ? base.slice(0, 200) : basename(trimmed).slice(0, 200);
}

function deriveRepoRootFromCommonDir(commonDir: string): string {
  const cleaned = commonDir.trim().replace(/[\\/]+$/u, "");
  if (cleaned.endsWith("/.git") || cleaned.endsWith("\\.git")) {
    return dirname(cleaned);
  }
  return cleaned;
}

function extractRemoteProjectName(rawOriginUrl: string): string {
  const trimmed = rawOriginUrl.trim();
  const parsed = trimmed.includes("://") ? URL.parse(trimmed) : null;
  const colonIdx = trimmed.indexOf(":");
  const rawPath =
    parsed !== null
      ? parsed.pathname
      : colonIdx === -1
        ? trimmed
        : trimmed.slice(colonIdx + 1);
  const stripped = rawPath.replace(/^\/+/u, "").replace(/\/+$/u, "");
  const lower = stripped.toLowerCase();
  const withoutGit =
    lower.endsWith(".git") && !lower.endsWith("/.git") && lower !== ".git"
      ? stripped.slice(0, -".git".length)
      : stripped;
  const slashIdx = withoutGit.lastIndexOf("/");
  return (slashIdx === -1 ? withoutGit : withoutGit.slice(slashIdx + 1)).slice(0, 200);
}

function buildLocalProjectSummary(
  machineCode: MachineCode,
  canonicalPath: string,
): ProjectSummary {
  return {
    kind: "local",
    id: deriveLocalProjectId(machineCode, canonicalPath),
    machineCode,
    name: normalizeDisplayName(canonicalPath),
  };
}

function decodePercentEscapes(rawPath: string): string {
  return rawPath.replace(/(?:%[0-9A-Fa-f]{2})+/gu, (seq) => {
    const bytes = new Uint8Array(seq.length / 3);
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Number.parseInt(seq.slice(i * 3 + 1, i * 3 + 3), 16);
    }
    return Buffer.from(bytes).toString("utf8");
  });
}

function parseFileUrlTarget(trimmed: string): string | null {
  const parsed = URL.parse(trimmed);
  if (
    parsed === null ||
    parsed.protocol !== "file:" ||
    (parsed.hostname.length > 0 && parsed.hostname.toLowerCase() !== "localhost") ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0
  ) {
    return null;
  }
  const decoded = decodePercentEscapes(parsed.pathname);
  return decoded.length > 0 ? posix.resolve(decoded) : null;
}

export function parseLocalOriginTarget(
  rawOriginUrl: string,
  repoRoot: string,
): string | null {
  const trimmed = rawOriginUrl.trim();
  if (
    trimmed.length === 0 ||
    trimmed.startsWith("-") ||
    trimmed.includes("\0") ||
    /[\r\n]/u.test(trimmed) ||
    /^[A-Za-z]:[\\/]/u.test(trimmed)
  ) {
    return null;
  }
  if (/^file:\/\//iu.test(trimmed)) {
    return parseFileUrlTarget(trimmed);
  }
  if (trimmed.includes("://")) {
    return null;
  }
  // Git treats `host:path` as SSH unless `/` precedes `:` (local POSIX path).
  const colonIdx = trimmed.indexOf(":");
  const slashIdx = trimmed.indexOf("/");
  if (colonIdx !== -1 && (slashIdx === -1 || colonIdx < slashIdx)) {
    return null;
  }
  return posix.resolve(repoRoot, trimmed);
}

function parseOuterWorktreeOutput(stdout: string): string | null {
  const newlineIdx = stdout.indexOf("\n");
  if (newlineIdx === -1) return null;
  const insideWorkTree = stdout.slice(0, newlineIdx).trim();
  if (insideWorkTree !== "true") return null;
  const commonDir = stdout.slice(newlineIdx + 1).trim();
  return commonDir.length > 0 ? commonDir : null;
}

type StepResult =
  | { readonly done: true; readonly outcome: UncachedProjectOutcome }
  | { readonly done: false; readonly nextRepoRoot: string; readonly nextProbeCwd: string };

function doneLocalStep(
  machineCode: MachineCode,
  canonicalPath: string,
  cacheable: boolean,
): StepResult {
  return {
    done: true,
    outcome: {
      project: buildLocalProjectSummary(machineCode, canonicalPath),
      cacheable,
    },
  };
}

function advanceIfUnvisited(params: {
  readonly machineCode: MachineCode;
  readonly initialRepoRoot: string;
  readonly nextRepoRoot: string;
  readonly visitedRepoRoots: ReadonlySet<string>;
}): StepResult {
  if (params.visitedRepoRoots.has(params.nextRepoRoot)) {
    return doneLocalStep(params.machineCode, params.initialRepoRoot, true);
  }
  return {
    done: false,
    nextRepoRoot: params.nextRepoRoot,
    nextProbeCwd: params.nextRepoRoot,
  };
}

type TargetRepoCheck = "repo" | "not_repo" | "transient";

async function verifyLocalTargetIsRepo(
  probeCwd: string,
  localTarget: string,
  runGit: GitRunner,
): Promise<TargetRepoCheck> {
  // Run `--resolve-git-dir` from an existing `probeCwd` so missing paths exit 128 in git
  // rather than failing remote exec spawn, and plain subdirectories inside an outer repo
  // do not walk up to the outer repository.
  const dotGitRes = await runGit(probeCwd, [
    "rev-parse",
    "--resolve-git-dir",
    posix.join(localTarget, ".git"),
  ]);
  if (!dotGitRes.ok && dotGitRes.kind === "transient") return "transient";
  if (dotGitRes.ok && dotGitRes.stdout.length > 0) return "repo";

  const directRes = await runGit(probeCwd, ["rev-parse", "--resolve-git-dir", localTarget]);
  if (!directRes.ok && directRes.kind === "transient") return "transient";
  return directRes.ok && directRes.stdout.length > 0 ? "repo" : "not_repo";
}

interface StepContext {
  readonly machineCode: MachineCode;
  readonly initialRepoRoot: string;
  readonly currentRepoRoot: string;
  readonly hops: number;
  readonly maxHops: number;
  readonly visitedRepoRoots: ReadonlySet<string>;
  readonly remoteAliases: RemoteAliases | undefined;
  readonly runGit: GitRunner;
}

async function resolveOriginStep(ctx: StepContext, originUrl: string): Promise<StepResult> {
  const remote = resolveRemoteOriginIdentity(originUrl, ctx.remoteAliases);
  if (remote !== null) {
    const project: ProjectSummary = {
      kind: "remote_repo",
      id: remote.id,
      machineCode: null,
      name: remote.aliasName ?? extractRemoteProjectName(originUrl),
    };
    return {
      done: true,
      outcome: { project, cacheable: true, normalizedRemote: remote.canonicalRemote },
    };
  }
  const localTarget = parseLocalOriginTarget(originUrl, ctx.currentRepoRoot);
  if (localTarget === null || ctx.hops >= ctx.maxHops) {
    return doneLocalStep(ctx.machineCode, ctx.currentRepoRoot, true);
  }
  const check = await verifyLocalTargetIsRepo(ctx.currentRepoRoot, localTarget, ctx.runGit);
  if (check === "transient") return doneLocalStep(ctx.machineCode, ctx.initialRepoRoot, false);
  if (check === "not_repo") return doneLocalStep(ctx.machineCode, ctx.currentRepoRoot, true);

  const targetRes = await ctx.runGit(localTarget, COMMON_DIR_ARGS);
  if (!targetRes.ok && targetRes.kind === "transient") {
    return doneLocalStep(ctx.machineCode, ctx.initialRepoRoot, false);
  }
  if (!targetRes.ok || targetRes.stdout.length === 0) {
    return doneLocalStep(ctx.machineCode, ctx.currentRepoRoot, true);
  }
  return advanceIfUnvisited({
    machineCode: ctx.machineCode,
    initialRepoRoot: ctx.initialRepoRoot,
    nextRepoRoot: deriveRepoRootFromCommonDir(targetRes.stdout),
    visitedRepoRoots: ctx.visitedRepoRoots,
  });
}

async function resolveOuterRepoStep(ctx: StepContext): Promise<StepResult> {
  const parentDir = posix.dirname(ctx.currentRepoRoot.replaceAll("\\", "/"));
  if (parentDir === ctx.currentRepoRoot || parentDir.length === 0 || ctx.hops >= ctx.maxHops) {
    return doneLocalStep(ctx.machineCode, ctx.currentRepoRoot, true);
  }
  const outerRes = await ctx.runGit(parentDir, OUTER_WORKTREE_ARGS);
  if (!outerRes.ok && outerRes.kind === "transient") {
    return doneLocalStep(ctx.machineCode, ctx.initialRepoRoot, false);
  }
  const outerCommonDir = outerRes.ok ? parseOuterWorktreeOutput(outerRes.stdout) : null;
  if (outerCommonDir === null) {
    return doneLocalStep(ctx.machineCode, ctx.currentRepoRoot, true);
  }
  return advanceIfUnvisited({
    machineCode: ctx.machineCode,
    initialRepoRoot: ctx.initialRepoRoot,
    nextRepoRoot: deriveRepoRootFromCommonDir(outerCommonDir),
    visitedRepoRoots: ctx.visitedRepoRoots,
  });
}

export async function resolveGitRepositoryProject(params: {
  readonly machineCode: MachineCode;
  readonly initialCommonDir: string;
  readonly initialProbeCwd: string;
  readonly remoteAliases?: RemoteAliases;
  readonly runGit: GitRunner;
  readonly maxHops?: number;
}): Promise<UncachedProjectOutcome> {
  const maxHops = params.maxHops ?? MAX_REPO_RESOLUTION_HOPS;
  const initialRepoRoot = deriveRepoRootFromCommonDir(params.initialCommonDir);
  let currentRepoRoot = initialRepoRoot;
  let currentProbeCwd = params.initialProbeCwd;
  const visitedRepoRoots = new Set<string>([initialRepoRoot]);

  for (let hops = 0; hops <= maxHops; hops += 1) {
    const originRes = await params.runGit(currentProbeCwd, ORIGIN_ARGS);
    if (!originRes.ok && originRes.kind === "transient") {
      return { project: buildLocalProjectSummary(params.machineCode, initialRepoRoot), cacheable: false };
    }
    const originUrl = originRes.ok && originRes.stdout.length > 0 ? originRes.stdout.trim() : null;
    const ctx: StepContext = {
      machineCode: params.machineCode,
      initialRepoRoot,
      currentRepoRoot,
      hops,
      maxHops,
      visitedRepoRoots,
      remoteAliases: params.remoteAliases,
      runGit: params.runGit,
    };
    const step =
      originUrl !== null ? await resolveOriginStep(ctx, originUrl) : await resolveOuterRepoStep(ctx);
    if (step.done) return step.outcome;
    visitedRepoRoots.add(step.nextRepoRoot);
    currentRepoRoot = step.nextRepoRoot;
    currentProbeCwd = step.nextProbeCwd;
  }
  return { project: buildLocalProjectSummary(params.machineCode, currentRepoRoot), cacheable: true };
}
