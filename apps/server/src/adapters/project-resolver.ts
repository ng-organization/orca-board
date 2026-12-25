import {
  LOCAL_MACHINE_CODE,
  OTHER_PROJECT_SUMMARY,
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
  /**
   * Why the latest lookup of this folder could not find out its project, as a short token without paths, machine names
   * or command text. `null` when it found out (a project, or definitely no repository) or was never asked.
   */
  lookupUnresolvedReason?(machineCode: MachineCode, cwd: string): string | null;
  clearCache(): void;
  onProjectResolved?(listener: (event: ProjectResolvedNotification) => void): () => void;
  setRetryActiveChecker?(checker: ((machineCode: MachineCode, cwd: string) => boolean) | null): void;
  pruneInactiveRetries?(): void;
  cancelRetry?(machineCode: MachineCode, cwd: string): void;
  cancelRetriesForMachine?(machineCode: MachineCode): void;
  settled?(): Promise<void>;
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
  readonly runLocalGit?: (cwd: string, args: readonly string[], signal?: AbortSignal) => Promise<GitCommandOutcome>;
  readonly resolveLocalRealpath?: (cwd: string) => Promise<string>;
}

interface CacheEntry {
  readonly project: ProjectSummary;
  readonly expiresAtMs: number;
}

interface UnresolvedLookup {
  /** What the board shows until a lookup succeeds. */
  readonly project: ProjectSummary;
  readonly reason: string;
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
  private readonly unresolvedLookups = new Map<string, UnresolvedLookup>();
  private readonly remoteReposByProjectId = new Map<ProjectId, string>();
  private readonly inflight = new Map<string, Promise<ProjectSummary>>();
  private readonly retryStates = new Map<string, RetryState>();
  private readonly resolvedListeners = new Set<(event: ProjectResolvedNotification) => void>();
  private isRetryDirectoryActive: ((machineCode: MachineCode, cwd: string) => boolean) | null = null;
  private readonly disposeController = new AbortController();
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

  /**
   * A project found earlier wins over "could not find out". A repository whose follow-up question failed is shown as
   * found but never confirmed, so it only lasts until a better answer comes.
   */
  private projectWhileUnresolved(key: string, found: ProjectSummary): ProjectSummary {
    const confirmed = this.lastKnownProjects.get(key);
    if (confirmed !== undefined) return confirmed;
    const previous = this.unresolvedLookups.get(key)?.project;
    return !isPersistableProject(found) && previous !== undefined && isPersistableProject(previous) ? previous : found;
  }

  private applyUnresolved(input: ResolveProjectInput, key: string, found: ProjectSummary, reason: string, isBackground: boolean): ProjectSummary {
    const project = this.projectWhileUnresolved(key, found);
    const shownBefore = this.unresolvedLookups.get(key)?.project ?? this.lastKnownProjects.get(key);
    this.unresolvedLookups.set(key, { project, reason });
    this.scheduleRetry(key, input);
    if (isBackground && !projectSummaryEquals(shownBefore, project)) {
      this.notifyResolved({ machineCode: input.machineCode, cwd: input.cwd, project });
    }
    return project;
  }

  private applyOutcome(input: ResolveProjectInput, key: string, outcome: UncachedProjectOutcome, isBackground: boolean): ProjectSummary {
    if (this.disposed) return outcome.project;
    if (outcome.project.kind === "remote_repo" && outcome.normalizedRemote !== undefined) {
      this.remoteReposByProjectId.set(outcome.project.id, outcome.normalizedRemote);
    }
    if (!outcome.cacheable) return this.applyUnresolved(input, key, outcome.project, outcome.failure.reason, isBackground);
    this.unresolvedLookups.delete(key);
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
    if (this.disposed) return Promise.resolve(this.projectWhileUnresolved(key, OTHER_PROJECT_SUMMARY));
    const existing = this.inflight.get(key);
    if (existing !== undefined) return existing;
    const promise = probeProjectOnce({
      ctx: this.probeCtx, machineCode: input.machineCode, hcMachineName: input.hcMachineName,
      cwd: input.cwd, previousReason: this.unresolvedLookups.get(key)?.reason ?? null,
      // Only background revalidations (nobody waits on them) are interrupted with SIGTERM on dispose;
      // foreground lookups let their running git finish and simply stop before starting the next command (#1388).
      ...(isBackground ? { signal: this.disposeController.signal } : {}),
      shouldStop: () => this.disposed,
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
      const project = this.projectWhileUnresolved(key, OTHER_PROJECT_SUMMARY);
      if (!isPersistableProject(project)) this.unresolvedLookups.set(key, { project, reason: "remote_machine_disconnected" });
      return project;
    }
    const pendingRetry = this.retryStates.get(key);
    const unresolved = this.unresolvedLookups.get(key);
    if (pendingRetry !== undefined && unresolved !== undefined) {
      pendingRetry.lastInput = input;
      return unresolved.project;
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

  lookupUnresolvedReason(machineCode: MachineCode, cwd: string): string | null {
    return this.unresolvedLookups.get(makeCacheKey(machineCode, cwd))?.reason ?? null;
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
    this.unresolvedLookups.clear();
    for (const key of [...this.retryStates.keys()]) this.clearRetryState(key);
  }

  async settled(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.allSettled(this.inflight.values());
    }
  }

  dispose(): void {
    this.disposed = true;
    this.disposeController.abort();
    this.isRetryDirectoryActive = null;
    for (const key of [...this.retryStates.keys()]) this.clearRetryState(key);
    this.resolvedListeners.clear();
  }
}

export function createProjectResolver(options: ProjectResolverOptions): ProjectResolverPort {
  return new ProjectResolverImpl(options);
}
