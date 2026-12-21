import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import {
  LOCAL_MACHINE_CODE,
  OTHER_PROJECT_SUMMARY,
  RESOLVING_PROJECT_SUMMARY,
  type MachineCode,
  type ProjectSummary,
  type RemoteAliases,
} from "@orca-board/contract";
import { extractHerdrRpcErrorKind } from "./herdr-actions.ts";
import type { HerdrClientPort } from "./herdr-types.ts";
import type { ServerLogger } from "./logger.ts";
import {
  classifyLocalGitError,
  classifyRealpathError,
  logGitTransientFailure,
} from "./project-resolver-diagnostics.ts";
import {
  COMMON_DIR_ARGS,
  resolveGitRepositoryProject,
  type GitCommandOutcome,
  type GitRunner,
  type UncachedProjectOutcome,
} from "./project-resolver-git.ts";

const execFileAsync = promisify(execFile);

export async function defaultRunLocalGit(
  cwd: string,
  args: readonly string[],
): Promise<GitCommandOutcome> {
  const startedMs = Date.now();
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], {
      timeout: 3000,
      maxBuffer: 256 * 1024,
    });
    return { ok: true, stdout: stdout.trim() };
  } catch (err: unknown) {
    const durationMs = Math.max(0, Date.now() - startedMs);
    const classified = classifyLocalGitError(err);
    if (classified.kind === "git_exit") {
      return { ok: false, kind: "git_exit", reason: classified.reason };
    }
    return { ok: false, kind: "transient", reason: classified.reason, durationMs };
  }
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
  readonly runLocalGit: (cwd: string, args: readonly string[]) => Promise<GitCommandOutcome>;
  readonly resolveLocalRealpath: (cwd: string) => Promise<string>;
}

async function executeLocalGit(
  ctx: GitProbeContext,
  cwd: string,
  args: readonly string[],
): Promise<GitCommandOutcome> {
  const startedMs = ctx.now();
  const outcome = await ctx.runLocalGit(cwd, args);
  if (!outcome.ok && outcome.kind === "transient") {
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
}): { readonly kind: "transient" | "git_exit"; readonly reason: string } | null {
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
  if (result.code !== 0) {
    return { kind: "git_exit", reason: `remote_git_exit_${String(result.code)}` };
  }
  return null;
}

async function runRemoteGit(
  ctx: GitProbeContext,
  machineCode: MachineCode,
  hcMachineName: string,
  cwd: string,
  args: readonly string[],
): Promise<GitCommandOutcome> {
  const startedMs = ctx.now();
  try {
    const result = await ctx.herdrClient.execOnMachine({
      machineName: hcMachineName,
      machineCode,
      cwd,
      argv: ["git", ...args],
      timeoutSeconds: ctx.remoteExecTimeoutSeconds,
    });
    const durationMs =
      typeof result.ms === "number" && Number.isFinite(result.ms) && result.ms >= 0
        ? result.ms
        : Math.max(0, ctx.now() - startedMs);
    const failure = classifyRemoteExecFailure(result);
    if (failure !== null) {
      if (failure.kind === "transient") {
        return remoteTransientOutcome(ctx, machineCode, failure.reason, durationMs);
      }
      return { ok: false, kind: "git_exit", reason: failure.reason };
    }
    return { ok: true, stdout: result.stdout.toString("utf8").trim() };
  } catch (err: unknown) {
    const rpcKind = extractHerdrRpcErrorKind(err);
    if (rpcKind === "spawn_failed") {
      return { ok: false, kind: "git_exit", reason: "remote_git_spawn_failed" };
    }
    const reason = rpcKind !== null ? `remote_git_rpc_${rpcKind}` : "remote_git_rpc_error";
    return remoteTransientOutcome(ctx, machineCode, reason, Math.max(0, ctx.now() - startedMs));
  }
}

async function resolveWithGitRunner(params: {
  readonly ctx: GitProbeContext;
  readonly machineCode: MachineCode;
  readonly canonicalCwd: string;
  readonly lastKnown: ProjectSummary | undefined;
  readonly runGit: GitRunner;
}): Promise<UncachedProjectOutcome> {
  const commonDirRes = await params.runGit(params.canonicalCwd, COMMON_DIR_ARGS);
  if (!commonDirRes.ok) {
    if (commonDirRes.kind === "transient") {
      return { project: params.lastKnown ?? RESOLVING_PROJECT_SUMMARY, cacheable: false };
    }
    return { project: OTHER_PROJECT_SUMMARY, cacheable: true };
  }
  if (commonDirRes.stdout.length === 0) {
    return { project: OTHER_PROJECT_SUMMARY, cacheable: true };
  }
  const outcome = await resolveGitRepositoryProject({
    machineCode: params.machineCode,
    initialCommonDir: commonDirRes.stdout,
    initialProbeCwd: params.canonicalCwd,
    ...(params.ctx.remoteAliases !== undefined
      ? { remoteAliases: params.ctx.remoteAliases }
      : {}),
    runGit: params.runGit,
  });
  if (!outcome.cacheable) {
    return { project: params.lastKnown ?? RESOLVING_PROJECT_SUMMARY, cacheable: false };
  }
  return outcome;
}

export async function probeProjectOnce(params: {
  readonly ctx: GitProbeContext;
  readonly machineCode: MachineCode;
  readonly hcMachineName: string | null;
  readonly cwd: string;
  readonly machineConnected: boolean;
  readonly lastKnown: ProjectSummary | undefined;
}): Promise<UncachedProjectOutcome> {
  if (params.machineCode === LOCAL_MACHINE_CODE || params.hcMachineName === null) {
    const startedMs = params.ctx.now();
    let canonicalCwd: string;
    try {
      canonicalCwd = await params.ctx.resolveLocalRealpath(params.cwd);
    } catch (err: unknown) {
      const classified = classifyRealpathError(err);
      const durationMs = Math.max(0, params.ctx.now() - startedMs);
      if (classified.kind === "transient") {
        logGitTransientFailure({
          logger: params.ctx.logger,
          machineCode: params.machineCode,
          scope: "local",
          reason: classified.reason,
          durationMs,
        });
        return { project: params.lastKnown ?? RESOLVING_PROJECT_SUMMARY, cacheable: false };
      }
      params.ctx.logger.warn("local_realpath_failed", {
        machineCode: params.machineCode,
        reason: classified.reason,
        durationMs,
      });
      return { project: OTHER_PROJECT_SUMMARY, cacheable: true };
    }
    return resolveWithGitRunner({
      ctx: params.ctx,
      machineCode: params.machineCode,
      canonicalCwd,
      lastKnown: params.lastKnown,
      runGit: (cwd, args) => executeLocalGit(params.ctx, cwd, args),
    });
  }
  if (!params.machineConnected) {
    return { project: params.lastKnown ?? OTHER_PROJECT_SUMMARY, cacheable: false };
  }
  const hcMachineName = params.hcMachineName;
  return resolveWithGitRunner({
    ctx: params.ctx,
    machineCode: params.machineCode,
    canonicalCwd: params.cwd,
    lastKnown: params.lastKnown,
    runGit: (cwd, args) =>
      runRemoteGit(params.ctx, params.machineCode, hcMachineName, cwd, args),
  });
}
