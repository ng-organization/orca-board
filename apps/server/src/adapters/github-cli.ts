import { runGhRawProcess, type GhRawProcessResult } from "./github-cli-process.ts";
import {
  DEFAULT_GITHUB_CLI_TIMEOUT_MS,
  MAX_GITHUB_CLI_TIMEOUT_MS,
  buildGhEnv,
  buildReadApiArgv,
  buildReadJsonArgv,
  classifyGhFailure,
  isGhResourceNotFound,
  parseGhJsonOutput,
  parseGithubRemote,
  resolveGithubCliTimeoutMs,
  type GithubReadResult,
} from "./github-cli-rules.ts";

export {
  DEFAULT_GITHUB_CLI_TIMEOUT_MS,
  MAX_GITHUB_CLI_TIMEOUT_MS,
  buildGhEnv,
  buildReadApiArgv,
  buildReadJsonArgv,
  classifyGhFailure,
  isGhResourceNotFound,
  parseGhJsonOutput,
  parseGithubRemote,
  resolveGithubCliTimeoutMs,
};

const CACHE_PRUNE_THRESHOLD = 128;

export interface GithubCliAdapterOptions {
  readonly ghCommand?: string;
  readonly timeoutMs: number;
  readonly cacheTtlMs: number;
  readonly now?: () => number;
}

export interface GithubCliAdapter {
  readJson(remote: string, args: readonly string[]): Promise<GithubReadResult>;
  readApi(remote: string, path: string): Promise<GithubReadResult>;
  dispose(): void;
}

interface CacheEntry {
  readonly data: unknown;
  readonly expiresAtMs: number;
}

function resolveGhClose(raw: GhRawProcessResult): GithubReadResult {
  if (raw.spawnErrorCode !== undefined) {
    return { ok: false, reason: raw.spawnErrorCode === "ENOENT" ? "gh_not_found" : "failed" };
  }
  if (raw.disposed) return { ok: false, reason: "failed" };
  if (raw.timedOut) return { ok: false, reason: "timeout" };
  if (raw.stdoutOverflow) return { ok: false, reason: "failed" };
  if (raw.exitCode !== 0) {
    const reason = classifyGhFailure(raw.exitCode, raw.stderr);
    if (reason === "failed" && isGhResourceNotFound(raw.stderr)) {
      return { ok: false, reason, notFound: true };
    }
    return { ok: false, reason };
  }
  return parseGhJsonOutput(raw.stdout);
}

function cloneReadResult(result: GithubReadResult): GithubReadResult {
  if (!result.ok) return result;
  return { ok: true, data: structuredClone(result.data) };
}

class GithubCliAdapterImpl implements GithubCliAdapter {
  private readonly ghCommand: string;
  private readonly timeoutMs: number;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<GithubReadResult>>();
  private readonly activeCancels = new Set<() => void>();
  private disposed = false;

  constructor(options: GithubCliAdapterOptions) {
    this.ghCommand = options.ghCommand ?? "gh";
    this.timeoutMs = resolveGithubCliTimeoutMs(options.timeoutMs);
    this.cacheTtlMs = options.cacheTtlMs;
    this.now = options.now ?? (() => Date.now());
  }

  private pruneExpired(nowMs: number): void {
    if (this.cache.size < CACHE_PRUNE_THRESHOLD) return;
    for (const [key, entry] of this.cache.entries()) {
      if (entry.expiresAtMs <= nowMs) this.cache.delete(key);
    }
  }

  private readCached(cacheKey: string, argv: readonly string[]): Promise<GithubReadResult> {
    if (this.disposed) return Promise.resolve({ ok: false, reason: "failed" });
    const nowMs = this.now();
    if (this.cacheTtlMs > 0) {
      const cached = this.cache.get(cacheKey);
      if (cached !== undefined) {
        if (nowMs < cached.expiresAtMs) {
          return Promise.resolve({ ok: true, data: structuredClone(cached.data) });
        }
        this.cache.delete(cacheKey);
      }
    }
    const pending = this.inflight.get(cacheKey);
    if (pending !== undefined) return pending.then(cloneReadResult);

    const promise = runGhRawProcess({
      ghCommand: this.ghCommand,
      argv,
      timeoutMs: this.timeoutMs,
      activeCancels: this.activeCancels,
      failOnStdoutOverflow: true,
    })
      .then(resolveGhClose)
      .then((result) => {
        if (result.ok && this.cacheTtlMs > 0 && !this.disposed) {
          const completedAt = this.now();
          this.pruneExpired(completedAt);
          this.cache.set(cacheKey, { data: result.data, expiresAtMs: completedAt + this.cacheTtlMs });
        }
        return result;
      })
      .finally(() => {
        this.inflight.delete(cacheKey);
      });
    this.inflight.set(cacheKey, promise);
    return promise.then(cloneReadResult);
  }

  readJson(remote: string, args: readonly string[]): Promise<GithubReadResult> {
    if (this.disposed) return Promise.resolve({ ok: false, reason: "failed" });
    const target = parseGithubRemote(remote);
    if (target === null) return Promise.resolve({ ok: false, reason: "not_on_github" });
    const argv = buildReadJsonArgv(args, target.slug);
    if (argv === null) return Promise.resolve({ ok: false, reason: "failed" });
    const cacheKey = JSON.stringify(["json", target.slug, [...args]]);
    return this.readCached(cacheKey, argv);
  }

  readApi(remote: string, path: string): Promise<GithubReadResult> {
    if (this.disposed) return Promise.resolve({ ok: false, reason: "failed" });
    const target = parseGithubRemote(remote);
    if (target === null) return Promise.resolve({ ok: false, reason: "not_on_github" });
    const argv = buildReadApiArgv(path, target);
    if (argv === null) return Promise.resolve({ ok: false, reason: "failed" });
    const resolvedPath = argv[3] ?? "";
    const scopeKey = resolvedPath.startsWith("orgs/") ? `org:${target.owner}` : target.slug;
    const cacheKey = JSON.stringify(["api", scopeKey, resolvedPath]);
    return this.readCached(cacheKey, argv);
  }

  dispose(): void {
    this.disposed = true;
    this.cache.clear();
    for (const cancel of [...this.activeCancels]) {
      cancel();
    }
  }
}

export function createGithubCliAdapter(options: GithubCliAdapterOptions): GithubCliAdapter {
  return new GithubCliAdapterImpl(options);
}
