import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { basename, dirname, join, sep } from "node:path";
import { parseJson } from "@orca-board/contract";
import {
  DEFAULTS_TOML_PATH, HC_SESSION_ENV, HC_SOCKET_ENV, HC_TERMINAL_SOCKET_ENV, REAL_VERIFY_HC_STATE_SUBDIR,
  XDG_RUNTIME_DIR_ENV, XDG_STATE_HOME_ENV, deriveIsolatedPort, deriveRealVerifyHcSession, deriveRealVerifyRuntimeDir,
} from "@orca-board/host-runtime";
import { z } from "zod";
import { defaultReadPsTable, isZombieStat } from "../ios-sim-check/process-tree.ts";
import { cleanSafeOwnedRuntimeDir, stopHerdrCoreSession, type HcStopResult } from "./real-verify-hc.ts";

const INSTANCE_RECORD_FILE = "instance.json";
const SHUTDOWN_GRACE_BUFFER_MS = 1_000;
const TERMINATE_POLL_MS = 50;
const KILL_WAIT_MS = 1_000;
export const PORT_RELEASE_TIMEOUT_MS = 3_000;
const SLEEP_GATE = new Int32Array(new SharedArrayBuffer(4));

const isErrorCode = (err: unknown, code: string): boolean => err instanceof Error && "code" in err && err.code === code;

function readDefaultShutdownGraceMs(): number {
  const content = readFileSync(DEFAULTS_TOML_PATH, "utf8");
  const match = /^\s*shutdown_grace_ms\s*=\s*(\d+)\s*$/mu.exec(content);
  const parsed = match?.[1] !== undefined ? Number(match[1]) : Number.NaN;
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid or missing shutdown_grace_ms in ${DEFAULTS_TOML_PATH}`);
  }
  return parsed;
}

/** Exceeds host-runtime's `shutdown_grace_ms` (packages/host-runtime/src/config/defaults.toml) so normal shutdown is not prematurely SIGKILLed. */
export const TERMINATE_GRACE_MS = readDefaultShutdownGraceMs() + SHUTDOWN_GRACE_BUFFER_MS;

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
  port: z.number().int().positive().nullable().optional(),
  pidStartTime: z.string().min(1).nullable().optional(),
  cliStartTime: z.string().min(1).nullable().optional(),
  serverPid: z.number().int().positive().nullable().optional(),
  serverStartTime: z.string().min(1).nullable().optional(),
});

export type InstanceRecord = z.infer<typeof InstanceRecordSchema>;

type InstanceRecordStatus =
  | { readonly kind: "ok"; readonly record: InstanceRecord }
  | { readonly kind: "missing" }
  | { readonly kind: "corrupt"; readonly reason: string };

type VerifyProcessRole = "entry" | "cli" | "server";
type VerifyProcessMatch = "match" | "mismatch" | "unknown";

export interface ProcessExpectation {
  readonly startTime?: string | null;
  readonly instanceName?: string;
}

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
  readonly inspectProcess?: (pid: number, role: VerifyProcessRole, expected?: ProcessExpectation) => VerifyProcessMatch;
  readonly pathExists?: (targetPath: string) => boolean;
  readonly signalPid?: (pid: number, signal: NodeJS.Signals) => boolean;
  readonly isPortListening?: (port: number) => Promise<boolean>;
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

const defaultWaitMs = (ms: number): Promise<void> => {
  Atomics.wait(SLEEP_GATE, 0, 0, Math.max(0, ms));
  return Promise.resolve();
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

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

export function isPortListening(port: number): Promise<boolean> {
  return new Promise<boolean>((resolvePromise) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (open: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolvePromise(open);
    };
    socket.setTimeout(300);
    socket.once("connect", () => { finish(true); });
    socket.once("timeout", () => { finish(false); });
    socket.once("error", () => { finish(false); });
  });
}

export function readProcessStartTime(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const table = defaultReadPsTable();
  if (!table.ok) return null;
  const entry = table.entries.find((item) => item.pid === pid);
  if (entry === undefined) return null;
  const normalized = entry.lstart.trim().replace(/\s+/gu, " ");
  return normalized.length > 0 ? normalized : null;
}

export function findDirectChildPid(parentPid: number): number | null {
  if (!Number.isInteger(parentPid) || parentPid <= 0) return null;
  const table = defaultReadPsTable();
  if (!table.ok) return null;
  const entry = table.entries.find(
    (item) => item.ppid === parentPid && item.pid !== parentPid && item.pid > 0 && !isZombieStat(item.stat),
  );
  return entry?.pid ?? null;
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

function commandMatchesInstanceName(command: string, instanceName: string): boolean {
  const pattern = new RegExp(`(?:^|\\s)--instance(?:=|\\s+)${escapeRegExp(instanceName)}(?:\\s|$)`, "u");
  if (pattern.test(command)) return true;
  return instanceName === "default" && !/(?:^|\s)--instance(?:=|\s+)/u.test(command);
}

function matchesRoleCommand(command: string, role: VerifyProcessRole, expected?: ProcessExpectation): boolean | "unknown" {
  if (role === "entry") {
    if (!command.includes("real-verify")) return false;
    return expected?.instanceName === undefined || commandMatchesInstanceName(command, expected.instanceName);
  }
  if (role === "cli") {
    return command.replaceAll("\\", "/").includes("apps/cli/src/bin.ts");
  }
  return expected?.startTime !== undefined && expected.startTime !== null ? true : "unknown";
}

function inspectVerifyProcess(pid: number, role: VerifyProcessRole, expected?: ProcessExpectation): VerifyProcessMatch {
  if (!Number.isInteger(pid) || pid <= 0) return "mismatch";
  const ps = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
  if (ps.error !== undefined || ps.status !== 0) return "unknown";
  const command = ps.stdout.trim();
  if (command.length === 0) return "unknown";
  const cmdMatch = matchesRoleCommand(command, role, expected);
  if (cmdMatch === "unknown") return "unknown";
  if (!cmdMatch) return "mismatch";
  if (expected?.startTime === undefined || expected.startTime === null) return "unknown";
  const actualStart = readProcessStartTime(pid);
  if (actualStart === null) return "unknown";
  return actualStart === expected.startTime ? "match" : "mismatch";
}

type VerifyProcessState = "match" | "mismatch" | "dead" | "unknown";

function checkVerifyProcessState(
  pid: number,
  role: VerifyProcessRole,
  expected?: ProcessExpectation,
): VerifyProcessState {
  if (!isProcessAlive(pid)) return "dead";
  return inspectVerifyProcess(pid, role, expected);
}

export function isVerifyEntryAlive(pid: number, expected?: ProcessExpectation): boolean {
  return checkVerifyProcessState(pid, "entry", expected) === "match";
}

export function withDiscoveredServerPid(record: InstanceRecord): InstanceRecord {
  if (record.serverPid !== null && record.serverPid !== undefined) return record;
  if (record.cliPid === null) return record;
  if (checkVerifyProcessState(record.cliPid, "cli", { startTime: record.cliStartTime ?? null }) !== "match") {
    return record;
  }
  const serverPid = findDirectChildPid(record.cliPid);
  if (serverPid === null) return record;
  return { ...record, serverPid, serverStartTime: readProcessStartTime(serverPid) };
}

const resolveProcessInspector = (
  deps?: Pick<InstanceDeps, "checkPidAlive" | "checkProcessMatches" | "inspectProcess">,
): ((pid: number, role: VerifyProcessRole, expected?: ProcessExpectation) => VerifyProcessMatch) => {
  if (deps?.inspectProcess !== undefined) return deps.inspectProcess;
  if (deps?.checkProcessMatches !== undefined) {
    const matcher = deps.checkProcessMatches;
    return (pid, role) => (matcher(pid, role) ? "match" : "mismatch");
  }
  return deps?.checkPidAlive !== undefined ? () => "match" : inspectVerifyProcess;
};

/** Like the inspector above: a caller that fakes the processes is in a made-up world, so no real port is dialled. */
const resolvePortProbe = (deps?: Pick<InstanceDeps, "checkPidAlive" | "isPortListening">): ((port: number) => Promise<boolean>) =>
  deps?.isPortListening ?? (deps?.checkPidAlive !== undefined ? () => Promise.resolve(false) : isPortListening);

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

async function readInstanceRecordStatus(instanceDir: string): Promise<InstanceRecordStatus> {
  let raw: string;
  try {
    raw = await readFile(instanceRecordPath(instanceDir), "utf8");
  } catch (err: unknown) {
    if (isErrorCode(err, "ENOENT") || isErrorCode(err, "ENOTDIR")) return { kind: "missing" };
    throw err;
  }
  try {
    return { kind: "ok", record: parseJson(raw, InstanceRecordSchema) };
  } catch (err: unknown) {
    if (err instanceof Error) return { kind: "corrupt", reason: err.message };
    throw err;
  }
}

export async function readInstanceRecord(instanceDir: string): Promise<InstanceRecord | null> {
  const status = await readInstanceRecordStatus(instanceDir);
  return status.kind === "ok" ? status.record : null;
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

interface ProcessTarget {
  readonly pid: number;
  readonly role: VerifyProcessRole;
  readonly expected: ProcessExpectation;
}

type TerminateDeps = Required<Pick<InstanceDeps, "nowMs" | "checkPidAlive" | "inspectProcess" | "signalPid" | "waitMs">>;

function unverifiedFailure(pid: number, role: VerifyProcessRole): TerminateFailure {
  return { pid, role, reason: "unverified-identity", detail: "could not verify process identity while pid is still alive" };
}

function classifyTargets(
  candidates: readonly ProcessTarget[],
  deps: Pick<TerminateDeps, "checkPidAlive" | "inspectProcess">,
): { readonly alive: ProcessTarget[]; readonly failures: TerminateFailure[] } {
  const alive: ProcessTarget[] = [];
  const failures: TerminateFailure[] = [];
  for (const target of candidates) {
    if (!deps.checkPidAlive(target.pid)) continue;
    const identity = deps.inspectProcess(target.pid, target.role, target.expected);
    if (identity === "match") alive.push(target);
    else if (identity === "unknown" && deps.checkPidAlive(target.pid)) failures.push(unverifiedFailure(target.pid, target.role));
  }
  return { alive, failures };
}

async function pollTargetsUntilGone(
  targets: readonly ProcessTarget[],
  timeoutMs: number,
  deps: Pick<TerminateDeps, "nowMs" | "checkPidAlive" | "inspectProcess" | "waitMs">,
): Promise<{ readonly remaining: ProcessTarget[]; readonly failures: TerminateFailure[] }> {
  const deadline = deps.nowMs() + timeoutMs;
  let state = classifyTargets(targets, deps);
  while (state.alive.length > 0 && deps.nowMs() < deadline) {
    await deps.waitMs(TERMINATE_POLL_MS);
    const next = classifyTargets(state.alive, deps);
    state = { alive: next.alive, failures: [...state.failures, ...next.failures] };
  }
  return { remaining: state.alive, failures: state.failures };
}

function buildProcessTargets(record: InstanceRecord): ProcessTarget[] {
  const raw: ReadonlyArray<{ readonly pid: number | null | undefined; readonly role: VerifyProcessRole; readonly expected: ProcessExpectation }> = [
    { pid: record.pid, role: "entry", expected: { startTime: record.pidStartTime ?? null, instanceName: record.instanceName } },
    { pid: record.cliPid, role: "cli", expected: { startTime: record.cliStartTime ?? null } },
    { pid: record.serverPid, role: "server", expected: { startTime: record.serverStartTime ?? null } },
  ];
  const targets: ProcessTarget[] = [];
  for (const item of raw) {
    if (item.pid !== null && item.pid !== undefined && item.pid > 0 && item.pid !== process.pid) {
      targets.push({ pid: item.pid, role: item.role, expected: item.expected });
    }
  }
  return targets;
}

async function terminateProcessTree(record: InstanceRecord, deps: TerminateDeps): Promise<TerminateResult> {
  const candidates = buildProcessTargets(record);
  const initial = classifyTargets(candidates, deps);
  if (initial.alive.length === 0) {
    return initial.failures.length > 0 ? { ok: false, failures: initial.failures } : { ok: true, signaledPids: [] };
  }
  const signaledPids = initial.alive.map((t) => t.pid);
  for (const target of initial.alive) deps.signalPid(target.pid, "SIGTERM");
  const afterTerm = await pollTargetsUntilGone(initial.alive, TERMINATE_GRACE_MS, deps);
  const allFailures: TerminateFailure[] = [...initial.failures, ...afterTerm.failures];
  if (afterTerm.remaining.length === 0) {
    return allFailures.length > 0 ? { ok: false, failures: allFailures } : { ok: true, signaledPids };
  }
  for (const target of afterTerm.remaining) deps.signalPid(target.pid, "SIGKILL");
  const afterKill = await pollTargetsUntilGone(afterTerm.remaining, KILL_WAIT_MS, deps);
  allFailures.push(...afterKill.failures);
  for (const target of afterKill.remaining) {
    allFailures.push({ pid: target.pid, role: target.role, reason: "timeout", detail: "process remained alive after SIGTERM and SIGKILL" });
  }
  return allFailures.length > 0 ? { ok: false, failures: allFailures } : { ok: true, signaledPids };
}

export function stopRecordedInstanceProcesses(
  record: InstanceRecord,
  deps?: Pick<InstanceDeps, "nowMs" | "checkPidAlive" | "checkProcessMatches" | "inspectProcess" | "signalPid" | "waitMs">,
): Promise<TerminateResult> {
  return terminateProcessTree(record, {
    nowMs: deps?.nowMs ?? Date.now,
    checkPidAlive: deps?.checkPidAlive ?? isProcessAlive,
    inspectProcess: resolveProcessInspector(deps),
    signalPid: deps?.signalPid ?? defaultSignalPid,
    waitMs: deps?.waitMs ?? defaultWaitMs,
  });
}

export type OwnRecordStatus =
  | { readonly kind: "ok"; readonly record: InstanceRecord }
  | { readonly kind: "missing" }
  | { readonly kind: "unknown"; readonly detail: string };

/** The record in `instanceDir`, only when it can be read and names this instance; nothing else may be acted on. */
export async function readOwnInstanceRecord(instanceDir: string): Promise<OwnRecordStatus> {
  const status = await readInstanceRecordStatus(instanceDir);
  if (status.kind === "missing") return status;
  const recPath = instanceRecordPath(instanceDir);
  if (status.kind === "corrupt") return { kind: "unknown", detail: `unreadable instance record "${recPath}" (${status.reason})` };
  if (status.record.instanceName !== basename(instanceDir)) {
    return { kind: "unknown", detail: `instance record "${recPath}" belongs to instance ${status.record.instanceName}` };
  }
  return status;
}

export type InstancePresence =
  | { readonly state: "gone" }
  | { readonly state: "present" | "unknown"; readonly detail: string };

type PresenceDeps = Pick<InstanceDeps, "nowMs" | "waitMs" | "checkPidAlive" | "checkProcessMatches" | "inspectProcess" | "isPortListening">;

/**
 * The one answer to "is this instance still there?", asked before its record or directory is overwritten or removed.
 * Only "gone" allows that: any recorded process that is ours, or its port still listening, is "present";
 * anything that cannot be read or does not add up is "unknown" and is to be treated as present.
 */
export async function judgeInstancePresence(instanceDir: string, deps?: PresenceDeps): Promise<InstancePresence> {
  const own = await readOwnInstanceRecord(instanceDir);
  if (own.kind === "missing") return { state: "gone" };
  if (own.kind === "unknown") return { state: "unknown", detail: own.detail };
  const { record } = own;
  const processes = classifyTargets(buildProcessTargets(record), {
    checkPidAlive: deps?.checkPidAlive ?? isProcessAlive,
    inspectProcess: resolveProcessInspector(deps),
  });
  // A record written before ports were recorded can only have meant the instance's default port; null means "no fixed port".
  const port = record.port === undefined ? deriveIsolatedPort(instanceDir) : record.port;
  const portOpen = port !== null && (await resolvePortProbe(deps)(port));
  if (processes.alive.length === 0 && processes.failures.length === 0 && !portOpen) return { state: "gone" };
  const found = [
    ...processes.alive.map((t) => `${t.role} pid=${String(t.pid)} is still running`),
    ...processes.failures.map((f) => `${f.role} pid=${String(f.pid)} cannot be identified`),
    ...(port === null ? [] : [`port ${String(port)} is ${portOpen ? "still" : "not"} listening`]),
  ];
  return { state: processes.alive.length > 0 || portOpen ? "present" : "unknown", detail: found.join("; ") };
}

/** Asks again until the instance is gone or `timeoutMs` passed, for processes that were just stopped to release their port. */
export async function waitForInstanceGone(instanceDir: string, timeoutMs: number, deps?: PresenceDeps): Promise<InstancePresence> {
  const nowMs = deps?.nowMs ?? Date.now;
  const deadline = nowMs() + timeoutMs;
  let presence = await judgeInstancePresence(instanceDir, deps);
  while (presence.state !== "gone" && nowMs() < deadline) {
    await (deps?.waitMs ?? defaultWaitMs)(TERMINATE_POLL_MS);
    presence = await judgeInstancePresence(instanceDir, deps);
  }
  return presence;
}

export function describeStillThere(instanceName: string, presence: Exclude<InstancePresence, { state: "gone" }>): string {
  const subject = presence.state === "present" ? `instance ${instanceName} is still there` : `cannot tell whether instance ${instanceName} is gone`;
  return `${subject} (${presence.detail})`;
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
  readonly nowMs: () => number;
  readonly checkPidAlive: (pid: number) => boolean;
  readonly inspectProcess: (pid: number, role: VerifyProcessRole, expected?: ProcessExpectation) => VerifyProcessMatch;
  readonly pathExists: (targetPath: string) => boolean;
  readonly signalPid: (pid: number, signal: NodeJS.Signals) => boolean;
  readonly isPortListening: (port: number) => Promise<boolean>;
  readonly stopSession: NonNullable<InstanceDeps["stopSession"]>;
  readonly cleanRuntimeDir: NonNullable<InstanceDeps["cleanRuntimeDir"]>;
  readonly waitMs: (ms: number) => Promise<void>;
  readonly writeStderr: (line: string) => void;
  readonly discoverServerPid: (record: InstanceRecord) => InstanceRecord;
}

/** Non-null when the sweep must not stop anything: the entry that wrote the record still runs it, or may. */
function heldByItsEntry(name: string, record: InstanceRecord, ctx: SweepSingleContext): "skipped" | "failed" | null {
  if (!ctx.checkPidAlive(record.pid)) return null;
  const entryIdentity = ctx.inspectProcess(record.pid, "entry", { startTime: record.pidStartTime ?? null, instanceName: record.instanceName });
  if (entryIdentity === "unknown") {
    ctx.writeStderr(`[verify:real] stale sweep could not verify entry pid=${String(record.pid)} for ${name}; leaving instance untouched\n`);
    return "failed";
  }
  return entryIdentity === "match" && ctx.pathExists(record.cwd) ? "skipped" : null;
}

async function sweepSingleEntry(name: string, ctx: SweepSingleContext): Promise<"removed" | "skipped" | "failed"> {
  const instanceDir = await resolveSafeDirInsideRoot(ctx.verifyRoot, ctx.realRoot, name);
  if (instanceDir === null) return "skipped";
  const own = await readOwnInstanceRecord(instanceDir);
  if (own.kind === "missing") return "skipped";
  if (own.kind === "unknown") {
    ctx.writeStderr(`[verify:real] stale sweep leaving "${instanceDir}" untouched: ${own.detail}\n`);
    return "failed";
  }
  const { record } = own;
  const held = heldByItsEntry(name, record, ctx);
  if (held !== null) return held;
  const term = await terminateProcessTree(ctx.discoverServerPid(record), ctx);
  if (!term.ok) {
    const summary = term.failures.map((f) => `${f.role} pid=${String(f.pid)} (${f.reason})`).join("; ");
    ctx.writeStderr(`[verify:real] stale sweep could not stop recorded process(es) for ${name}: ${summary}\n`);
    return "failed";
  }
  const presence = term.signaledPids.length > 0
    ? await waitForInstanceGone(instanceDir, PORT_RELEASE_TIMEOUT_MS, ctx)
    : await judgeInstancePresence(instanceDir, ctx);
  if (presence.state !== "gone") {
    ctx.writeStderr(`[verify:real] stale sweep keeping "${instanceDir}": ${describeStillThere(name, presence)}\n`);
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
  const hasFakeProcessProbe =
    options.deps?.checkPidAlive !== undefined ||
    options.deps?.checkProcessMatches !== undefined ||
    options.deps?.inspectProcess !== undefined;
  const ctx: SweepSingleContext = {
    verifyRoot, realRoot, baseEnv: options.env,
    nowMs: options.deps?.nowMs ?? Date.now,
    checkPidAlive: options.deps?.checkPidAlive ?? isProcessAlive,
    inspectProcess: resolveProcessInspector(options.deps),
    pathExists: options.deps?.pathExists ?? existsSync,
    signalPid: options.deps?.signalPid ?? defaultSignalPid,
    isPortListening: resolvePortProbe(options.deps),
    stopSession: options.deps?.stopSession ?? stopHerdrCoreSession,
    cleanRuntimeDir: options.deps?.cleanRuntimeDir ?? cleanSafeOwnedRuntimeDir,
    waitMs: options.deps?.waitMs ?? defaultWaitMs,
    writeStderr: options.deps?.writeStderr ?? ((line) => { process.stderr.write(line); }),
    discoverServerPid: hasFakeProcessProbe ? (record) => record : withDiscoveredServerPid,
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
      const expected: ProcessExpectation = { startTime: record.pidStartTime ?? null, instanceName: record.instanceName };
      results.push({ instanceName: record.instanceName, hcSession: record.hcSession, alive: checkPidAlive(record.pid) && inspectProcess(record.pid, "entry", expected) === "match", idleMs: Math.max(0, nowMs - lastActiveMs), hasRecord: true });
    } else {
      results.push({ instanceName: name, hcSession: deriveRealVerifyHcSession(instanceDir), alive: false, idleMs: Math.max(0, nowMs - dirStat.mtimeMs), hasRecord: false });
    }
  }
  return results;
}
