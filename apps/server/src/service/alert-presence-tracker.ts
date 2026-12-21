import type { DeviceId } from "@orca-board/contract";

export const DEFAULT_PRESENCE_ACTIVE_WINDOW_MS = 120_000;

export interface AlertPresenceTrackerOptions {
  readonly activeWindowMs?: number;
}

export interface ReportAlertPresenceInput {
  readonly deviceId: DeviceId;
  readonly visible: boolean;
  readonly interactedAt?: number | string | undefined;
  readonly nowMs: number;
}

export interface AlertSuppressionState {
  readonly pushSuppressed: boolean;
  readonly suppressUntilMs: number | null;
}

export interface AlertPresenceTracker {
  reportPresence(input: ReportAlertPresenceInput): void;
  clearDevice(deviceId: DeviceId): void;
  getSuppressionState(nowMs: number): AlertSuppressionState;
}

function resolveEffectiveActiveMs(
  interactedAt: number | string | undefined,
  nowMs: number,
): number {
  if (interactedAt === undefined) {
    return nowMs;
  }
  const parsed =
    typeof interactedAt === "number" ? interactedAt : Date.parse(interactedAt);
  if (!Number.isFinite(parsed)) {
    return nowMs;
  }
  return Math.min(parsed, nowMs);
}

/**
 * Tracks active foreground board devices to suppress phone Web Push alerts
 * while the owner is using the board on any paired device (ADR 0016).
 */
export function createAlertPresenceTracker(
  options: AlertPresenceTrackerOptions = {},
): AlertPresenceTracker {
  const activeWindowMs = options.activeWindowMs ?? DEFAULT_PRESENCE_ACTIVE_WINDOW_MS;
  const activeDevices = new Map<DeviceId, number>();

  function reportPresence(input: ReportAlertPresenceInput): void {
    if (!input.visible) {
      activeDevices.delete(input.deviceId);
      return;
    }
    const lastActiveMs = resolveEffectiveActiveMs(input.interactedAt, input.nowMs);
    activeDevices.set(input.deviceId, lastActiveMs);
  }

  function clearDevice(deviceId: DeviceId): void {
    activeDevices.delete(deviceId);
  }

  function getSuppressionState(nowMs: number): AlertSuppressionState {
    let maxSuppressUntilMs: number | null = null;
    for (const [deviceId, lastActiveMs] of activeDevices.entries()) {
      const suppressUntilMs = lastActiveMs + activeWindowMs;
      if (nowMs >= suppressUntilMs) {
        activeDevices.delete(deviceId);
        continue;
      }
      if (maxSuppressUntilMs === null || suppressUntilMs > maxSuppressUntilMs) {
        maxSuppressUntilMs = suppressUntilMs;
      }
    }
    if (maxSuppressUntilMs === null) {
      return { pushSuppressed: false, suppressUntilMs: null };
    }
    return { pushSuppressed: true, suppressUntilMs: maxSuppressUntilMs };
  }

  return { reportPresence, clearDevice, getSuppressionState };
}
