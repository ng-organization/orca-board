import { spawn, type ChildProcessByStdio } from "node:child_process";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { Readable } from "node:stream";
import {
  LOCAL_MACHINE_CODE,
  OTHER_PROJECT_SUMMARY,
  RESOLVING_PROJECT_SUMMARY,
  type MachineCode,
  type RemoteAliases,
} from "@orca-board/contract";
import { processGroupHasMembers, sendProcessGroupSignal } from "./bounded-command.ts";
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

const LOCAL_GIT_TIMEOUT_MS = 3_000;
const LOCAL_GIT_SIGKILL_GRACE_MS = 1_000;
const LOCAL_GIT_MAX_BUFFER_BYTES = 256 * 1024;

interface LocalGitOutputState {
  readonly stdoutChunks: Buffer[];
  readonly stderrChunks: Buffer[];
  stdoutBytes: number;
  stderrBytes: number;
  overflowed: boolean;
}

function collectLocalGitText(chunks: readonly Buffer[]): string {
  return chunks.length === 0 ? "" : Buffer.concat(chunks).toString("utf8");
}

function attachLocalGitOutput(
  child: ChildProcessByStdio<null, Readable, Readable>,
  state: LocalGitOutputState,
  onOverflow: () => void,
): void {
  const push = (stream: "stdout" | "stderr", chunk: Buffer): void => {
    if (state.overflowed) return;
    const nextBytes = (stream === "stdout" ? state.stdoutBytes : state.stderrBytes) + chunk.length;
    if (nextBytes > LOCAL_GIT_MAX_BUFFER_BYTES) {
      state.overflowed = true;
      onOverflow();
      return;
    }
    if (stream === "stdout") {
      state.stdoutChunks.push(chunk);
      state.stdoutBytes = nextBytes;
    } else {
      state.stderrChunks.push(chunk);
      state.stderrBytes = nextBytes;
    }
  };
  child.stdout.on("data", (chunk: Buffer) => { push("stdout", chunk); });
  child.stderr.on("data", (chunk: Buffer) => { push("stderr", chunk); });
}

interface LocalGitCloseContext {
  readonly aborted: boolean;
  readonly timedOut: boolean;
  readonly state: LocalGitOutputState;
  readonly code: number | null;
  readonly signalCode: NodeJS.Signals | null;
  readonly args: readonly string[];
  readonly durationMs: number;
}

function resolveLocalGitCloseOutcome(ctx: LocalGitCloseContext): GitCommandOutcome {
  if (ctx.aborted) return abortedCommandOutcome("local", ctx.durationMs);
  if (ctx.timedOut) return { ok: false, kind: "transient", reason: "local_git_timeout", durationMs: ctx.durationMs };
  const stderr = collectLocalGitText(ctx.state.stderrChunks);
  if (ctx.state.overflowed) {
    const err = Object.assign(new Error("stdout/stderr maxBuffer length exceeded"), {
      code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    });
    return classifyLocalGitRunError(err, stderr, ctx.args, ctx.durationMs);
  }
  if (ctx.code !== 0 || ctx.signalCode !== null) {
    const err = Object.assign(new Error("git command failed"), { code: ctx.code, signal: ctx.signalCode });
    return classifyLocalGitRunError(err, stderr, ctx.args, ctx.durationMs);
  }
  return { ok: true, stdout: collectLocalGitText(ctx.state.stdoutChunks).trim() };
}

function spawnLocalGitChild(cwd: string, args: readonly string[]): ChildProcessByStdio<null, Readable, Readable> {
  return spawn("git", ["-C", cwd, ...args], {
    // Own process group so SIGTERM/SIGKILL also stops wrapper scripts and helper subprocesses.
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
    // Failures are told apart by git's error text, so its language must not depend on the machine.
    env: { ...process.env, LC_ALL: "C" },
  });
}

function runLocalGitProcess(
  child: ChildProcessByStdio<null, Readable, Readable>,
  args: readonly string[],
  signal: AbortSignal | undefined,
  startedMs: number,
): Promise<GitCommandOutcome> {
  // Wait for the child to exit before resolving so stop/dispose never leaves git running.
  // Escalate SIGTERM to SIGKILL after the grace period (matching herdr-connection.ts) on both abort and timeout.
  return new Promise<GitCommandOutcome>((resolvePromise) => {
    const state: LocalGitOutputState = { stdoutChunks: [], stderrChunks: [], stdoutBytes: 0, stderrBytes: 0, overflowed: false };
    let finished = false;
    let exited = false;
    let aborted = false;
    let timedOut = false;
    let terminating = false;
    let sigkillTimer: NodeJS.Timeout | null = null;
    const clearSigkill = (): void => {
      if (sigkillTimer !== null) {
        clearTimeout(sigkillTimer);
        sigkillTimer = null;
      }
    };
    const terminate = (): void => {
      if (finished || terminating) return;
      terminating = true;
      if (exited && !processGroupHasMembers(child.pid)) return;
      sendProcessGroupSignal(child.pid, "SIGTERM");
      if (!exited || processGroupHasMembers(child.pid)) {
        sigkillTimer = setTimeout(() => {
          sigkillTimer = null;
          if (!finished && (!exited || processGroupHasMembers(child.pid))) {
            sendProcessGroupSignal(child.pid, "SIGKILL", exited);
          }
        }, LOCAL_GIT_SIGKILL_GRACE_MS);
        sigkillTimer.unref();
      }
    };
    const finish = (outcome: GitCommandOutcome): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timeoutTimer);
      clearSigkill();
      signal?.removeEventListener("abort", onAbort);
      resolvePromise(outcome);
    };
    const onAbort = (): void => {
      if (finished || aborted) return;
      aborted = true;
      terminate();
    };
    const timeoutTimer = setTimeout(() => {
      if (finished) return;
      timedOut = true;
      terminate();
    }, LOCAL_GIT_TIMEOUT_MS);
    timeoutTimer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });
    attachLocalGitOutput(child, state, terminate);
    child.once("exit", () => {
      exited = true;
      if (!processGroupHasMembers(child.pid)) clearSigkill();
    });
    child.once("error", (err: Error) => {
      if (child.pid === undefined) {
        exited = true;
        const durationMs = Math.max(0, Date.now() - startedMs);
        finish(aborted ? abortedCommandOutcome("local", durationMs) : classifyLocalGitRunError(err, "", args, durationMs));
      }
    });
    child.once("close", (code, signalCode) => {
      exited = true;
      const durationMs = Math.max(0, Date.now() - startedMs);
      finish(resolveLocalGitCloseOutcome({ aborted, timedOut, state, code, signalCode, args, durationMs }));
    });
  });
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
  let child: ChildProcessByStdio<null, Readable, Readable>;
  try {
    child = spawnLocalGitChild(cwd, args);
  } catch (err: unknown) {
    return Promise.resolve(classifyLocalGitRunError(err, "", args, Math.max(0, Date.now() - startedMs)));
  }
  return runLocalGitProcess(child, args, signal, startedMs);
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
