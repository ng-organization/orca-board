import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import {
  LOCAL_MACHINE_CODE,
  OTHER_PROJECT_SUMMARY,
  RESOLVING_PROJECT_SUMMARY,
  type MachineCode,
  type RemoteAliases,
} from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "./herdr-actions.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import type { ServerLogger } from "./logger.ts";
import {
  classifyLocalGitError,
  classifyRealpathError,
  isDefiniteGitNo,
  logGitTransientFailure,
  sanitizeLookupReason,
} from "./project-resolver-diagnostics.ts";
import {
  COMMON_DIR_ARGS,
  resolveGitRepositoryProject,
  type GitCommandOutcome,
  type GitLookupFailure,
  type GitRunner,
  type UncachedProjectOutcome,
} from "./project-resolver-git.ts";

function classifyLocalGitExit(stderr: string, args: readonly string[], reason: string): GitCommandOutcome {
  if (isDefiniteGitNo(args, stderr)) return { ok: false, kind: "git_exit", reason };
  const cwdMissing = /^fatal: cannot change to '.*': No such file or directory$/msu.test(stderr);
  return { ok: false, kind: "unresolved", reason: cwdMissing ? "local_git_cwd_missing" : reason };
}

function classifyLocalGitRunError(
  err: unknown,
  stderr: string,
  args: readonly string[],
  durationMs: number,
): GitCommandOutcome {
  const classified = classifyLocalGitError(err);
  if (classified.kind === "git_exit") {
    return classifyLocalGitExit(stderr, args, classified.reason);
  }
  return { ok: false, kind: "transient", reason: classified.reason, durationMs };
}

function abortedCommandOutcome(scope: "local" | "remote", durationMs: number): GitLookupFailure {
  return { ok: false, kind: "transient", reason: `${scope}_git_aborted`, durationMs };
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export function defaultRunLocalGit(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<GitCommandOutcome> {
  if (isAborted(signal)) {
    return Promise.resolve(abortedCommandOutcome("local", 0));
  }
  const startedMs = Date.now();
  // Do not pass `signal` to `execFile`: Node rejects with AbortError before the child finishes exiting.
  // Send SIGTERM manually and resolve only inside `execFile`'s callback after the child exits.
  return new Promise<GitCommandOutcome>((resolvePromise) => {
    let finished = false;
    let aborted = false;
    const onSpawn = (): void => {
      if (!finished && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
      }
    };
    const child = execFile(
      "git",
      ["-C", cwd, ...args],
      {
        timeout: 3000,
        maxBuffer: 256 * 1024,
        // Failures are told apart by git's error text, so its language must not depend on the machine.
        env: { ...process.env, LC_ALL: "C" },
      },
      (err, stdout, stderr) => {
        finished = true;
        child.removeListener("spawn", onSpawn);
        signal?.removeEventListener("abort", onAbort);
        const durationMs = Math.max(0, Date.now() - startedMs);
        if (aborted) {
          resolvePromise(abortedCommandOutcome("local", durationMs));
          return;
        }
        if (err !== null) {
          resolvePromise(classifyLocalGitRunError(err, stderr, args, durationMs));
          return;
        }
        resolvePromise({ ok: true, stdout: stdout.trim() });
      },
    );
    const onAbort = (): void => {
      if (finished || aborted) return;
      aborted = true;
      if (child.exitCode === null && child.signalCode === null) {
        if (child.pid === undefined) {
          child.once("spawn", onSpawn);
        } else {
          child.kill("SIGTERM");
        }
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (isAborted(signal)) onAbort();
  });
}

export async function defaultResolveLocalRealpath(cwd: string): Promise<string> {
  try {
    return await realpath(cwd);
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") {
      return resolve(cwd);
    }
    throw err;
  }
}

export interface GitProbeContext {
  readonly herdrClient: HerdrClientPort;
  readonly remoteExecTimeoutSeconds: number;
  readonly remoteAliases: RemoteAliases | undefined;
  readonly logger: ServerLogger;
  readonly now: () => number;
  readonly runLocalGit: (cwd: string, args: readonly string[], signal?: AbortSignal) => Promise<GitCommandOutcome>;
  readonly resolveLocalRealpath: (cwd: string) => Promise<string>;
}

interface StopSignal {
  readonly signal?: AbortSignal;
  readonly shouldStop?: () => boolean;
}

function isStopped(stop: StopSignal): boolean {
  return isAborted(stop.signal) || stop.shouldStop?.() === true;
}

async function executeLocalGit(
  ctx: GitProbeContext,
  cwd: string,
  args: readonly string[],
  stop: StopSignal,
): Promise<GitCommandOutcome> {
  const startedMs = ctx.now();
  const outcome = await ctx.runLocalGit(cwd, args, stop.signal);
  if (!outcome.ok && outcome.kind === "transient" && !isStopped(stop)) {
    logGitTransientFailure({
      logger: ctx.logger,
      machineCode: LOCAL_MACHINE_CODE,
      scope: "local",
      reason: outcome.reason,
      durationMs: outcome.durationMs ?? Math.max(0, ctx.now() - startedMs),
    });
  }
  return outcome;
}

function remoteTransientOutcome(
  ctx: GitProbeContext,
  machineCode: MachineCode,
  reason: string,
  durationMs: number,
): GitCommandOutcome {
  logGitTransientFailure({
    logger: ctx.logger,
    machineCode,
    scope: "remote",
    reason,
    durationMs,
  });
  return { ok: false, kind: "transient", reason, durationMs };
}

function classifyRemoteExecFailure(result: {
  readonly timed_out: boolean;
  readonly signal?: number | null | undefined;
  readonly code?: number | null | undefined;
}): { readonly kind: "transient" | "unresolved" | "git_exit"; readonly reason: string } | null {
  if (result.timed_out) return { kind: "transient", reason: "remote_git_timeout" };
  if (result.signal !== null && result.signal !== undefined) {
    return { kind: "transient", reason: `remote_git_signal_${String(result.signal)}` };
  }
  if (result.code === null || result.code === undefined) {
    return { kind: "transient", reason: "remote_git_signaled" };
  }
  if (result.code > 128) {
    return { kind: "transient", reason: `remote_git_exit_signal_${String(result.code - 128)}` };
  }
  // `env` ran but found no `git`.
  if (result.code === 127) return { kind: "unresolved", reason: "remote_git_spawn_failed" };
  if (result.code !== 0) {
    return { kind: "git_exit", reason: `remote_git_exit_${String(result.code)}` };
  }
  return null;
}

function resolveRemoteExecOutcome(params: {
  readonly ctx: GitProbeContext;
  readonly machineCode: MachineCode;
  readonly args: readonly string[];
  readonly result: Awaited<ReturnType<HerdrClientPort["execOnMachine"]>>;
  readonly durationMs: number;
  readonly stop: StopSignal;
}): GitCommandOutcome {
  if (isStopped(params.stop)) return abortedCommandOutcome("remote", params.durationMs);
  const failure = classifyRemoteExecFailure(params.result);
  if (failure === null) {
    return { ok: true, stdout: params.result.stdout.toString("utf8").trim() };
  }
  if (failure.kind === "transient") {
    return remoteTransientOutcome(params.ctx, params.machineCode, failure.reason, params.durationMs);
  }
  const isDefiniteNo = failure.kind === "git_exit" && isDefiniteGitNo(params.args, params.result.stderr.toString("utf8"));
  return { ok: false, kind: isDefiniteNo ? "git_exit" : "unresolved", reason: failure.reason };
}

async function runRemoteGit(
  ctx: GitProbeContext,
  machineCode: MachineCode,
  hcMachineName: string,
  cwd: string,
  args: readonly string[],
  stop: StopSignal,
): Promise<GitCommandOutcome> {
  const startedMs = ctx.now();
  try {
    const result = await ctx.herdrClient.execOnMachine({
      machineName: hcMachineName,
      machineCode,
      cwd,
      // `LC_ALL=C` keeps git's error text in English. Starting `env` also tells a missing git (`env` exits 127)
      // from a missing folder (herdr-core cannot start `env` there: `spawn_failed`).
      argv: ["env", "LC_ALL=C", "git", ...args],
      timeoutSeconds: ctx.remoteExecTimeoutSeconds,
    });
    const durationMs =
      typeof result.ms === "number" && Number.isFinite(result.ms) && result.ms >= 0
        ? result.ms
        : Math.max(0, ctx.now() - startedMs);
    return resolveRemoteExecOutcome({ ctx, machineCode, args, result, durationMs, stop });
  } catch (err: unknown) {
    const durationMs = Math.max(0, ctx.now() - startedMs);
    if (isStopped(stop)) return abortedCommandOutcome("remote", durationMs);
    const rpcKind = extractHerdrRpcErrorKind(err);
    if (rpcKind === "spawn_failed") {
      return { ok: false, kind: "unresolved", reason: "remote_git_cwd_missing" };
    }
    const reason = rpcKind !== null ? `remote_git_rpc_${rpcKind}` : "remote_git_rpc_error";
    return remoteTransientOutcome(ctx, machineCode, reason, durationMs);
  }
}

interface ProbeParams {
  readonly ctx: GitProbeContext;
  readonly machineCode: MachineCode;
  readonly hcMachineName: string | null;
  readonly cwd: string;
  /** Why the previous attempt found nothing out; the same reason is not logged again. */
  readonly previousReason: string | null;
  /** Interrupts an in-flight command when aborted (used for speculative background revalidations). */
  readonly signal?: AbortSignal;
  /** Checked before starting each command so shutdown never launches another one even when letting an in-flight command finish. */
  readonly shouldStop?: () => boolean;
}

function failedOutcome(failure: GitLookupFailure): UncachedProjectOutcome {
  const project = failure.kind === "transient" ? RESOLVING_PROJECT_SUMMARY : OTHER_PROJECT_SUMMARY;
  return { project, cacheable: false, failure };
}

async function lookUpWithGit(params: ProbeParams, canonicalCwd: string, runGit: GitRunner): Promise<UncachedProjectOutcome> {
  const commonDirRes = await runGit(canonicalCwd, COMMON_DIR_ARGS);
  if (!commonDirRes.ok && commonDirRes.kind !== "git_exit") return failedOutcome(commonDirRes);
  if (!commonDirRes.ok || commonDirRes.stdout.length === 0) {
    return { project: OTHER_PROJECT_SUMMARY, cacheable: true };
  }
  const outcome = await resolveGitRepositoryProject({
    machineCode: params.machineCode,
    initialCommonDir: commonDirRes.stdout,
    initialProbeCwd: canonicalCwd,
    ...(params.ctx.remoteAliases !== undefined
      ? { remoteAliases: params.ctx.remoteAliases }
      : {}),
    runGit,
  });
  return !outcome.cacheable && outcome.failure.kind === "transient" ? failedOutcome(outcome.failure) : outcome;
}

async function probeWithGit(
  params: ProbeParams,
  scope: "local" | "remote",
  canonicalCwd: string,
  runGit: GitRunner,
): Promise<UncachedProjectOutcome> {
  const startedMs = params.ctx.now();
  const outcome = await lookUpWithGit(params, canonicalCwd, runGit);
  if (outcome.cacheable || isStopped(params)) return outcome;
  const reason = sanitizeLookupReason(outcome.failure.reason, scope);
  // Transient failures were already logged by the run that failed.
  if (outcome.failure.kind === "unresolved" && reason !== params.previousReason) {
    params.ctx.logger.warn("project_git_unresolved", {
      machineCode: params.machineCode,
      scope,
      reason,
      durationMs: Math.max(0, params.ctx.now() - startedMs),
    });
  }
  return { ...outcome, failure: { ...outcome.failure, reason } };
}

function realpathFailure(params: ProbeParams, err: unknown, durationMs: number): UncachedProjectOutcome {
  const { kind, reason } = classifyRealpathError(err);
  const { logger } = params.ctx;
  if (kind === "transient") {
    logGitTransientFailure({ logger, machineCode: params.machineCode, scope: "local", reason, durationMs });
    return failedOutcome({ ok: false, kind: "transient", reason });
  }
  if (reason !== params.previousReason) {
    logger.warn("local_realpath_failed", { machineCode: params.machineCode, reason, durationMs });
  }
  return failedOutcome({ ok: false, kind: "unresolved", reason });
}

/** Asks once. The caller keeps disconnected machines away and decides what an unanswered lookup shows. */
export async function probeProjectOnce(params: ProbeParams): Promise<UncachedProjectOutcome> {
  const { ctx, machineCode, hcMachineName } = params;
  if (machineCode !== LOCAL_MACHINE_CODE && hcMachineName !== null) {
    if (isStopped(params)) return failedOutcome(abortedCommandOutcome("remote", 0));
    return probeWithGit(params, "remote", params.cwd, (cwd, args) =>
      isStopped(params)
        ? Promise.resolve(abortedCommandOutcome("remote", 0))
        : runRemoteGit(ctx, machineCode, hcMachineName, cwd, args, params),
    );
  }
  if (isStopped(params)) return failedOutcome(abortedCommandOutcome("local", 0));
  const startedMs = ctx.now();
  let canonicalCwd: string;
  try {
    canonicalCwd = await ctx.resolveLocalRealpath(params.cwd);
  } catch (err: unknown) {
    if (isStopped(params)) return failedOutcome(abortedCommandOutcome("local", 0));
    return realpathFailure(params, err, Math.max(0, ctx.now() - startedMs));
  }
  if (isStopped(params)) return failedOutcome(abortedCommandOutcome("local", 0));
  return probeWithGit(params, "local", canonicalCwd, (cwd, args) =>
    isStopped(params)
      ? Promise.resolve(abortedCommandOutcome("local", 0))
      : executeLocalGit(ctx, cwd, args, params),
  );
}
