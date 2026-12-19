import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import type { CliFetchFn } from "../shared/client.ts";
import { defaultFileExists } from "../shared/fs-defaults.ts";
import { OwnerCopyCollisionError, assertOwnerCopyAllowed, defaultCliFetch } from "../shared/owner-copy-guard.ts";

export interface CommandExecResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnErrorCode: string | null;
}

interface CommandExecOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly inheritStdio?: boolean;
}

export interface ServicePlatformAdapter {
  readonly platform: NodeJS.Platform;
  readonly execPath: string;
  getUid(): number | null;
  runCommand(bin: string, args: readonly string[], timeoutMs: number, options?: CommandExecOptions): Promise<CommandExecResult>;
  writeFileAtomic(filePath: string, content: string, mode: number): Promise<void>;
  readFileIfExists(filePath: string): Promise<string | null>;
  removeFileIfExists(filePath: string): Promise<boolean>;
  fileExists(filePath: string): Promise<boolean>;
  readonly fetchImpl: CliFetchFn;
  sleep(ms: number): Promise<void>;
  nowMs(): number;
  isProcessAlive?(pid: number): boolean | Promise<boolean>;
}

export interface HealthTailscaleHostSnapshot {
  readonly status: "pending" | "ready" | "unavailable";
  readonly reason?: string;
}

export interface HealthProbeResult {
  readonly reachable: boolean;
  readonly ok: boolean;
  readonly shuttingDown: boolean;
  readonly pid: number | null;
  readonly startedAt: string | null;
  readonly contractVersion: string | null;
  readonly buildId?: string | null;
  readonly releaseVersion?: string | null;
  readonly releaseSeq?: number | null;
  readonly tailscaleHost?: HealthTailscaleHostSnapshot;
  readonly error: string | null;
}

export interface ManagerRuntimeSnapshot {
  readonly running: boolean;
  readonly pid: number | null;
  readonly state: string;
  readonly activeState?: string;
  readonly subState?: string;
  readonly lastExitCode?: number | null;
  readonly execMainStatus?: number | null;
  readonly queryFailed?: boolean;
}

export type ServiceNotReadyKind = "exited" | "still_starting" | "other";

export interface ServiceReadyOutcome {
  readonly ready: boolean;
  readonly health: HealthProbeResult;
  readonly managerPid: number | null;
  readonly managerState: string;
  readonly reason: string | null;
  readonly failureKind?: ServiceNotReadyKind;
}

const HealthTailscaleHostSchema = z.looseObject({
  status: z.enum(["pending", "ready", "unavailable"]),
  reason: z.string().optional(),
});

const HealthPayloadSchema = z.looseObject({
  ok: z.boolean(),
  shuttingDown: z.boolean().optional(),
  contractVersion: z.string().optional(),
  pid: z.number().int().positive().optional(),
  startedAt: z.string().optional(),
  buildId: z.string().nullable().optional(),
  releaseVersion: z.string().nullable().optional(),
  releaseSeq: z.number().int().positive().nullable().optional(),
  tailscaleHost: HealthTailscaleHostSchema.optional(),
});

function toTailscaleHostSnapshot(
  raw: z.infer<typeof HealthTailscaleHostSchema> | undefined,
): HealthTailscaleHostSnapshot | undefined {
  return raw === undefined ? undefined : { status: raw.status, ...(raw.reason !== undefined ? { reason: raw.reason } : {}) };
}

function defaultRunCommand(
  bin: string,
  args: readonly string[],
  timeoutMs: number,
  options?: CommandExecOptions,
): Promise<CommandExecResult> {
  return new Promise((resolvePromise) => {
    const child = spawn(bin, [...args], {
      stdio: options?.inheritStdio === true ? "inherit" : ["ignore", "pipe", "pipe"],
      ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options?.env !== undefined ? { env: options.env } : {}),
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const timer = timeoutMs > 0 ? setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs) : null;
    const finish = (res: CommandExecResult): void => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolvePromise(res);
    };
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", (err: NodeJS.ErrnoException) => {
      finish({ exitCode: null, stdout, stderr: err.message, timedOut, spawnErrorCode: typeof err.code === "string" ? err.code : "SPAWN_ERROR" });
    });
    child.once("close", (code: number | null) => {
      finish({ exitCode: code, stdout, stderr, timedOut, spawnErrorCode: null });
    });
  });
}

async function defaultWriteFileAtomic(filePath: string, content: string, mode: number): Promise<void> {
  assertOwnerCopyAllowed({ files: [filePath], serviceFiles: [filePath] });
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tmpPath, content, { encoding: "utf8", mode });
    await chmod(tmpPath, mode);
    await rename(tmpPath, filePath);
  } catch (err: unknown) {
    try {
      await unlink(tmpPath);
    } catch (cleanupErr: unknown) {
      if (!(cleanupErr instanceof Error && "code" in cleanupErr && cleanupErr.code === "ENOENT")) throw cleanupErr;
    }
    throw err;
  }
}

async function defaultReadFileIfExists(filePath: string): Promise<string | null> {
  assertOwnerCopyAllowed({ files: [filePath], serviceFiles: [filePath] });
  try {
    return await readFile(filePath, "utf8");
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return null;
    throw err;
  }
}

async function defaultRemoveFileIfExists(filePath: string): Promise<boolean> {
  assertOwnerCopyAllowed({ files: [filePath], serviceFiles: [filePath] });
  try {
    await unlink(filePath);
    return true;
  } catch (err: unknown) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return false;
    throw err;
  }
}

export function usesRealServicePlatformIo(adapter: ServicePlatformAdapter): boolean {
  return (
    adapter.runCommand === defaultRunCommand ||
    adapter.writeFileAtomic === defaultWriteFileAtomic ||
    adapter.removeFileIfExists === defaultRemoveFileIfExists
  );
}

export function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return !(err instanceof Error && "code" in err && err.code === "ESRCH");
  }
}

export function createDefaultServicePlatformAdapter(overrides?: Partial<ServicePlatformAdapter>): ServicePlatformAdapter {
  return {
    platform: overrides?.platform ?? process.platform,
    execPath: overrides?.execPath ?? process.execPath,
    getUid: overrides?.getUid ?? (() => (typeof process.getuid === "function" ? process.getuid() : null)),
    runCommand: overrides?.runCommand ?? defaultRunCommand,
    writeFileAtomic: overrides?.writeFileAtomic ?? defaultWriteFileAtomic,
    readFileIfExists: overrides?.readFileIfExists ?? defaultReadFileIfExists,
    removeFileIfExists: overrides?.removeFileIfExists ?? defaultRemoveFileIfExists,
    fileExists: overrides?.fileExists ?? defaultFileExists,
    fetchImpl: overrides?.fetchImpl ?? defaultCliFetch,
    sleep: overrides?.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => { setTimeout(resolveSleep, ms); })),
    nowMs: overrides?.nowMs ?? (() => Date.now()),
    isProcessAlive: overrides?.isProcessAlive ?? defaultIsProcessAlive,
  };
}

export async function probeServerHealth(baseUrl: string, fetchImpl: CliFetchFn): Promise<HealthProbeResult> {
  try {
    const res = await fetchImpl(new Request(`${baseUrl}/health`, { method: "GET", signal: AbortSignal.timeout(1500) }));
    try {
      const parsed = parseJson(await res.text(), HealthPayloadSchema);
      const ok = res.status === 200 && parsed.ok;
      const tailscaleHost = toTailscaleHostSnapshot(parsed.tailscaleHost);
      return {
        reachable: true, ok, shuttingDown: parsed.shuttingDown ?? false,
        pid: parsed.pid ?? null, startedAt: parsed.startedAt ?? null,
        contractVersion: parsed.contractVersion ?? null, buildId: parsed.buildId ?? null,
        releaseVersion: parsed.releaseVersion ?? null, releaseSeq: parsed.releaseSeq ?? null,
        ...(tailscaleHost !== undefined ? { tailscaleHost } : {}), error: ok ? null : `HTTP ${String(res.status)}`,
      };
    } catch (err: unknown) {
      const parseErr = err instanceof Error ? err.message : String(err);
      return {
        reachable: true, ok: false, shuttingDown: false, pid: null,
        startedAt: null, contractVersion: null,
        error: `HTTP ${String(res.status)} invalid health JSON: ${parseErr}`,
      };
    }
  } catch (err: unknown) {
    if (err instanceof OwnerCopyCollisionError) throw err;
    return {
      reachable: false, ok: false, shuttingDown: false, pid: null,
      startedAt: null, contractVersion: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function getManagerExitCode(manager: ManagerRuntimeSnapshot): number | null {
  return manager.lastExitCode ?? manager.execMainStatus ?? null;
}

function hasManagerProcessExited(manager: ManagerRuntimeSnapshot, observedNewPid: number | null): boolean {
  if (manager.queryFailed === true || manager.running) return false;
  if (observedNewPid !== null) return true;
  if (manager.activeState === "failed" || manager.subState === "failed" || manager.subState === "auto-restart") {
    return true;
  }
  const exitCode = getManagerExitCode(manager);
  return exitCode !== null && exitCode !== 0;
}

function buildExitedOutcome(manager: ManagerRuntimeSnapshot, probe: HealthProbeResult): ServiceReadyOutcome {
  const exitCode = getManagerExitCode(manager);
  const codeText = exitCode !== null ? `, exitCode=${String(exitCode)}` : "";
  return { ready: false, health: probe, managerPid: manager.pid, managerState: manager.state, reason: `service exited (state=${manager.state}${codeText})`, failureKind: "exited" };
}

function classifyTimeoutFailure(manager: ManagerRuntimeSnapshot, probe: HealthProbeResult): ServiceNotReadyKind {
  return manager.running && manager.pid !== null && (!probe.ok || probe.shuttingDown) ? "still_starting" : "other";
}

function describeNotReadyReason(params: {
  readonly manager: ManagerRuntimeSnapshot;
  readonly probe: HealthProbeResult;
  readonly previousPid: number | null;
  readonly timeoutMs: number;
}): string {
  const { manager, probe, previousPid, timeoutMs } = params;
  if (!manager.running || manager.pid === null) {
    const squatter = probe.reachable && probe.pid !== null ? `; /health answered by different pid ${String(probe.pid)}` : "";
    return `service is not running (state=${manager.state}, pid=${String(manager.pid)})${squatter} after ${String(timeoutMs)}ms`;
  }
  if (!probe.ok || probe.shuttingDown) {
    const detail = probe.shuttingDown ? "shutting_down" : (probe.error ?? "unhealthy");
    return `health probe failed (${detail}) for service pid ${String(manager.pid)} after ${String(timeoutMs)}ms`;
  }
  if (probe.pid !== manager.pid) {
    return `port appears occupied by pid ${String(probe.pid)} instead of service pid ${String(manager.pid)}`;
  }
  if (previousPid !== null && probe.pid === previousPid) {
    return `service pid did not advance from ${String(previousPid)} within ${String(timeoutMs)}ms`;
  }
  return `service did not become ready within ${String(timeoutMs)}ms`;
}

export async function waitForServiceReady(params: {
  readonly baseUrl: string;
  readonly adapter: ServicePlatformAdapter;
  readonly timeoutMs: number;
  readonly previousPid: number | null;
  readonly readManagerState: () => Promise<ManagerRuntimeSnapshot>;
}): Promise<ServiceReadyOutcome> {
  const deadline = params.adapter.nowMs() + params.timeoutMs;
  let observedNewPid: number | null = null;
  for (;;) {
    const [manager, probe] = await Promise.all([params.readManagerState(), probeServerHealth(params.baseUrl, params.adapter.fetchImpl)]);
    const pidMatchesManager = manager.running && manager.pid !== null && probe.pid !== null && probe.pid === manager.pid;
    const pidAdvanced = params.previousPid === null || (probe.pid !== null && probe.pid !== params.previousPid);
    if (probe.ok && !probe.shuttingDown && pidMatchesManager && pidAdvanced) {
      return { ready: true, health: probe, managerPid: manager.pid, managerState: manager.state, reason: null };
    }
    if (manager.running && manager.pid !== null && (params.previousPid === null || manager.pid !== params.previousPid)) {
      observedNewPid = manager.pid;
    }
    if (hasManagerProcessExited(manager, observedNewPid)) {
      return buildExitedOutcome(manager, probe);
    }
    if (params.adapter.nowMs() >= deadline) {
      return {
        ready: false, health: probe, managerPid: manager.pid, managerState: manager.state,
        reason: describeNotReadyReason({ manager, probe, previousPid: params.previousPid, timeoutMs: params.timeoutMs }),
        failureKind: classifyTimeoutFailure(manager, probe),
      };
    }
    await params.adapter.sleep(100);
  }
}
