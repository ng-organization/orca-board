import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type { InstallMethod, InstallReceipt } from "@orca-board/contract";
import {
  createOwnedLockReleaseCallback,
  isFsErrnoCode,
  readRawLockSnapshot,
  syncDirectoryFd,
  tryAtomicallyReplaceStalePidLock,
  tryCreateExclusivePidLock,
  type ObservedRawFileLock,
} from "../files/exclusive-pid-lock.ts";
import { assertNotOwnerCopyInIsolatedRun } from "../paths/owner-copy.ts";

export const UPGRADE_LOCK_FILE_NAME = "upgrade.lock";
export const UPGRADE_STATE_FILE_NAME = "upgrade-state.json";

const DEFAULT_MAX_LOCK_ATTEMPTS = 8;
const DEFAULT_CORRUPT_LOCK_GRACE_MS = 40;

export interface UpgradeLockRecord {
  readonly pid: number;
  readonly startedAt: string;
}

export interface UpgradeStateRecord {
  readonly phase: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly toReleaseSeq?: number | null;
  readonly toBuildId?: string;
  readonly installMethod?: InstallMethod;
  readonly backupPath?: string | null;
  readonly previousPid?: number | null;
  readonly previousReceipt?: InstallReceipt | null;
  readonly startedAt?: string;
}

export type AcquireUpgradeLockResult =
  | {
      readonly ok: true;
      readonly lockPath: string;
      readonly pid: number;
      readonly reclaimedDeadPid: number | null;
      readonly release: () => void;
    }
  | {
      readonly ok: false;
      readonly lockPath: string;
      readonly holderPid: number | null;
      readonly startedAt: string | null;
    };

export type ReadUpgradeStateResult =
  | { readonly ok: true; readonly path: string; readonly state: UpgradeStateRecord }
  | {
      readonly ok: false;
      readonly kind: "missing" | "invalid";
      readonly path: string;
      readonly detail: string;
    };

export function resolveUpgradeLockPath(stateDir: string): string {
  return join(stateDir, UPGRADE_LOCK_FILE_NAME);
}

export function resolveUpgradeStatePath(stateDir: string): string {
  return join(stateDir, UPGRADE_STATE_FILE_NAME);
}

export function hasUpgradeStateFile(stateDir: string): boolean {
  return existsSync(resolveUpgradeStatePath(stateDir));
}

async function parseObservedLock(rawLock: ObservedRawFileLock): Promise<UpgradeLockRecord | null> {
  if (rawLock.raw.trim().length === 0) return null;
  const [{ parseJson }, { z }] = await Promise.all([
    import("@orca-board/contract"),
    import("zod"),
  ]);
  const LockSchema = z.looseObject({
    pid: z.number().int().positive(),
    startedAt: z.string().min(1),
  });
  try {
    const parsed = parseJson(rawLock.raw, LockSchema);
    return { pid: parsed.pid, startedAt: parsed.startedAt };
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

async function inspectExistingLockWithGrace(
  lockPath: string,
  graceMs: number,
): Promise<{ readonly observed: ObservedRawFileLock; readonly parsed: UpgradeLockRecord | null } | null> {
  let observed = readRawLockSnapshot(lockPath);
  if (observed === null) return null;
  let parsed = await parseObservedLock(observed);
  if (parsed === null && graceMs > 0 && Date.now() - observed.mtimeMs < graceMs) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, graceMs);
    });
    observed = readRawLockSnapshot(lockPath);
    if (observed === null) return null;
    parsed = await parseObservedLock(observed);
  }
  return { observed, parsed };
}

async function tryAcquireOrReclaimOnce(params: {
  readonly lockPath: string;
  readonly ownerPid: number;
  readonly startedAt: string;
  readonly graceMs: number;
  readonly isProcessAlive: (pid: number) => boolean | Promise<boolean>;
}): Promise<{ readonly done: true; readonly result: AcquireUpgradeLockResult } | { readonly done: false }> {
  const exclusive = tryCreateExclusivePidLock(params.lockPath, params.ownerPid, params.startedAt);
  if (exclusive !== null) {
    return {
      done: true,
      result: {
        ok: true,
        lockPath: params.lockPath,
        pid: params.ownerPid,
        reclaimedDeadPid: null,
        release: createOwnedLockReleaseCallback(params.lockPath, exclusive),
      },
    };
  }
  const inspected = await inspectExistingLockWithGrace(params.lockPath, params.graceMs);
  if (inspected === null) return { done: false };
  if (inspected.parsed !== null && (await params.isProcessAlive(inspected.parsed.pid))) {
    return {
      done: true,
      result: {
        ok: false,
        lockPath: params.lockPath,
        holderPid: inspected.parsed.pid,
        startedAt: inspected.parsed.startedAt,
      },
    };
  }
  const replaced = await tryAtomicallyReplaceStalePidLock({
    lockPath: params.lockPath,
    lockFileName: UPGRADE_LOCK_FILE_NAME,
    observed: inspected.observed,
    ownerPid: params.ownerPid,
    startedAt: params.startedAt,
    isProcessAlive: params.isProcessAlive,
  });
  if (replaced === null) return { done: false };
  return {
    done: true,
    result: {
      ok: true,
      lockPath: params.lockPath,
      pid: params.ownerPid,
      reclaimedDeadPid: inspected.parsed?.pid ?? null,
      release: createOwnedLockReleaseCallback(params.lockPath, replaced),
    },
  };
}

export async function acquireUpgradeLock(options: {
  readonly stateDir: string;
  readonly isProcessAlive: (pid: number) => boolean | Promise<boolean>;
  readonly pid?: number;
  readonly nowIso?: string;
  readonly corruptGraceMs?: number;
}): Promise<AcquireUpgradeLockResult> {
  const lockPath = resolveUpgradeLockPath(options.stateDir);
  assertNotOwnerCopyInIsolatedRun({ dirs: [options.stateDir], files: [lockPath] });
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  const ownerPid = options.pid ?? process.pid;
  const startedAt = options.nowIso ?? new Date().toISOString();
  const graceMs = options.corruptGraceMs ?? DEFAULT_CORRUPT_LOCK_GRACE_MS;

  for (let attempt = 0; attempt < DEFAULT_MAX_LOCK_ATTEMPTS; attempt += 1) {
    const step = await tryAcquireOrReclaimOnce({
      lockPath,
      ownerPid,
      startedAt,
      graceMs,
      isProcessAlive: options.isProcessAlive,
    });
    if (step.done) return step.result;
  }
  const last = readRawLockSnapshot(lockPath);
  const lastParsed = last !== null ? await parseObservedLock(last) : null;
  return {
    ok: false,
    lockPath,
    holderPid: lastParsed?.pid ?? null,
    startedAt: lastParsed?.startedAt ?? null,
  };
}

export function writeUpgradeStateAtomic(stateDir: string, state: UpgradeStateRecord): string {
  const statePath = resolveUpgradeStatePath(stateDir);
  assertNotOwnerCopyInIsolatedRun({ dirs: [stateDir], files: [statePath] });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const tmpPath = join(
    stateDir,
    `.${UPGRADE_STATE_FILE_NAME}.${randomBytes(5).toString("hex")}.tmp`,
  );
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, "w", 0o600);
    writeSync(fd, payload, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, statePath);
    syncDirectoryFd(stateDir);
    return statePath;
  } catch (err: unknown) {
    if (fd !== null) closeSync(fd);
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

async function parseUpgradeStatePayload(
  raw: string,
  statePath: string,
): Promise<ReadUpgradeStateResult> {
  const [{ InstallMethodSchema, InstallReceiptSchema, parseJson }, { z }] = await Promise.all([
    import("@orca-board/contract"),
    import("zod"),
  ]);
  const StateSchema = z.looseObject({
    phase: z.string(),
    fromVersion: z.string(),
    toVersion: z.string(),
    toReleaseSeq: z.number().int().positive().nullable().optional(),
    toBuildId: z.string().optional(),
    installMethod: InstallMethodSchema.optional(),
    backupPath: z.string().nullable().optional(),
    previousPid: z.number().int().nullable().optional(),
    previousReceipt: InstallReceiptSchema.nullable().optional(),
    startedAt: z.string().optional(),
  });
  try {
    const p = parseJson(raw, StateSchema);
    return {
      ok: true,
      path: statePath,
      state: {
        phase: p.phase,
        fromVersion: p.fromVersion,
        toVersion: p.toVersion,
        ...(p.toReleaseSeq !== undefined ? { toReleaseSeq: p.toReleaseSeq } : {}),
        ...(p.toBuildId !== undefined ? { toBuildId: p.toBuildId } : {}),
        ...(p.installMethod !== undefined ? { installMethod: p.installMethod } : {}),
        ...(p.backupPath !== undefined ? { backupPath: p.backupPath } : {}),
        ...(p.previousPid !== undefined ? { previousPid: p.previousPid } : {}),
        ...(p.previousReceipt !== undefined ? { previousReceipt: p.previousReceipt } : {}),
        ...(p.startedAt !== undefined ? { startedAt: p.startedAt } : {}),
      },
    };
  } catch (err: unknown) {
    return {
      ok: false,
      kind: "invalid",
      path: statePath,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function readUpgradeState(stateDir: string): Promise<ReadUpgradeStateResult> {
  const statePath = resolveUpgradeStatePath(stateDir);
  let raw: string;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (err: unknown) {
    return {
      ok: false,
      kind: isFsErrnoCode(err, "ENOENT") ? "missing" : "invalid",
      path: statePath,
      detail: isFsErrnoCode(err, "ENOENT")
        ? `${UPGRADE_STATE_FILE_NAME} not found`
        : err instanceof Error
          ? err.message
          : String(err),
    };
  }
  return parseUpgradeStatePayload(raw, statePath);
}

export function clearUpgradeState(stateDir: string): void {
  const statePath = resolveUpgradeStatePath(stateDir);
  assertNotOwnerCopyInIsolatedRun({ files: [statePath] });
  rmSync(statePath, { force: true });
}
