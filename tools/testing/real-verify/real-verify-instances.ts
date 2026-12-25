import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { parseJson } from "@orca-board/contract";
import {
  HC_SESSION_ENV, HC_SOCKET_ENV, HC_TERMINAL_SOCKET_ENV, REAL_VERIFY_HC_STATE_SUBDIR,
  XDG_RUNTIME_DIR_ENV, XDG_STATE_HOME_ENV, deriveRealVerifyHcSession, deriveRealVerifyRuntimeDir,
} from "@orca-board/host-runtime";
import { z } from "zod";
import { cleanSafeOwnedRuntimeDir, stopHerdrCoreSession, type HcStopResult } from "./real-verify-hc.ts";

const INSTANCE_RECORD_FILE = "instance.json";
const TERMINATE_GRACE_MS = 3_000;
const TERMINATE_POLL_MS = 50;
const SLEEP_GATE = new Int32Array(new SharedArrayBuffer(4));

const InstanceRecordSchema = z.object({
  instanceName: z.string().min(1),
  hcSession: z.string().min(1),
  pid: z.number().int().positive(),
  cliPid: z.number().int().positive().nullable(),
  cwd: z.string().min(1),
  ownedRuntimeDir: z.string().min(1).nullable(),
  xdgStateHome: z.string().min(1).nullable(),
  xdgRuntimeDir: z.string().min(1).nullable(),
  startedAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export type InstanceRecord = z.infer<typeof InstanceRecordSchema>;

type VerifyProcessRole = "entry" | "cli";
type VerifyProcessMatch = "match" | "mismatch" | "unknown";

interface TerminateFailure {
  readonly pid: number;
  readonly role: VerifyProcessRole;
  readonly reason: "unverified-identity" | "timeout";
  readonly detail: string;
}

export type TerminateResult =
  | { readonly ok: true; readonly signaledPids: readonly number[] }
  | { readonly ok: false; readonly failures: readonly TerminateFailure[] };

export interface InstanceDeps {
  readonly nowMs?: () => number;
  readonly checkPidAlive?: (pid: number) => boolean;
  readonly checkProcessMatches?: (pid: number, role: VerifyProcessRole) => boolean;
  readonly inspectProcess?: (pid: number, role: VerifyProcessRole) => VerifyProcessMatch;
  readonly pathExists?: (targetPath: string) => boolean;
  readonly signalPid?: (pid: number, signal: NodeJS.Signals) => boolean;
  readonly stopSession?: (plan: { readonly hcSession: string; readonly verifyEnv: Readonly<Record<string, string | undefined>> }) => Promise<HcStopResult>;
  readonly cleanRuntimeDir?: (runtimeDir: string) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
  readonly waitMs?: (ms: number) => Promise<void>;
  readonly writeStderr?: (line: string) => void;
}

export interface StaleSweepResult {
  readonly removedInstances: readonly string[];
  readonly skippedInstances: readonly string[];
  readonly failedInstances: readonly string[];
}

export interface ListedVerifyInstance {
  readonly instanceName: string;
  readonly hcSession: string;
  readonly alive: boolean;
  readonly idleMs: number;
  readonly hasRecord: boolean;
}

const isErrorCode = (err: unknown, code: string): boolean => err instanceof Error && "code" in err && err.code === code;
const defaultWaitMs = (ms: number): Promise<void> => {
  Atomics.wait(SLEEP_GATE, 0, 0, Math.max(0, ms));
  return Promise.resolve();
};

function defaultSignalPid(pid: number, signal: NodeJS.Signals): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch (err: unknown) {
    if (isErrorCode(err, "ESRCH")) return false;
    if (isErrorCode(err, "EPERM")) return true;
    throw err;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err: unknown) {
    if (isErrorCode(err, "ESRCH")) return false;
    if (isErrorCode(err, "EPERM")) return true;
    throw err;
  }
  const ps = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
  return ps.error !== undefined || ps.status !== 0 || !ps.stdout.trim().startsWith("Z");
}

function inspectVerifyProcess(pid: number, role: VerifyProcessRole): VerifyProcessMatch {
  if (!Number.isInteger(pid) || pid <= 0) return "mismatch";
  const ps = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
  if (ps.error !== undefined || ps.status !== 0) return "unknown";
  const command = ps.stdout.trim();
  if (command.length === 0) return "unknown";
  const matched = role === "entry" ? command.includes("real-verify") : command.replaceAll("\\", "/").includes("apps/cli/src/bin.ts");
  return matched ? "match" : "mismatch";
}

function isExpectedVerifyProcess(pid: number, role: VerifyProcessRole): boolean {
  return inspectVerifyProcess(pid, role) === "match";
}

export function isVerifyEntryAlive(pid: number): boolean {
  return isProcessAlive(pid) && isExpectedVerifyProcess(pid, "entry");
}

const resolveProcessInspector = (
  deps?: Pick<InstanceDeps, "checkPidAlive" | "checkProcessMatches" | "inspectProcess">,
): ((pid: number, role: VerifyProcessRole) => VerifyProcessMatch) => {
  if (deps?.inspectProcess !== undefined) return deps.inspectProcess;
  if (deps?.checkProcessMatches !== undefined) {
    const matcher = deps.checkProcessMatches;
    return (pid, role) => (matcher(pid, role) ? "match" : "mismatch");
  }
  return deps?.checkPidAlive !== undefined ? () => "match" : inspectVerifyProcess;
};

export const instanceRecordPath = (instanceDir: string): string => join(instanceDir, INSTANCE_RECORD_FILE);

export async function writeInstanceRecord(instanceDir: string, record: InstanceRecord): Promise<void> {
  await mkdir(instanceDir, { recursive: true, mode: 0o700 });
  const targetPath = instanceRecordPath(instanceDir);
  const tmpPath = join(instanceDir, `.${INSTANCE_RECORD_FILE}.tmp-${String(process.pid)}-${randomBytes(4).toString("hex")}`);
  await writeFile(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    await rename(tmpPath, targetPath);
  } catch (err: unknown) {
    try {
      await rm(tmpPath, { force: true });
    } catch (rmErr: unknown) {
      if (!isErrorCode(rmErr, "ENOENT")) throw new AggregateError([err, rmErr], "Failed to write instance record and clean temp file.", { cause: rmErr });
    }
    throw err;
  }
}

export async function readInstanceRecord(instanceDir: string): Promise<InstanceRecord | null> {
  let raw: string;
  try {
    raw = await readFile(instanceRecordPath(instanceDir), "utf8");
  } catch (err: unknown) {
    if (isErrorCode(err, "ENOENT") || isErrorCode(err, "ENOTDIR")) return null;
    throw err;
  }
  try {
    return parseJson(raw, InstanceRecordSchema);
  } catch (err: unknown) {
    if (err instanceof SyntaxError || err instanceof z.ZodError || err instanceof Error) return null;
    throw err;
  }
}

export async function removeInstanceRecord(instanceDir: string): Promise<void> {
  await rm(instanceRecordPath(instanceDir), { force: true });
}

export function formatIdleDuration(idleMs: number): string {
  const sec = Math.max(0, Math.floor(idleMs / 1_000));
  if (sec < 60) return `${String(sec)}s`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${String(mins)}m`;
  const hours = Math.floor(mins / 60);
  return hours < 24 ? `${String(hours)}h` : `${String(Math.floor(hours / 24))}d`;
}

export function formatListedInstanceLine(entry: ListedVerifyInstance): string {
  return `${entry.instanceName}\tsession=${entry.hcSession}\tstatus=${entry.alive ? "alive" : "dead"}\tidle=${formatIdleDuration(entry.idleMs)}`;
}

export function buildStopEnvForRecord(
  instanceDir: string,
  record: InstanceRecord,
  baseEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const next: Record<string, string | undefined> = { ...baseEnv };
  Reflect.deleteProperty(next, HC_SOCKET_ENV);
  Reflect.deleteProperty(next, HC_TERMINAL_SOCKET_ENV);
  next[HC_SESSION_ENV] = record.hcSession;
  next[XDG_STATE_HOME_ENV] = record.xdgStateHome ?? join(instanceDir, REAL_VERIFY_HC_STATE_SUBDIR);
  next[XDG_RUNTIME_DIR_ENV] = record.xdgRuntimeDir ?? record.ownedRuntimeDir ?? deriveRealVerifyRuntimeDir(instanceDir);
  return next;
}

async function resolveSafeDirInsideRoot(verifyRoot: string, realRoot: string, name: string): Promise<string | null> {
  const candidate = join(verifyRoot, name);
  let info;
  try {
    info = await lstat(candidate);
  } catch (err: unknown) {
    if (isErrorCode(err, "ENOENT")) return null;
    throw err;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return null;
  const resolved = await realpath(candidate);
  return dirname(resolved) === realRoot && resolved.startsWith(`${realRoot}${sep}`) ? candidate : null;
}

type ProcessTarget = readonly [number, VerifyProcessRole];
type TerminateDeps = Required<Pick<InstanceDeps, "checkPidAlive" | "inspectProcess" | "signalPid" | "waitMs">>;

function unverifiedFailure(pid: number, role: VerifyProcessRole): TerminateFailure {
  return { pid, role, reason: "unverified-identity", detail: "could not verify process identity while pid is still alive" };
}

function classifyTargets(
  candidates: readonly ProcessTarget[],
  deps: Pick<TerminateDeps, "checkPidAlive" | "inspectProcess">,
): { readonly alive: ProcessTarget[]; readonly failures: TerminateFailure[] } {
  const alive: ProcessTarget[] = [];
  const failures: TerminateFailure[] = [];
  for (const pair of candidates) {
    const [pid, role] = pair;
    if (!deps.checkPidAlive(pid)) continue;
    const identity = deps.inspectProcess(pid, role);
    if (identity === "match") alive.push(pair);
    else if (identity === "unknown" && deps.checkPidAlive(pid)) failures.push(unverifiedFailure(pid, role));
  }
  return { alive, failures };
}

async function pollTargetsUntilGone(
  targets: readonly ProcessTarget[],
  timeoutMs: number,
  deps: Pick<TerminateDeps, "checkPidAlive" | "inspectProcess" | "waitMs">,
): Promise<{ readonly remaining: ProcessTarget[]; readonly failures: TerminateFailure[] }> {
  const deadline = Date.now() + timeoutMs;
  let state = classifyTargets(targets, deps);
  while (state.alive.length > 0 && Date.now() < deadline) {
    await deps.waitMs(TERMINATE_POLL_MS);
    const next = classifyTargets(state.alive, deps);
    state = { alive: next.alive, failures: [...state.failures, ...next.failures] };
  }
  return { remaining: state.alive, failures: state.failures };
}

async function terminateProcessTree(record: InstanceRecord, deps: TerminateDeps): Promise<TerminateResult> {
  const rawCandidates: ReadonlyArray<readonly [number | null, VerifyProcessRole]> = [[record.pid, "entry"], [record.cliPid, "cli"]];
  const candidates = rawCandidates.filter((pair): pair is ProcessTarget => {
    const [pid] = pair;
    return pid !== null && pid > 0 && pid !== process.pid;
  });
  const initial = classifyTargets(candidates, deps);
  if (initial.alive.length === 0) {
    return initial.failures.length > 0 ? { ok: false, failures: initial.failures } : { ok: true, signaledPids: [] };
  }
  const signaledPids = initial.alive.map(([pid]) => pid);
  for (const [pid] of initial.alive) deps.signalPid(pid, "SIGTERM");
  const afterTerm = await pollTargetsUntilGone(initial.alive, TERMINATE_GRACE_MS, deps);
  const allFailures: TerminateFailure[] = [...initial.failures, ...afterTerm.failures];
  if (afterTerm.remaining.length === 0) {
    return allFailures.length > 0 ? { ok: false, failures: allFailures } : { ok: true, signaledPids };
  }
  for (const [pid] of afterTerm.remaining) deps.signalPid(pid, "SIGKILL");
  const afterKill = await pollTargetsUntilGone(afterTerm.remaining, 1_000, deps);
  allFailures.push(...afterKill.failures);
  for (const [pid, role] of afterKill.remaining) {
    allFailures.push({ pid, role, reason: "timeout", detail: "process remained alive after SIGTERM and SIGKILL" });
  }
  return allFailures.length > 0 ? { ok: false, failures: allFailures } : { ok: true, signaledPids };
}

export function stopRecordedInstanceProcesses(
  record: InstanceRecord,
  deps?: Pick<InstanceDeps, "checkPidAlive" | "checkProcessMatches" | "inspectProcess" | "signalPid" | "waitMs">,
): Promise<TerminateResult> {
  return terminateProcessTree(record, {
    checkPidAlive: deps?.checkPidAlive ?? isProcessAlive,
    inspectProcess: resolveProcessInspector(deps),
    signalPid: deps?.signalPid ?? defaultSignalPid,
    waitMs: deps?.waitMs ?? defaultWaitMs,
  });
}

async function readRealVerifyRoot(verifyRoot: string): Promise<string | null> {
  let rootStat;
  try {
    rootStat = await lstat(verifyRoot);
  } catch (err: unknown) {
    if (isErrorCode(err, "ENOENT")) return null;
    throw err;
  }
  return rootStat.isSymbolicLink() || !rootStat.isDirectory() ? null : realpath(verifyRoot);
}

interface SweepSingleContext {
  readonly verifyRoot: string;
  readonly realRoot: string;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly checkPidAlive: (pid: number) => boolean;
  readonly inspectProcess: (pid: number, role: VerifyProcessRole) => VerifyProcessMatch;
  readonly pathExists: (targetPath: string) => boolean;
  readonly signalPid: (pid: number, signal: NodeJS.Signals) => boolean;
  readonly stopSession: NonNullable<InstanceDeps["stopSession"]>;
  readonly cleanRuntimeDir: NonNullable<InstanceDeps["cleanRuntimeDir"]>;
  readonly waitMs: (ms: number) => Promise<void>;
  readonly writeStderr: (line: string) => void;
}

async function sweepSingleEntry(name: string, ctx: SweepSingleContext): Promise<"removed" | "skipped" | "failed"> {
  const instanceDir = await resolveSafeDirInsideRoot(ctx.verifyRoot, ctx.realRoot, name);
  if (instanceDir === null) return "skipped";
  const record = await readInstanceRecord(instanceDir);
  if (record === null || (ctx.checkPidAlive(record.pid) && ctx.inspectProcess(record.pid, "entry") === "match" && ctx.pathExists(record.cwd))) return "skipped";

  const term = await terminateProcessTree(record, ctx);
  if (!term.ok) {
    const summary = term.failures.map((f) => `${f.role} pid=${String(f.pid)} (${f.reason})`).join("; ");
    ctx.writeStderr(`[verify:real] stale sweep could not stop recorded process(es) for ${name}: ${summary}\n`);
    return "failed";
  }
  const stopRes = await ctx.stopSession({ hcSession: record.hcSession, verifyEnv: buildStopEnvForRecord(instanceDir, record, ctx.baseEnv) });
  if (stopRes.kind === "failed") {
    ctx.writeStderr(`[verify:real] stale sweep failed to stop session ${record.hcSession} for ${name}: ${stopRes.reason}\n`);
    return "failed";
  }
  const postDir = await resolveSafeDirInsideRoot(ctx.verifyRoot, ctx.realRoot, name);
  if (postDir !== null) await rm(postDir, { recursive: true, force: true });
  if (record.ownedRuntimeDir !== null) {
    const rtClean = await ctx.cleanRuntimeDir(record.ownedRuntimeDir);
    if (!rtClean.ok) {
      ctx.writeStderr(`[verify:real] stale sweep could not remove runtime dir ${record.ownedRuntimeDir}: ${rtClean.reason}\n`);
      return "failed";
    }
  }
  return "removed";
}

export async function sweepStaleInstances(
  verifyRoot: string,
  options: { readonly excludeInstanceName?: string; readonly env: Readonly<Record<string, string | undefined>>; readonly deps?: InstanceDeps },
): Promise<StaleSweepResult> {
  const realRoot = await readRealVerifyRoot(verifyRoot);
  if (realRoot === null) return { removedInstances: [], skippedInstances: [], failedInstances: [] };
  const ctx: SweepSingleContext = {
    verifyRoot, realRoot, baseEnv: options.env,
    checkPidAlive: options.deps?.checkPidAlive ?? isProcessAlive,
    inspectProcess: resolveProcessInspector(options.deps),
    pathExists: options.deps?.pathExists ?? existsSync,
    signalPid: options.deps?.signalPid ?? defaultSignalPid,
    stopSession: options.deps?.stopSession ?? stopHerdrCoreSession,
    cleanRuntimeDir: options.deps?.cleanRuntimeDir ?? cleanSafeOwnedRuntimeDir,
    waitMs: options.deps?.waitMs ?? defaultWaitMs,
    writeStderr: options.deps?.writeStderr ?? ((line) => { process.stderr.write(line); }),
  };
  const removedInstances: string[] = [];
  const skippedInstances: string[] = [];
  const failedInstances: string[] = [];
  for (const name of (await readdir(verifyRoot)).sort()) {
    if (name === options.excludeInstanceName) { skippedInstances.push(name); continue; }
    const outcome = await sweepSingleEntry(name, ctx);
    if (outcome === "removed") removedInstances.push(name);
    else if (outcome === "failed") failedInstances.push(name);
    else skippedInstances.push(name);
  }
  return { removedInstances, skippedInstances, failedInstances };
}

export async function listVerifyInstances(
  verifyRoot: string,
  deps?: Pick<InstanceDeps, "nowMs" | "checkPidAlive" | "checkProcessMatches" | "inspectProcess">,
): Promise<readonly ListedVerifyInstance[]> {
  const realRoot = await readRealVerifyRoot(verifyRoot);
  if (realRoot === null) return [];
  const nowMs = (deps?.nowMs ?? Date.now)();
  const checkPidAlive = deps?.checkPidAlive ?? isProcessAlive;
  const inspectProcess = resolveProcessInspector(deps);
  const results: ListedVerifyInstance[] = [];
  for (const name of (await readdir(verifyRoot)).sort()) {
    const instanceDir = await resolveSafeDirInsideRoot(verifyRoot, realRoot, name);
    if (instanceDir === null) continue;
    const dirStat = await lstat(instanceDir);
    const record = await readInstanceRecord(instanceDir);
    if (record !== null) {
      const updatedMs = Date.parse(record.updatedAt);
      const lastActiveMs = Number.isFinite(updatedMs) ? Math.max(updatedMs, dirStat.mtimeMs) : dirStat.mtimeMs;
      results.push({ instanceName: record.instanceName, hcSession: record.hcSession, alive: checkPidAlive(record.pid) && inspectProcess(record.pid, "entry") === "match", idleMs: Math.max(0, nowMs - lastActiveMs), hasRecord: true });
    } else {
      results.push({ instanceName: name, hcSession: deriveRealVerifyHcSession(instanceDir), alive: false, idleMs: Math.max(0, nowMs - dirStat.mtimeMs), hasRecord: false });
    }
  }
  return results;
}
