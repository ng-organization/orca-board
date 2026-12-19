import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
  LOCAL_MACHINE_CODE,
  OTHER_PROJECT_SUMMARY,
  type MachineCode,
  type ProjectId,
  type ProjectSummary,
  type RemoteAliases,
} from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "./herdr-actions.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import type { ServerLogger } from "./logger.ts";
import {
  COMMON_DIR_ARGS,
  resolveGitRepositoryProject,
  type GitCommandOutcome,
  type GitRunner,
  type UncachedProjectOutcome,
} from "./project-resolver-git.ts";

const execFileAsync = promisify(execFile);

interface ResolveProjectInput {
  readonly machineCode: MachineCode;
  readonly hcMachineName: string | null;
  readonly cwd: string;
  readonly machineConnected: boolean;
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
}

export interface ProjectResolverOptions {
  readonly herdrClient: HerdrClientPort;
  readonly cacheTtlMs: number;
  readonly remoteExecTimeoutSeconds: number;
  readonly remoteAliases?: RemoteAliases;
  readonly logger: ServerLogger;
  readonly now?: () => number;
  readonly runLocalGit?: (cwd: string, args: readonly string[]) => Promise<GitCommandOutcome>;
  readonly resolveLocalRealpath?: (cwd: string) => Promise<string>;
}

interface CacheEntry {
  readonly project: ProjectSummary;
  readonly expiresAtMs: number;
}

async function defaultRunLocalGit(
  cwd: string,
  args: readonly string[],
): Promise<GitCommandOutcome> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
      timeout: 3000,
      maxBuffer: 256 * 1024,
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    const isGitExit =
      err instanceof Error &&
      "code" in err &&
      typeof err.code === "number" &&
      err.code > 0;
    return { ok: false, kind: isGitExit ? "git_exit" : "transient", reason };
  }
}

async function defaultResolveLocalRealpath(cwd: string): Promise<string> {
  try {
    return await realpath(cwd);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return resolve(cwd);
    }
    throw err;
  }
}

class ProjectResolverImpl implements ProjectResolverPort {
  private readonly options: ProjectResolverOptions;
  private readonly now: () => number;
  private readonly runLocalGit: (cwd: string, args: readonly string[]) => Promise<GitCommandOutcome>;
  private readonly resolveLocalRealpath: (cwd: string) => Promise<string>;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly lastKnownProjects = new Map<string, ProjectSummary>();
  private readonly remoteReposByProjectId = new Map<ProjectId, string>();
  private readonly inflight = new Map<string, Promise<ProjectSummary>>();

  constructor(options: ProjectResolverOptions) {
    this.options = options;
    this.now = options.now ?? (() => Date.now());
    this.runLocalGit = options.runLocalGit ?? defaultRunLocalGit;
    this.resolveLocalRealpath = options.resolveLocalRealpath ?? defaultResolveLocalRealpath;
  }

  private async runRemoteGit(
    machineCode: MachineCode,
    hcMachineName: string,
    cwd: string,
    args: readonly string[],
  ): Promise<GitCommandOutcome> {
    try {
      const result = await this.options.herdrClient.execOnMachine({
        machineName: hcMachineName,
        machineCode,
        cwd,
        argv: ["git", ...args],
        timeoutSeconds: this.options.remoteExecTimeoutSeconds,
      });
      if (result.timed_out) {
        return { ok: false, kind: "transient", reason: "remote_git_timeout" };
      }
      if (result.code === null || result.code === undefined) {
        return { ok: false, kind: "transient", reason: "remote_git_signaled" };
      }
      if (result.code !== 0) {
        return { ok: false, kind: "git_exit", reason: `remote_git_exit_${String(result.code)}` };
      }
      return { ok: true, stdout: result.stdout.toString("utf8").trim() };
    } catch (err: unknown) {
      if (extractHerdrRpcErrorKind(err) === "spawn_failed") {
        return { ok: false, kind: "git_exit", reason: "remote_git_spawn_failed" };
      }
      const reason = err instanceof Error ? err.message : String(err);
      this.options.logger.debug("remote_git_exec_failed", { machineCode, error: err });
      return { ok: false, kind: "transient", reason };
    }
  }

  private fallbackForUnavailable(key: string): UncachedProjectOutcome {
    return {
      project: this.lastKnownProjects.get(key) ?? OTHER_PROJECT_SUMMARY,
      cacheable: false,
    };
  }

  private async resolveWithGitRunner(
    machineCode: MachineCode,
    canonicalCwd: string,
    key: string,
    runGit: GitRunner,
  ): Promise<UncachedProjectOutcome> {
    const commonDirRes = await runGit(canonicalCwd, COMMON_DIR_ARGS);
    if (!commonDirRes.ok) {
      if (commonDirRes.kind === "transient") {
        return this.fallbackForUnavailable(key);
      }
      this.lastKnownProjects.delete(key);
      return { project: OTHER_PROJECT_SUMMARY, cacheable: true };
    }
    if (commonDirRes.stdout.length === 0) {
      this.lastKnownProjects.delete(key);
      return { project: OTHER_PROJECT_SUMMARY, cacheable: true };
    }
    const outcome = await resolveGitRepositoryProject({
      machineCode,
      initialCommonDir: commonDirRes.stdout,
      initialProbeCwd: canonicalCwd,
      ...(this.options.remoteAliases !== undefined
        ? { remoteAliases: this.options.remoteAliases }
        : {}),
      runGit,
    });
    if (!outcome.cacheable) {
      return {
        project: this.lastKnownProjects.get(key) ?? outcome.project,
        cacheable: false,
      };
    }
    return outcome;
  }

  private async resolveLocal(
    input: ResolveProjectInput,
    key: string,
  ): Promise<UncachedProjectOutcome> {
    let canonicalCwd: string;
    try {
      canonicalCwd = await this.resolveLocalRealpath(input.cwd);
    } catch (err: unknown) {
      this.options.logger.warn("local_realpath_failed", {
        machineCode: input.machineCode,
        error: err,
      });
      return this.fallbackForUnavailable(key);
    }
    return this.resolveWithGitRunner(input.machineCode, canonicalCwd, key, this.runLocalGit);
  }

  private resolveRemote(
    input: ResolveProjectInput,
    hcMachineName: string,
    key: string,
  ): Promise<UncachedProjectOutcome> {
    if (!input.machineConnected) {
      return Promise.resolve(this.fallbackForUnavailable(key));
    }
    return this.resolveWithGitRunner(input.machineCode, input.cwd, key, (cwd, args) =>
      this.runRemoteGit(input.machineCode, hcMachineName, cwd, args),
    );
  }

  async resolveProject(input: ResolveProjectInput): Promise<ProjectSummary> {
    const key = `${input.machineCode}::${input.cwd}`;
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.expiresAtMs > this.now()) {
      return cached.project;
    }
    const pending = this.inflight.get(key);
    if (pending !== undefined) return pending;

    const run =
      input.machineCode === LOCAL_MACHINE_CODE || input.hcMachineName === null
        ? this.resolveLocal(input, key)
        : this.resolveRemote(input, input.hcMachineName, key);
    const promise = run
      .then((outcome) => {
        if (outcome.project.kind === "remote_repo" && outcome.normalizedRemote !== undefined) {
          this.remoteReposByProjectId.set(outcome.project.id, outcome.normalizedRemote);
        }
        if (outcome.cacheable) {
          this.cache.set(key, {
            project: outcome.project,
            expiresAtMs: this.now() + this.options.cacheTtlMs,
          });
          if (outcome.project.kind === "other") {
            this.lastKnownProjects.delete(key);
          } else {
            this.lastKnownProjects.set(key, outcome.project);
          }
        }
        return outcome.project;
      })
      .finally(() => {
        this.inflight.delete(key);
      });
    this.inflight.set(key, promise);
    return promise;
  }

  lookupRemoteRepo(projectId: ProjectId): Promise<string | null> {
    return Promise.resolve(this.remoteReposByProjectId.get(projectId) ?? null);
  }

  clearCache(): void {
    this.cache.clear();
    this.lastKnownProjects.clear();
  }
}

export function createProjectResolver(
  options: ProjectResolverOptions,
): ProjectResolverPort {
  return new ProjectResolverImpl(options);
}
