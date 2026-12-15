import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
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

const MAX_STDOUT_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;
const SIGKILL_GRACE_MS = 300;
const POST_KILL_SETTLE_MS = 500;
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

interface GhRunState {
  readonly stdoutChunks: Buffer[];
  readonly stderrChunks: Buffer[];
  stdoutBytes: number;
  stderrBytes: number;
  stdoutOverflow: boolean;
  timedOut: boolean;
  disposed: boolean;
}

function signalPid(targetPid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(targetPid, signal);
    return true;
  } catch (err: unknown) {
    const code = err instanceof Error && "code" in err ? err.code : undefined;
    if (code === "ESRCH" || code === "EPERM") return false;
    throw err;
  }
}

function terminateChildGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return;
  if (!signalPid(-pid, signal)) signalPid(pid, signal);
}

function attachCollectors(
  child: ChildProcessByStdio<null, Readable, Readable>,
  state: GhRunState,
): void {
  child.stdout.on("data", (chunk: Buffer) => {
    if (state.stdoutOverflow) return;
    if (state.stdoutBytes + chunk.length > MAX_STDOUT_BYTES) {
      state.stdoutOverflow = true;
      terminateChildGroup(child.pid, "SIGTERM");
      return;
    }
    state.stdoutChunks.push(chunk);
    state.stdoutBytes += chunk.length;
  });
  child.stderr.on("data", (chunk: Buffer) => {
    const remaining = MAX_STDERR_BYTES - state.stderrBytes;
    if (remaining <= 0) return;
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    state.stderrChunks.push(slice);
    state.stderrBytes += slice.length;
  });
}

function resolveGhClose(state: GhRunState, code: number | null): GithubReadResult {
  if (state.disposed) return { ok: false, reason: "failed" };
  if (state.timedOut) return { ok: false, reason: "timeout" };
  if (state.stdoutOverflow) return { ok: false, reason: "failed" };
  if (code !== 0) {
    const stderrText = Buffer.concat(state.stderrChunks).toString("utf8");
    const reason = classifyGhFailure(code, stderrText);
    if (reason === "failed" && isGhResourceNotFound(stderrText)) {
      return { ok: false, reason, notFound: true };
    }
    return { ok: false, reason };
  }
  return parseGhJsonOutput(Buffer.concat(state.stdoutChunks).toString("utf8"));
}

function cloneReadResult(result: GithubReadResult): GithubReadResult {
  if (!result.ok) return result;
  return { ok: true, data: structuredClone(result.data) };
}

function runGhProcess(params: {
  readonly ghCommand: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly activeCancels: Set<() => void>;
}): Promise<GithubReadResult> {
  return new Promise((resolveResult) => {
    const child = spawn(params.ghCommand, [...params.argv], {
      shell: false,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildGhEnv(),
    });
    const state: GhRunState = {
      stdoutChunks: [], stderrChunks: [], stdoutBytes: 0, stderrBytes: 0,
      stdoutOverflow: false, timedOut: false, disposed: false,
    };
    const timers: NodeJS.Timeout[] = [];
    let settled = false;
    let killing = false;
    const scheduleTimer = (fn: () => void, ms: number): void => {
      const t = setTimeout(fn, ms);
      t.unref();
      timers.push(t);
    };
    const finish = (result: GithubReadResult): void => {
      if (settled) return;
      settled = true;
      params.activeCancels.delete(cancelOnDispose);
      for (const t of timers) clearTimeout(t);
      resolveResult(result);
    };
    const killWithEscalation = (fallbackResult: GithubReadResult): void => {
      if (killing || settled) return;
      killing = true;
      terminateChildGroup(child.pid, "SIGTERM");
      scheduleTimer(() => {
        terminateChildGroup(child.pid, "SIGKILL");
        scheduleTimer(() => { finish(fallbackResult); }, POST_KILL_SETTLE_MS);
      }, SIGKILL_GRACE_MS);
    };
    const cancelOnDispose = (): void => {
      state.disposed = true;
      killWithEscalation({ ok: false, reason: "failed" });
    };
    params.activeCancels.add(cancelOnDispose);
    scheduleTimer(() => {
      state.timedOut = true;
      killWithEscalation({ ok: false, reason: "timeout" });
    }, Math.max(1, params.timeoutMs));

    attachCollectors(child, state);
    child.on("error", (err: NodeJS.ErrnoException) => {
      finish({ ok: false, reason: err.code === "ENOENT" ? "gh_not_found" : "failed" });
    });
    child.on("close", (code) => { finish(resolveGhClose(state, code)); });
  });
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

    const promise = runGhProcess({
      ghCommand: this.ghCommand,
      argv,
      timeoutMs: this.timeoutMs,
      activeCancels: this.activeCancels,
    })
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
