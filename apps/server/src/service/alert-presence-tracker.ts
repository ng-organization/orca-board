import type { DeviceId } from "@orca-board/contract";

export const DEFAULT_PRESENCE_ACTIVE_WINDOW_MS = 120_000;

export interface AlertPresenceTrackerOptions {
  readonly activeWindowMs?: number;
}

export interface ReportAlertPresenceInput {
  readonly deviceId: DeviceId;
  readonly visible: boolean;
  readonly interactedAt?: number | string | undefined;
  readonly swVersion?: string | undefined;
  readonly nowMs: number;
}

interface ReportAlertPresenceOutcome {
  readonly swVersionChanged: boolean;
}

export interface AlertSuppressionState {
  readonly pushSuppressed: boolean;
  readonly suppressUntilMs: number | null;
}

export interface AlertPresenceTracker {
  reportPresence(input: ReportAlertPresenceInput): ReportAlertPresenceOutcome;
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
  const deviceSwVersions = new Map<DeviceId, string>();

  function reportPresence(input: ReportAlertPresenceInput): ReportAlertPresenceOutcome {
    let swVersionChanged = false;
    if (
      input.swVersion !== undefined &&
      deviceSwVersions.get(input.deviceId) !== input.swVersion
    ) {
      deviceSwVersions.set(input.deviceId, input.swVersion);
      swVersionChanged = true;
    }
    if (!input.visible) {
      activeDevices.delete(input.deviceId);
      return { swVersionChanged };
    }
    const lastActiveMs = resolveEffectiveActiveMs(input.interactedAt, input.nowMs);
    activeDevices.set(input.deviceId, lastActiveMs);
    return { swVersionChanged };
  }

  function clearDevice(deviceId: DeviceId): void {
    activeDevices.delete(deviceId);
    deviceSwVersions.delete(deviceId);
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
