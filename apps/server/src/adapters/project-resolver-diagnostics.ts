import {
  deriveRemoteProjectIdFromNormalized,
  extractNormalizedRemoteName,
  resolveCanonicalNormalizedRemote,
  type MachineCode,
  type ProjectId,
  type ProjectSummary,
  type RemoteAliases,
} from "@orca-board/contract";
import type { ServerLogger } from "./logger.ts";
import type {
  PersistedProjectSummary,
  ProjectResolutionCacheStore,
} from "./project-resolution-cache.ts";

export type { ProjectResolutionCacheStore };

/**
 * Exponential backoff delays (ms) for transient git project-resolution failures:
 * fast initial recovery (1s, 1.5s, 2.5s, 4s...) ramping smoothly up to 30s so
 * high-load hosts are not hammered while short transient spikes heal quickly.
 */
export const DEFAULT_RETRY_BACKOFF_MS: readonly number[] = [
  1_000, 1_500, 2_500, 4_000, 6_000, 10_000, 15_000, 30_000,
];

const SAFE_REASON_TOKEN_RE = /^[A-Za-z0-9_.:-]+$/u;

export function classifyLocalGitError(err: unknown): {
  readonly kind: "git_exit" | "transient";
  readonly reason: string;
} {
  const killed =
    err instanceof Error && "killed" in err && err.killed === true;
  const signal =
    err instanceof Error && "signal" in err && typeof err.signal === "string"
      ? err.signal
      : null;
  const rawCode =
    err instanceof Error && "code" in err ? err.code : null;
  if (killed || rawCode === "ETIMEDOUT") {
    return { kind: "transient", reason: "local_git_timeout" };
  }
  if (signal !== null && SAFE_REASON_TOKEN_RE.test(signal)) {
    return { kind: "transient", reason: `local_git_signal_${signal}` };
  }
  if (typeof rawCode === "number" && rawCode > 0) {
    // POSIX 128 + signal (e.g. 137 SIGKILL, 143 SIGTERM) means the child was terminated externally, not a git repo exit (128).
    if (rawCode > 128) {
      return { kind: "transient", reason: `local_git_exit_signal_${String(rawCode - 128)}` };
    }
    return { kind: "git_exit", reason: `local_git_exit_${String(rawCode)}` };
  }
  if (typeof rawCode === "string" && SAFE_REASON_TOKEN_RE.test(rawCode)) {
    return { kind: "transient", reason: `local_git_error_${rawCode}` };
  }
  return { kind: "transient", reason: "local_git_transient_error" };
}

/**
 * Whether git's (English) error text is a definite "there is none" to the question asked by `args`.
 * The exit code cannot tell: a plain folder, a missing folder and a broken repository all exit 128.
 * `(or any` is part of the match because a dangling `.git` file is reported as `not a git repository: <path>`.
 */
export function isDefiniteGitNo(args: readonly string[], stderr: string): boolean {
  if (args.includes("get-url")) return /^(?:error|fatal): No such remote\b/mu.test(stderr);
  if (args.includes("--resolve-git-dir")) return /^fatal: not a gitdir\b/mu.test(stderr);
  return /^fatal: not a git repository \(or any /mu.test(stderr);
}

const TRANSIENT_REALPATH_CODES: ReadonlySet<string> = new Set([
  "EMFILE",
  "ENFILE",
  "EIO",
  "EAGAIN",
  "EBUSY",
  "EINTR",
  "ENOMEM",
  "ETIMEDOUT",
]);

export function classifyRealpathError(err: unknown): {
  readonly kind: "permanent" | "transient";
  readonly reason: string;
} {
  const code =
    err instanceof Error && "code" in err && typeof err.code === "string"
      ? err.code
      : null;
  const reason =
    code !== null && SAFE_REASON_TOKEN_RE.test(code)
      ? `local_realpath_${code}`
      : "local_realpath_failed";
  if (code !== null && TRANSIENT_REALPATH_CODES.has(code)) {
    return { kind: "transient", reason };
  }
  return { kind: "permanent", reason };
}

type LookupScope = "local" | "remote";

/** Never lets arbitrary messages (which may include host paths) reach diagnostic logs or callers. */
export function sanitizeLookupReason(raw: string, scope: LookupScope): string {
  const fallback = scope === "local" ? "local_git_transient_error" : "remote_git_transient_error";
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 80) return fallback;
  if (!SAFE_REASON_TOKEN_RE.test(trimmed)) return fallback;
  return trimmed;
}

export function logGitTransientFailure(params: {
  readonly logger: ServerLogger;
  readonly machineCode: MachineCode;
  readonly scope: LookupScope;
  readonly reason: string;
  readonly durationMs: number;
}): void {
  const durationMs =
    Number.isFinite(params.durationMs) && params.durationMs >= 0
      ? Math.round(params.durationMs)
      : 0;
  params.logger.warn("project_git_transient_failure", {
    machineCode: params.machineCode,
    scope: params.scope,
    reason: sanitizeLookupReason(params.reason, params.scope),
    durationMs,
  });
}

export function computeRetryDelayMs(
  attempt: number,
  schedule: readonly number[],
  random: () => number,
): number {
  const list = schedule.length > 0 ? schedule : DEFAULT_RETRY_BACKOFF_MS;
  const idx = Math.min(Math.max(0, attempt - 1), list.length - 1);
  const baseMs = list[idx] ?? 1_000;
  if (baseMs <= 0) return 0;
  // Bounded 90%..100% jitter spreads concurrent retries without exceeding the schedule step.
  const factor = 0.9 + Math.min(1, Math.max(0, random())) * 0.1;
  return Math.max(1, Math.floor(baseMs * factor));
}

export function isPersistableProject(
  project: ProjectSummary,
): project is PersistedProjectSummary {
  return project.kind === "remote_repo" || project.kind === "local";
}

export function projectSummaryEquals(
  a: ProjectSummary | undefined,
  b: ProjectSummary,
): boolean {
  return (
    a !== undefined &&
    a.kind === b.kind &&
    a.id === b.id &&
    a.machineCode === b.machineCode &&
    a.name === b.name
  );
}

export function hydratePersistedProjectCache(params: {
  readonly store: ProjectResolutionCacheStore;
  readonly remoteAliases: RemoteAliases | undefined;
  readonly lastKnownProjects: Map<string, ProjectSummary>;
  readonly remoteReposByProjectId: Map<ProjectId, string>;
}): void {
  for (const entry of params.store.listProjectResolutionCache()) {
    const key = `${entry.machineCode}::${entry.cwd}`;
    if (entry.project.kind === "remote_repo" && entry.normalizedRemote !== null) {
      const canonicalRemote = resolveCanonicalNormalizedRemote(
        entry.normalizedRemote,
        params.remoteAliases,
      );
      const id = deriveRemoteProjectIdFromNormalized(canonicalRemote);
      const name =
        canonicalRemote === entry.normalizedRemote
          ? entry.project.name
          : extractNormalizedRemoteName(canonicalRemote);
      const project: ProjectSummary = {
        kind: "remote_repo",
        id,
        machineCode: null,
        name,
      };
      params.lastKnownProjects.set(key, project);
      params.remoteReposByProjectId.set(id, canonicalRemote);
      continue;
    }
    params.lastKnownProjects.set(key, entry.project);
  }
}
