import { spawn, type ChildProcessByStdio } from "node:child_process";
import { existsSync } from "node:fs";
import type { Readable } from "node:stream";
import {
  LOCAL_MACHINE_CODE,
  type AgentFilesUnavailableReason,
  type MachineCode,
} from "@orca-board/contract";
import {
  classifyGitExitReason,
  parseGitLsFilesOutput,
  parseGitRepoRootOutput,
} from "./git-repo-files-parser.ts";
import { extractHerdrRpcErrorKind } from "./herdr-actions.ts";
import type { HerdrClientPort, HerdrExecResult } from "./herdr-types.ts";
import type { ServerLogger } from "./logger.ts";

export { classifyGitExitReason, parseGitLsFilesOutput, parseGitRepoRootOutput };

const LOCAL_GIT_MAX_STDOUT_BYTES = 24 * 1024 * 1024;
const LOCAL_GIT_MAX_STDERR_BYTES = 64 * 1024;
const SIGKILL_GRACE_MS = 500;

export interface GitRepoCommandTarget {
  readonly herdrClient: HerdrClientPort;
  readonly machineName: string | null;
  readonly machineCode: MachineCode;
  readonly cwd: string;
  readonly timeoutSeconds: number;
  readonly logger: ServerLogger;
}

type GitRepoAdapterError =
  | { readonly ok: false; readonly code: "MACHINE_UNREACHABLE"; readonly machineCode: MachineCode }
  | {
      readonly ok: false;
      readonly code: "AGENT_FILES_UNAVAILABLE";
      readonly reason: AgentFilesUnavailableReason;
    };

export type ResolveGitRepoRootResult =
  | { readonly ok: true; readonly root: string }
  | GitRepoAdapterError;

export type ListGitRepoFilesResult =
  | { readonly ok: true; readonly paths: readonly string[]; readonly indexTruncated: boolean }
  | GitRepoAdapterError;

type RawGitExecOutcome =
  | { readonly ok: true; readonly stdout: Buffer; readonly truncated: boolean }
  | GitRepoAdapterError;

type GitStep = "rev_parse" | "ls_files";

interface LocalGitRunParams {
  readonly step: GitStep;
  readonly cwd: string;
  readonly argv: readonly string[];
  readonly timeoutSeconds: number;
  readonly logger: ServerLogger;
}

interface LocalGitBuffers {
  readonly stdoutChunks: Buffer[];
  readonly stderrChunks: Buffer[];
  stdoutBytes: number;
  stderrBytes: number;
  truncated: boolean;
  timedOut: boolean;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && err.code === code;
}

function killPidBestEffort(targetPid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(targetPid, signal);
    return true;
  } catch (err: unknown) {
    if (isErrnoCode(err, "ESRCH") || isErrnoCode(err, "EPERM")) return false;
    throw err;
  }
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return;
  if (!killPidBestEffort(-pid, signal)) {
    killPidBestEffort(pid, signal);
  }
}

function resolveLocalGitClose(
  params: LocalGitRunParams,
  state: LocalGitBuffers,
  code: number | null,
  signal: NodeJS.Signals | null,
): RawGitExecOutcome {
  if (state.timedOut) {
    params.logger.warn("agent_files_local_git_timed_out", {
      step: params.step,
      timeoutSeconds: params.timeoutSeconds,
    });
    return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "git_timed_out" };
  }
  if (state.truncated && params.step === "ls_files") {
    return { ok: true, stdout: Buffer.concat(state.stdoutChunks), truncated: true };
  }
  if (code !== 0) {
    const stderrText = Buffer.concat(state.stderrChunks).toString("utf8");
    const reason = classifyGitExitReason(params.step, code, stderrText);
    if (reason !== "not_in_git_repo") {
      params.logger.warn("agent_files_local_git_nonzero", {
        step: params.step,
        exitCode: code,
        signal,
        reason,
      });
    }
    return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason };
  }
  return { ok: true, stdout: Buffer.concat(state.stdoutChunks), truncated: state.truncated };
}

function attachLocalGitOutputCollectors(
  child: ChildProcessByStdio<null, Readable, Readable>,
  state: LocalGitBuffers,
): void {
  child.stdout.on("data", (chunk: Buffer) => {
    if (state.truncated) return;
    const remaining = LOCAL_GIT_MAX_STDOUT_BYTES - state.stdoutBytes;
    if (chunk.length > remaining) {
      if (remaining > 0) state.stdoutChunks.push(chunk.subarray(0, remaining));
      state.stdoutBytes = LOCAL_GIT_MAX_STDOUT_BYTES;
      state.truncated = true;
      killProcessGroup(child.pid, "SIGTERM");
      return;
    }
    state.stdoutChunks.push(chunk);
    state.stdoutBytes += chunk.length;
  });

  child.stderr.on("data", (chunk: Buffer) => {
    const remaining = LOCAL_GIT_MAX_STDERR_BYTES - state.stderrBytes;
    if (remaining <= 0) return;
    const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
    state.stderrChunks.push(slice);
    state.stderrBytes += slice.length;
  });
}

function mapLocalSpawnError(
  params: LocalGitRunParams,
  err: NodeJS.ErrnoException,
): GitRepoAdapterError {
  if (err.code === "ENOENT") {
    if (existsSync(params.cwd)) {
      params.logger.warn("agent_files_local_git_not_found", { step: params.step });
      return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "git_not_found" };
    }
    return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "terminal_cwd_unavailable" };
  }
  params.logger.warn("agent_files_local_git_spawn_failed", { step: params.step, error: err });
  return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "git_command_failed" };
}

function runLocalGitCommand(params: LocalGitRunParams): Promise<RawGitExecOutcome> {
  return new Promise((resolveOutcome) => {
    const child = spawn("git", [...params.argv], {
      cwd: params.cwd,
      env: { ...process.env, LC_ALL: "C" },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const state: LocalGitBuffers = {
      stdoutChunks: [], stderrChunks: [], stdoutBytes: 0, stderrBytes: 0, truncated: false, timedOut: false,
    };
    let settled = false;
    let sigkillTimer: NodeJS.Timeout | null = null;
    const finish = (outcome: RawGitExecOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (sigkillTimer !== null) {
        clearTimeout(sigkillTimer);
        sigkillTimer = null;
      }
      resolveOutcome(outcome);
    };
    const timer = setTimeout(() => {
      state.timedOut = true;
      killProcessGroup(child.pid, "SIGTERM");
      sigkillTimer = setTimeout(() => {
        killProcessGroup(child.pid, "SIGKILL");
      }, SIGKILL_GRACE_MS);
      sigkillTimer.unref();
    }, params.timeoutSeconds * 1000);
    timer.unref();

    attachLocalGitOutputCollectors(child, state);
    child.on("error", (err: NodeJS.ErrnoException) => { finish(mapLocalSpawnError(params, err)); });
    child.on("close", (code, signal) => { finish(resolveLocalGitClose(params, state, code, signal)); });
  });
}

function isRemoteUnreachableKind(kind: string | null, machineCode: MachineCode): boolean {
  return kind === "unreachable" || (kind === "not_found" && machineCode !== LOCAL_MACHINE_CODE);
}

async function classifyRemoteSpawnFailure(
  target: GitRepoCommandTarget,
  step: GitStep,
): Promise<GitRepoAdapterError> {
  try {
    const probe = await target.herdrClient.execOnMachine({
      machineName: target.machineName ?? target.machineCode,
      ...(target.machineName === null ? { onLocalCore: true } : {}),
      machineCode: target.machineCode,
      dedicated: true,
      argv: ["git", "--version"],
      timeoutSeconds: target.timeoutSeconds,
    });
    if (probe.timed_out) {
      return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "git_timed_out" };
    }
    if (probe.code === 0) {
      target.logger.warn("agent_files_remote_cwd_unavailable", { machineCode: target.machineCode, step });
      return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "terminal_cwd_unavailable" };
    }
    if (probe.code === 127) {
      target.logger.warn("agent_files_remote_git_not_found", { machineCode: target.machineCode, step });
      return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "git_not_found" };
    }
    return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "git_command_failed" };
  } catch (probeErr: unknown) {
    const probeKind = extractHerdrRpcErrorKind(probeErr);
    if (isRemoteUnreachableKind(probeKind, target.machineCode)) {
      return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: target.machineCode };
    }
    if (probeKind === "spawn_failed") {
      target.logger.warn("agent_files_remote_git_not_found", { machineCode: target.machineCode, step });
      return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "git_not_found" };
    }
    return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "git_command_failed" };
  }
}

async function runRemoteGitCommand(params: {
  readonly step: GitStep;
  readonly target: GitRepoCommandTarget;
  readonly argv: readonly string[];
}): Promise<RawGitExecOutcome> {
  const { target } = params;
  let execResult: HerdrExecResult;
  try {
    execResult = await target.herdrClient.execOnMachine({
      machineName: target.machineName ?? target.machineCode,
      ...(target.machineName === null ? { onLocalCore: true } : {}),
      machineCode: target.machineCode,
      dedicated: true,
      argv: ["git", ...params.argv],
      cwd: target.cwd,
      timeoutSeconds: target.timeoutSeconds,
    });
  } catch (err: unknown) {
    const kind = extractHerdrRpcErrorKind(err);
    if (isRemoteUnreachableKind(kind, target.machineCode)) {
      return { ok: false, code: "MACHINE_UNREACHABLE", machineCode: target.machineCode };
    }
    if (kind === "spawn_failed") {
      return classifyRemoteSpawnFailure(target, params.step);
    }
    target.logger.warn("agent_files_remote_git_exec_failed", { machineCode: target.machineCode, step: params.step, error: err });
    return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "git_command_failed" };
  }

  if (execResult.timed_out) {
    target.logger.warn("agent_files_remote_git_timed_out", { machineCode: target.machineCode, step: params.step, timeoutSeconds: target.timeoutSeconds });
    return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "git_timed_out" };
  }
  if (execResult.code !== 0) {
    const reason = classifyGitExitReason(params.step, execResult.code, execResult.stderr.toString("utf8"));
    if (reason !== "not_in_git_repo") {
      target.logger.warn("agent_files_remote_git_nonzero", { machineCode: target.machineCode, step: params.step, exitCode: execResult.code ?? null, signal: execResult.signal ?? null, reason });
    }
    return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason };
  }
  return { ok: true, stdout: execResult.stdout, truncated: execResult.truncated };
}

function runGitCommand(step: GitStep, target: GitRepoCommandTarget, argv: readonly string[]): Promise<RawGitExecOutcome> {
  if (target.machineCode === LOCAL_MACHINE_CODE) {
    return runLocalGitCommand({ step, cwd: target.cwd, argv, timeoutSeconds: target.timeoutSeconds, logger: target.logger });
  }
  return runRemoteGitCommand({ step, target, argv });
}

export async function resolveGitRepoRoot(target: GitRepoCommandTarget): Promise<ResolveGitRepoRootResult> {
  const execOutcome = await runGitCommand("rev_parse", target, ["rev-parse", "--show-toplevel"]);
  if (!execOutcome.ok) return execOutcome;
  if (execOutcome.truncated) return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: "unreadable_git_output" };
  const parsed = parseGitRepoRootOutput(execOutcome.stdout);
  if (!parsed.ok) {
    target.logger.warn("agent_files_unreadable_repo_root", { machineCode: target.machineCode });
    return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: parsed.reason };
  }
  return parsed;
}

export async function listGitRepoFiles(target: GitRepoCommandTarget): Promise<ListGitRepoFilesResult> {
  const execOutcome = await runGitCommand("ls_files", target, [
    "ls-files", "--cached", "--others", "--deleted", "--exclude-standard", "-s", "-t", "-z",
  ]);
  if (!execOutcome.ok) return execOutcome;
  const parsed = parseGitLsFilesOutput(execOutcome.stdout, { streamTruncated: execOutcome.truncated });
  if (!parsed.ok) {
    target.logger.warn("agent_files_unreadable_ls_files", { machineCode: target.machineCode });
    return { ok: false, code: "AGENT_FILES_UNAVAILABLE", reason: parsed.reason };
  }
  return parsed;
}
