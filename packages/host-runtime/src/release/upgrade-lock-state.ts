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
  statSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { InstallMethod, InstallReceipt } from "@orca-board/contract";
import { assertNotOwnerCopyInIsolatedRun } from "../paths/owner-copy.ts";

export const UPGRADE_LOCK_FILE_NAME = "upgrade.lock";
export const UPGRADE_STATE_FILE_NAME = "upgrade-state.json";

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
  | { readonly ok: false; readonly kind: "missing" | "invalid"; readonly path: string; readonly detail: string };

function isErrnoCode(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && err.code === code;
}

function syncDirectory(dirPath: string): void {
  const fd = openSync(dirPath, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function resolveUpgradeLockPath(stateDir: string): string {
  return join(stateDir, UPGRADE_LOCK_FILE_NAME);
}

export function resolveUpgradeStatePath(stateDir: string): string {
  return join(stateDir, UPGRADE_STATE_FILE_NAME);
}

export function hasUpgradeStateFile(stateDir: string): boolean {
  return existsSync(resolveUpgradeStatePath(stateDir));
}

function tryCreateExclusiveLock(lockPath: string, pid: number, startedAt: string): number | null {
  const payload = `${JSON.stringify({ pid, startedAt })}\n`;
  let fd: number | null = null;
  try {
    fd = openSync(lockPath, "wx", 0o600);
    writeSync(fd, payload, 0, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    syncDirectory(dirname(lockPath));
    return statSync(lockPath).ino;
  } catch (err: unknown) {
    if (fd !== null) closeSync(fd);
    if (isErrnoCode(err, "EEXIST")) return null;
    throw err;
  }
}

async function readExistingLock(lockPath: string): Promise<UpgradeLockRecord | null> {
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf8");
  } catch (err: unknown) {
    if (isErrnoCode(err, "ENOENT")) return null;
    throw err;
  }
  const [{ parseJson }, { z }] = await Promise.all([import("@orca-board/contract"), import("zod")]);
  const LockSchema = z.looseObject({ pid: z.number().int().positive(), startedAt: z.string().min(1) });
  try {
    const parsed = parseJson(raw, LockSchema);
    return { pid: parsed.pid, startedAt: parsed.startedAt };
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

function createInodeReleaseCallback(lockPath: string, ownedIno: number): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      if (statSync(lockPath).ino === ownedIno) {
        rmSync(lockPath, { force: true });
      }
    } catch (err: unknown) {
      if (!isErrnoCode(err, "ENOENT")) throw err;
    }
  };
}

export async function acquireUpgradeLock(options: {
  readonly stateDir: string;
  readonly isProcessAlive: (pid: number) => boolean | Promise<boolean>;
  readonly pid?: number;
  readonly nowIso?: string;
}): Promise<AcquireUpgradeLockResult> {
  const lockPath = resolveUpgradeLockPath(options.stateDir);
  assertNotOwnerCopyInIsolatedRun({ dirs: [options.stateDir], files: [lockPath] });
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  const ownerPid = options.pid ?? process.pid;
  const startedAt = options.nowIso ?? new Date().toISOString();

  const firstIno = tryCreateExclusiveLock(lockPath, ownerPid, startedAt);
  if (firstIno !== null) {
    return { ok: true, lockPath, pid: ownerPid, reclaimedDeadPid: null, release: createInodeReleaseCallback(lockPath, firstIno) };
  }

  const existing = await readExistingLock(lockPath);
  if (existing === null) {
    return { ok: false, lockPath, holderPid: null, startedAt: null };
  }
  if (await options.isProcessAlive(existing.pid)) {
    return { ok: false, lockPath, holderPid: existing.pid, startedAt: existing.startedAt };
  }

  rmSync(lockPath, { force: true });
  const retryIno = tryCreateExclusiveLock(lockPath, ownerPid, startedAt);
  if (retryIno !== null) {
    return { ok: true, lockPath, pid: ownerPid, reclaimedDeadPid: existing.pid, release: createInodeReleaseCallback(lockPath, retryIno) };
  }
  const raced = await readExistingLock(lockPath);
  return { ok: false, lockPath, holderPid: raced?.pid ?? null, startedAt: raced?.startedAt ?? null };
}

export function writeUpgradeStateAtomic(stateDir: string, state: UpgradeStateRecord): string {
  const statePath = resolveUpgradeStatePath(stateDir);
  assertNotOwnerCopyInIsolatedRun({ dirs: [stateDir], files: [statePath] });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const tmpPath = join(stateDir, `.${UPGRADE_STATE_FILE_NAME}.${randomBytes(5).toString("hex")}.tmp`);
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
    syncDirectory(stateDir);
    return statePath;
  } catch (err: unknown) {
    if (fd !== null) closeSync(fd);
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

export async function readUpgradeState(stateDir: string): Promise<ReadUpgradeStateResult> {
  const statePath = resolveUpgradeStatePath(stateDir);
  let raw: string;
  try {
    raw = readFileSync(statePath, "utf8");
  } catch (err: unknown) {
    if (isErrnoCode(err, "ENOENT")) {
      return { ok: false, kind: "missing", path: statePath, detail: `${UPGRADE_STATE_FILE_NAME} not found` };
    }
    return { ok: false, kind: "invalid", path: statePath, detail: err instanceof Error ? err.message : String(err) };
  }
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
    const state: UpgradeStateRecord = {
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
    };
    return { ok: true, path: statePath, state };
  } catch (err: unknown) {
    return { ok: false, kind: "invalid", path: statePath, detail: err instanceof Error ? err.message : String(err) };
  }
}

export function clearUpgradeState(stateDir: string): void {
  const statePath = resolveUpgradeStatePath(stateDir);
  assertNotOwnerCopyInIsolatedRun({ files: [statePath] });
  rmSync(statePath, { force: true });
}
