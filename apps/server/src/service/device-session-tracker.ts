import type { DeviceId } from "@orca-board/contract";
import { createNoopLogger, type ServerLogger } from "../adapters/logger.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import type { StoredDevice } from "../adapters/sqlite-types.ts";

/**
 * Maximum interval between persisted `devices.last_used_at` SQLite writes for
 * an active device. Keeps hot-path write amplification bounded while staying
 * well within the 60-second contract freshness tolerance even on abrupt exit.
 */
const DEVICE_LAST_USED_FLUSH_INTERVAL_MS = 30_000;

export interface DeviceStreamLease {
  readonly signal: AbortSignal | undefined;
  readonly release: () => void;
}

export interface DeviceSessionTrackerOptions {
  readonly store: StoragePort;
  readonly logger?: Pick<ServerLogger, "warn">;
  readonly flushIntervalMs?: number;
}

interface DeviceUsageRecord {
  readonly lastUsedIso: string;
  readonly lastUsedMs: number;
  readonly persistedMs: number;
  readonly dirty: boolean;
}

export class DeviceSessionTracker {
  private readonly store: StoragePort;
  private readonly logger: Pick<ServerLogger, "warn">;
  private readonly flushIntervalMs: number;
  private readonly usageByDevice = new Map<DeviceId, DeviceUsageRecord>();
  private readonly streamsByDevice = new Map<DeviceId, Set<AbortController>>();

  constructor(options: DeviceSessionTrackerOptions) {
    this.store = options.store;
    this.logger = options.logger ?? createNoopLogger();
    this.flushIntervalMs =
      options.flushIntervalMs ?? DEVICE_LAST_USED_FLUSH_INTERVAL_MS;
  }

  recordDeviceActivity(
    deviceId: DeviceId,
    persistedLastUsedIso: string | null | undefined,
    nowDate: Date,
  ): void {
    const nowMs = nowDate.getTime();
    if (!Number.isFinite(nowMs)) {
      return;
    }
    const dbMs =
      persistedLastUsedIso !== undefined && persistedLastUsedIso !== null
        ? Date.parse(persistedLastUsedIso)
        : Number.NEGATIVE_INFINITY;
    const prev = this.usageByDevice.get(deviceId);
    const knownMs = Math.max(
      Number.isFinite(dbMs) ? dbMs : Number.NEGATIVE_INFINITY,
      prev?.lastUsedMs ?? Number.NEGATIVE_INFINITY,
    );
    if (nowMs <= knownMs) {
      return;
    }
    const nowIso = nowDate.toISOString();
    const persistedMs =
      prev?.persistedMs ??
      (Number.isFinite(dbMs) ? dbMs : Number.NEGATIVE_INFINITY);
    if (
      !Number.isFinite(persistedMs) ||
      nowMs - persistedMs >= this.flushIntervalMs
    ) {
      this.store.updateDeviceLastUsedAt(deviceId, nowIso);
      this.usageByDevice.set(deviceId, {
        lastUsedIso: nowIso,
        lastUsedMs: nowMs,
        persistedMs: nowMs,
        dirty: false,
      });
      return;
    }
    this.usageByDevice.set(deviceId, {
      lastUsedIso: nowIso,
      lastUsedMs: nowMs,
      persistedMs,
      dirty: true,
    });
  }

  resolveMergedLastUsedAt(device: StoredDevice): string {
    const pending = this.usageByDevice.get(device.deviceId);
    if (
      pending !== undefined &&
      pending.lastUsedMs > Date.parse(device.lastUsedAt)
    ) {
      return pending.lastUsedIso;
    }
    return device.lastUsedAt;
  }

  flushPendingUsage(): number {
    let flushed = 0;
    for (const [deviceId, entry] of this.usageByDevice.entries()) {
      if (!entry.dirty) {
        continue;
      }
      try {
        if (this.store.updateDeviceLastUsedAt(deviceId, entry.lastUsedIso)) {
          flushed += 1;
        }
        this.usageByDevice.set(deviceId, {
          ...entry,
          persistedMs: entry.lastUsedMs,
          dirty: false,
        });
      } catch (err: unknown) {
        this.logger.warn("device_last_used_flush_failed", {
          deviceId,
          lastUsedAt: entry.lastUsedIso,
          error: err,
        });
      }
    }
    return flushed;
  }

  acquireStreamLease(
    deviceId: DeviceId | null | undefined,
    upstreamSignal?: AbortSignal,
  ): DeviceStreamLease {
    if (deviceId === null || deviceId === undefined) {
      return { signal: upstreamSignal, release: () => undefined };
    }
    const controller = new AbortController();
    const stored = this.store.getDevice(deviceId);
    if (
      upstreamSignal?.aborted === true ||
      stored === null ||
      stored.revokedAt !== null
    ) {
      controller.abort();
      return { signal: controller.signal, release: () => undefined };
    }

    let deviceStreams = this.streamsByDevice.get(deviceId);
    if (deviceStreams === undefined) {
      deviceStreams = new Set<AbortController>();
      this.streamsByDevice.set(deviceId, deviceStreams);
    }
    deviceStreams.add(controller);

    let released = false;
    const release = (): void => {
      if (released) {
        return;
      }
      released = true;
      upstreamSignal?.removeEventListener("abort", onUpstreamAbort);
      const activeSet = this.streamsByDevice.get(deviceId);
      if (activeSet !== undefined) {
        activeSet.delete(controller);
        if (activeSet.size === 0) {
          this.streamsByDevice.delete(deviceId);
        }
      }
    };
    const onUpstreamAbort = (): void => {
      controller.abort();
      release();
    };
    upstreamSignal?.addEventListener("abort", onUpstreamAbort, { once: true });
    return { signal: controller.signal, release };
  }

  getActiveStreamCount(deviceId?: DeviceId): number {
    if (deviceId !== undefined) {
      return this.streamsByDevice.get(deviceId)?.size ?? 0;
    }
    let total = 0;
    for (const set of this.streamsByDevice.values()) {
      total += set.size;
    }
    return total;
  }

  revokeAndDisconnect(deviceId: DeviceId): number {
    this.usageByDevice.delete(deviceId);
    const activeSet = this.streamsByDevice.get(deviceId);
    if (activeSet === undefined) {
      return 0;
    }
    this.streamsByDevice.delete(deviceId);
    const controllers = [...activeSet];
    activeSet.clear();
    for (const controller of controllers) {
      controller.abort();
    }
    return controllers.length;
  }
}
