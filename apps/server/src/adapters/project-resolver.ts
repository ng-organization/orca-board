import {
  LOCAL_MACHINE_CODE,
  OTHER_PROJECT_SUMMARY,
  RESOLVING_PROJECT_SUMMARY,
  type MachineCode,
  type ProjectId,
  type ProjectSummary,
  type RemoteAliases,
} from "@orca-board/contract";
import type { HerdrClientPort } from "./herdr-types.ts";
import type { ServerLogger } from "./logger.ts";
import {
  DEFAULT_RETRY_BACKOFF_MS,
  computeRetryDelayMs,
  hydratePersistedProjectCache,
  isPersistableProject,
  projectSummaryEquals,
  type ProjectResolutionCacheStore,
} from "./project-resolver-diagnostics.ts";
import type { GitCommandOutcome, UncachedProjectOutcome } from "./project-resolver-git.ts";
import {
  defaultResolveLocalRealpath,
  defaultRunLocalGit,
  probeProjectOnce,
  type GitProbeContext,
} from "./project-resolver-runner.ts";

interface ResolveProjectInput {
  readonly machineCode: MachineCode;
  readonly hcMachineName: string | null;
  readonly cwd: string;
  readonly machineConnected: boolean;
}

interface ProjectResolvedNotification {
  readonly machineCode: MachineCode;
  readonly cwd: string;
  readonly project: ProjectSummary;
}

export interface ProjectResolverPort {
  resolveProject(input: ResolveProjectInput): Promise<ProjectSummary>;
  /**
   * Returns the normalized remote URL (e.g. `github.com/<owner>/<repo>`) for a
   * `remote_repo` project ID. Only projects previously resolved by this resolver
   * instance can be looked up; local projects, `"other"`, and unseen IDs return `null`.
   */
  lookupRemoteRepo(projectId: ProjectId): Promise<string | null>;
  clearCache(): void;
  onProjectResolved?(listener: (event: ProjectResolvedNotification) => void): () => void;
  setRetryActiveChecker?(checker: ((machineCode: MachineCode, cwd: string) => boolean) | null): void;
  pruneInactiveRetries?(): void;
  cancelRetry?(machineCode: MachineCode, cwd: string): void;
  cancelRetriesForMachine?(machineCode: MachineCode): void;
  dispose?(): void;
}

export interface ProjectResolverOptions {
  readonly herdrClient: HerdrClientPort;
  readonly cacheTtlMs: number;
  readonly remoteExecTimeoutSeconds: number;
  readonly remoteAliases?: RemoteAliases;
  readonly store?: ProjectResolutionCacheStore;
  readonly logger: ServerLogger;
  readonly now?: () => number;
  readonly random?: () => number;
  readonly retryBackoffMs?: readonly number[];
  readonly runLocalGit?: (cwd: string, args: readonly string[]) => Promise<GitCommandOutcome>;
  readonly resolveLocalRealpath?: (cwd: string) => Promise<string>;
}

interface CacheEntry {
  readonly project: ProjectSummary;
  readonly expiresAtMs: number;
}

interface RetryState {
  attempt: number;
  timer: NodeJS.Timeout | null;
  lastInput: ResolveProjectInput;
}

function makeCacheKey(machineCode: MachineCode, cwd: string): string {
  return `${machineCode}::${cwd}`;
}

class ProjectResolverImpl implements ProjectResolverPort {
  private readonly options: ProjectResolverOptions;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly retryBackoffMs: readonly number[];
  private readonly probeCtx: GitProbeContext;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly lastKnownProjects = new Map<string, ProjectSummary>();
  private readonly remoteReposByProjectId = new Map<ProjectId, string>();
  private readonly inflight = new Map<string, Promise<ProjectSummary>>();
  private readonly retryStates = new Map<string, RetryState>();
  private readonly resolvedListeners = new Set<(event: ProjectResolvedNotification) => void>();
  private isRetryDirectoryActive: ((machineCode: MachineCode, cwd: string) => boolean) | null = null;
  private disposed = false;

  constructor(options: ProjectResolverOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.random = options.random ?? (() => Math.random());
    this.retryBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
    this.probeCtx = {
      herdrClient: options.herdrClient,
      remoteExecTimeoutSeconds: options.remoteExecTimeoutSeconds,
      remoteAliases: options.remoteAliases,
      logger: options.logger,
      now: this.now,
      runLocalGit: options.runLocalGit ?? defaultRunLocalGit,
      resolveLocalRealpath: options.resolveLocalRealpath ?? defaultResolveLocalRealpath,
    };
    if (options.store !== undefined) {
      hydratePersistedProjectCache({
        store: options.store,
        remoteAliases: options.remoteAliases,
        lastKnownProjects: this.lastKnownProjects,
        remoteReposByProjectId: this.remoteReposByProjectId,
      });
    }
  }

  private clearRetryState(key: string): void {
    const existing = this.retryStates.get(key);
    if (existing === undefined) return;
    if (existing.timer !== null) clearTimeout(existing.timer);
    this.retryStates.delete(key);
  }

  private runBackgroundAttempt(input: ResolveProjectInput, key: string): void {
    void this.runAttempt(input, key, true).then(
      () => undefined,
      (err: unknown) => {
        this.options.logger.warn("project_background_resolve_failed", {
          machineCode: input.machineCode,
          reason: err instanceof Error ? err.name : "background_resolve_error",
        });
      },
    );
  }

  private isDirectoryStillActive(input: ResolveProjectInput): boolean {
    if (this.disposed) return false;
    if (input.machineCode !== LOCAL_MACHINE_CODE && !input.machineConnected) return false;
    return this.isRetryDirectoryActive === null || this.isRetryDirectoryActive(input.machineCode, input.cwd);
  }

  private scheduleRetry(key: string, input: ResolveProjectInput): void {
    if (!this.isDirectoryStillActive(input)) {
      this.clearRetryState(key);
      return;
    }
    const existing = this.retryStates.get(key);
    if (existing?.timer !== null && existing?.timer !== undefined) clearTimeout(existing.timer);
    const attempt = (existing?.attempt ?? 0) + 1;
    const delayMs = computeRetryDelayMs(attempt, this.retryBackoffMs, this.random);
    const state: RetryState = { attempt, timer: null, lastInput: input };
    const timer = setTimeout(() => {
      state.timer = null;
      if (this.retryStates.get(key) !== state) return;
      if (!this.isDirectoryStillActive(state.lastInput)) {
        this.clearRetryState(key);
        return;
      }
      this.runBackgroundAttempt(state.lastInput, key);
    }, delayMs);
    timer.unref();
    state.timer = timer;
    this.retryStates.set(key, state);
  }

  private persistDefinitiveOutcome(input: ResolveProjectInput, outcome: UncachedProjectOutcome): void {
    if (this.options.store === undefined) return;
    if (isPersistableProject(outcome.project)) {
      this.options.store.upsertProjectResolutionCache({
        machineCode: input.machineCode, cwd: input.cwd, project: outcome.project,
        normalizedRemote: outcome.normalizedRemote ?? null, updatedAt: new Date(this.now()).toISOString(),
      });
      return;
    }
    this.options.store.deleteProjectResolutionCache(input.machineCode, input.cwd);
  }

  private notifyResolved(notification: ProjectResolvedNotification): void {
    for (const listener of this.resolvedListeners) {
      try {
        listener(notification);
      } catch (err: unknown) {
        this.options.logger.warn("project_resolved_listener_failed", {
          machineCode: notification.machineCode,
          reason: err instanceof Error ? err.name : "listener_error",
        });
      }
    }
  }

  private applyOutcome(input: ResolveProjectInput, key: string, outcome: UncachedProjectOutcome, isBackground: boolean): ProjectSummary {
    if (this.disposed) return outcome.project;
    if (outcome.project.kind === "remote_repo" && outcome.normalizedRemote !== undefined) {
      this.remoteReposByProjectId.set(outcome.project.id, outcome.normalizedRemote);
    }
    if (!outcome.cacheable) {
      if (input.machineCode === LOCAL_MACHINE_CODE || input.machineConnected) this.scheduleRetry(key, input);
      else this.clearRetryState(key);
      return outcome.project;
    }
    const prevLastKnown = this.lastKnownProjects.get(key);
    const wasRetrying = this.retryStates.has(key);
    this.clearRetryState(key);
    this.cache.set(key, { project: outcome.project, expiresAtMs: this.now() + this.options.cacheTtlMs });
    if (outcome.project.kind === "other") this.lastKnownProjects.delete(key);
    else this.lastKnownProjects.set(key, outcome.project);
    this.persistDefinitiveOutcome(input, outcome);
    if (isBackground && (wasRetrying || !projectSummaryEquals(prevLastKnown, outcome.project))) {
      this.notifyResolved({ machineCode: input.machineCode, cwd: input.cwd, project: outcome.project });
    }
    return outcome.project;
  }

  private runAttempt(input: ResolveProjectInput, key: string, isBackground: boolean): Promise<ProjectSummary> {
    const existing = this.inflight.get(key);
    if (existing !== undefined) return existing;
    const promise = probeProjectOnce({
      ctx: this.probeCtx, machineCode: input.machineCode, hcMachineName: input.hcMachineName,
      cwd: input.cwd, machineConnected: input.machineConnected, lastKnown: this.lastKnownProjects.get(key),
    })
      .then((outcome) => this.applyOutcome(input, key, outcome, isBackground))
      .finally(() => { this.inflight.delete(key); });
    this.inflight.set(key, promise);
    return promise;
  }

  async resolveProject(input: ResolveProjectInput): Promise<ProjectSummary> {
    const key = makeCacheKey(input.machineCode, input.cwd);
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.expiresAtMs > this.now()) {
      return cached.project;
    }
    if (input.machineCode !== LOCAL_MACHINE_CODE && !input.machineConnected) {
      this.clearRetryState(key);
      return this.lastKnownProjects.get(key) ?? OTHER_PROJECT_SUMMARY;
    }
    const pendingRetry = this.retryStates.get(key);
    if (pendingRetry !== undefined) {
      pendingRetry.lastInput = input;
      return this.lastKnownProjects.get(key) ?? RESOLVING_PROJECT_SUMMARY;
    }
    const lastKnown = this.lastKnownProjects.get(key);
    if (lastKnown !== undefined) {
      if (!this.disposed && !this.inflight.has(key)) {
        this.runBackgroundAttempt(input, key);
      }
      return lastKnown;
    }
    return this.runAttempt(input, key, false);
  }

  lookupRemoteRepo(projectId: ProjectId): Promise<string | null> {
    return Promise.resolve(this.remoteReposByProjectId.get(projectId) ?? null);
  }

  onProjectResolved(listener: (event: ProjectResolvedNotification) => void): () => void {
    this.resolvedListeners.add(listener);
    return () => { this.resolvedListeners.delete(listener); };
  }

  setRetryActiveChecker(checker: ((machineCode: MachineCode, cwd: string) => boolean) | null): void {
    this.isRetryDirectoryActive = checker;
  }

  pruneInactiveRetries(): void {
    for (const [key, state] of [...this.retryStates.entries()]) {
      if (!this.isDirectoryStillActive(state.lastInput)) this.clearRetryState(key);
    }
  }

  cancelRetry(machineCode: MachineCode, cwd: string): void {
    this.clearRetryState(makeCacheKey(machineCode, cwd));
  }

  cancelRetriesForMachine(machineCode: MachineCode): void {
    const prefix = `${machineCode}::`;
    for (const key of [...this.retryStates.keys()]) {
      if (key.startsWith(prefix)) this.clearRetryState(key);
    }
  }

  clearCache(): void {
    this.cache.clear();
    this.lastKnownProjects.clear();
    for (const key of [...this.retryStates.keys()]) this.clearRetryState(key);
  }

  dispose(): void {
    this.disposed = true;
    this.isRetryDirectoryActive = null;
    for (const key of [...this.retryStates.keys()]) this.clearRetryState(key);
    this.resolvedListeners.clear();
  }
}

export function createProjectResolver(
  options: ProjectResolverOptions,
): ProjectResolverPort {
  return new ProjectResolverImpl(options);
}
