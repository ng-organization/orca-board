import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseJson } from "@orca-board/contract";
import { z } from "zod";
import {
  getErrnoCode,
  isProcessAlive,
  waitForDirectoryChange,
  withQuotaMutexAsync,
  withQuotaMutexBestEffortSync,
  type QuotaMutexDeps,
} from "./test-concurrency-mutex.ts";

export { isProcessAlive };

const QUOTA_SUBDIR_NAME = "test-concurrency";
const LEDGER_FILE_NAME = "leases.json";
const DEFAULT_POLL_INTERVAL_MS = 150;
const DEFAULT_LOCK_STALE_MS = 5_000;
const DEFAULT_LOCK_RETRY_MS = 15;

const QuotaLeaseSchema = z.object({
  leaseId: z.string().min(1),
  pid: z.number().int().positive(),
  slots: z.number().int().positive(),
  acquiredAt: z.number().int().nonnegative(),
  label: z.string(),
});

const QuotaLedgerSchema = z.object({
  version: z.literal(1),
  leases: z.array(QuotaLeaseSchema),
});

export type QuotaLease = z.infer<typeof QuotaLeaseSchema>;
type QuotaLedger = z.infer<typeof QuotaLedgerSchema>;

export interface QuotaHandle {
  readonly lease: QuotaLease;
  readonly release: () => void;
}

export interface AcquireQuotaOptions {
  readonly stateDir: string;
  readonly requestedSlots: number;
  readonly maxDeviceSlots: number;
  readonly label?: string;
  readonly pid?: number;
  readonly now?: () => number;
  readonly isPidAlive?: (pid: number) => boolean;
  readonly writeNotice?: (text: string) => void;
  readonly waitNextTurn?: (quotaDir: string, intervalMs: number) => Promise<void>;
  readonly pollIntervalMs?: number;
  readonly lockStaleMs?: number;
  readonly lockRetryMs?: number;
}

function readLedger(leasesPath: string, writeNotice: (text: string) => void): QuotaLedger {
  let raw: string;
  try {
    raw = readFileSync(leasesPath, "utf8");
  } catch (err: unknown) {
    if (getErrnoCode(err) === "ENOENT") {
      return { version: 1, leases: [] };
    }
    throw err;
  }
  try {
    return parseJson(raw, QuotaLedgerSchema);
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    writeNotice(`[test-concurrency] 警告：名额状态文件损坏，已重置重建（${detail}）。\n`);
    return { version: 1, leases: [] };
  }
}

function writeLedgerAtomic(leasesPath: string, ledger: QuotaLedger, pid: number): void {
  const tmpPath = `${leasesPath}.${String(pid)}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(ledger, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmpPath, leasesPath);
  } catch (err: unknown) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

function pruneDeadLeases(
  leases: readonly QuotaLease[],
  isPidAlive: (pid: number) => boolean,
): { readonly alive: QuotaLease[]; readonly pruned: boolean } {
  const alive: QuotaLease[] = [];
  let pruned = false;
  for (const lease of leases) {
    if (isPidAlive(lease.pid)) {
      alive.push(lease);
    } else {
      pruned = true;
    }
  }
  return { alive, pruned };
}

function sumSlots(leases: readonly QuotaLease[]): number {
  let total = 0;
  for (const lease of leases) {
    total += lease.slots;
  }
  return total;
}

export function formatWaitingNotice(params: {
  readonly requestedSlots: number;
  readonly maxDeviceSlots: number;
  readonly usedSlots: number;
  readonly holders: readonly QuotaLease[];
}): string {
  const holdersText = params.holders
    .map((holder) => {
      const labelPart = holder.label.length > 0 ? `, ${holder.label}` : "";
      return `PID ${String(holder.pid)} (${String(holder.slots)} 个名额${labelPart})`;
    })
    .join("、");
  return `[test-concurrency] 等待本机测试名额：本次需要 ${String(params.requestedSlots)} 个，同设备上限 ${String(params.maxDeviceSlots)} 个，当前已占用 ${String(params.usedSlots)} 个；正在等待以下运行释放名额：${holdersText}\n`;
}

function holderSignature(holders: readonly QuotaLease[]): string {
  return holders
    .map((holder) => `${holder.leaseId}:${String(holder.pid)}:${String(holder.slots)}`)
    .sort()
    .join("|");
}

function buildRuntimeDeps(options: AcquireQuotaOptions): QuotaMutexDeps {
  return {
    pid: options.pid ?? process.pid,
    now: options.now ?? Date.now,
    isPidAlive: options.isPidAlive ?? isProcessAlive,
    writeNotice: options.writeNotice ?? ((text: string) => { process.stderr.write(text); }),
    lockStaleMs: options.lockStaleMs ?? DEFAULT_LOCK_STALE_MS,
    lockRetryMs: options.lockRetryMs ?? DEFAULT_LOCK_RETRY_MS,
  };
}

type TryAcquireAttempt =
  | { readonly acquired: true; readonly lease: QuotaLease }
  | { readonly acquired: false; readonly usedSlots: number; readonly holders: readonly QuotaLease[] };

function tryAcquireInCriticalSection(params: {
  readonly leasesPath: string;
  readonly leaseId: string;
  readonly requestedSlots: number;
  readonly maxDeviceSlots: number;
  readonly label: string;
  readonly deps: QuotaMutexDeps;
}): TryAcquireAttempt {
  const ledger = readLedger(params.leasesPath, params.deps.writeNotice);
  const { alive, pruned } = pruneDeadLeases(ledger.leases, params.deps.isPidAlive);
  const usedSlots = sumSlots(alive);
  if (usedSlots + params.requestedSlots <= params.maxDeviceSlots) {
    const lease: QuotaLease = {
      leaseId: params.leaseId,
      pid: params.deps.pid,
      slots: params.requestedSlots,
      acquiredAt: params.deps.now(),
      label: params.label,
    };
    writeLedgerAtomic(params.leasesPath, { version: 1, leases: [...alive, lease] }, params.deps.pid);
    return { acquired: true, lease };
  }
  if (pruned) {
    writeLedgerAtomic(params.leasesPath, { version: 1, leases: alive }, params.deps.pid);
  }
  return { acquired: false, usedSlots, holders: alive };
}

async function waitForQuotaLease(params: {
  readonly quotaDir: string;
  readonly leasesPath: string;
  readonly leaseId: string;
  readonly requestedSlots: number;
  readonly maxDeviceSlots: number;
  readonly label: string;
  readonly deps: QuotaMutexDeps;
  readonly waitTurn: (quotaDir: string, intervalMs: number) => Promise<void>;
  readonly pollIntervalMs: number;
}): Promise<QuotaLease> {
  let lastSignature: string | null = null;
  for (;;) {
    const attempt = await withQuotaMutexAsync(params.quotaDir, params.deps, params.waitTurn, () =>
      tryAcquireInCriticalSection(params),
    );
    if (attempt.acquired) {
      return attempt.lease;
    }
    const sig = holderSignature(attempt.holders);
    if (sig !== lastSignature) {
      lastSignature = sig;
      params.deps.writeNotice(
        formatWaitingNotice({
          requestedSlots: params.requestedSlots,
          maxDeviceSlots: params.maxDeviceSlots,
          usedSlots: attempt.usedSlots,
          holders: attempt.holders,
        }),
      );
    }
    await params.waitTurn(params.quotaDir, params.pollIntervalMs);
  }
}

export async function acquireDeviceQuota(
  options: AcquireQuotaOptions,
): Promise<QuotaHandle> {
  const maxDeviceSlots = Math.max(1, Math.floor(options.maxDeviceSlots));
  const requestedSlots = Math.min(maxDeviceSlots, Math.max(1, Math.floor(options.requestedSlots)));
  const deps = buildRuntimeDeps(options);
  const waitTurn = options.waitNextTurn ?? waitForDirectoryChange;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const quotaDir = join(options.stateDir, QUOTA_SUBDIR_NAME);
  const leasesPath = join(quotaDir, LEDGER_FILE_NAME);
  const leaseId = `${String(deps.pid)}-${String(deps.now())}-${randomBytes(4).toString("hex")}`;
  const label = options.label ?? "vitest";

  const lease = await waitForQuotaLease({
    quotaDir,
    leasesPath,
    leaseId,
    requestedSlots,
    maxDeviceSlots,
    label,
    deps,
    waitTurn,
    pollIntervalMs,
  });

  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    withQuotaMutexBestEffortSync(quotaDir, deps, () => {
      const ledger = readLedger(leasesPath, deps.writeNotice);
      const { alive } = pruneDeadLeases(ledger.leases, deps.isPidAlive);
      const remaining = alive.filter((item) => item.leaseId !== leaseId);
      writeLedgerAtomic(leasesPath, { version: 1, leases: remaining }, deps.pid);
    });
  };

  return { lease, release };
}
