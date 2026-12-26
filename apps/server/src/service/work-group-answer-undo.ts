import type { InboxGroupId } from "./work-group-asks-read.ts";

const MAX_PENDING_RETRY_DELAY_MS = 60_000;
const RECOVERY_RETRY_DELAY_MS = 5_000;

export interface PendingTimerScheduler {
  readonly isClosed: () => boolean;
  schedule(groupId: InboxGroupId, entryId: string, sendAtIso: string): void;
  scheduleRetry(groupId: InboxGroupId, entryId: string, delayMs?: number): void;
  scheduleRecoveryRetry(delayMs?: number): void;
  cancel(groupId: InboxGroupId, entryId: string): void;
  close(): void;
}

export function createPendingTimerScheduler(params: {
  readonly now: () => Date;
  readonly onDue: (groupId: InboxGroupId, entryId: string) => Promise<void>;
  readonly onRecover: () => Promise<void>;
  readonly onError: (event: "due_failed" | "recover_failed", err: unknown) => void;
}): PendingTimerScheduler {
  const { now, onDue, onRecover, onError } = params;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const keyOf = (groupId: InboxGroupId, entryId: string): string => `${groupId}\0${entryId}`;

  const cancel = (groupId: InboxGroupId, entryId: string): void => {
    const key = keyOf(groupId, entryId);
    const existing = timers.get(key);
    if (existing !== undefined) {
      clearTimeout(existing);
      timers.delete(key);
    }
  };

  const scheduleAfter = (groupId: InboxGroupId, entryId: string, rawDelayMs: number): void => {
    if (closed) return;
    const key = keyOf(groupId, entryId);
    cancel(groupId, entryId);
    const delayMs = Math.max(0, Math.min(rawDelayMs, 2_147_483_647));
    const timer = setTimeout(() => {
      timers.delete(key);
      if (closed) return;
      onDue(groupId, entryId).catch((err: unknown) => { onError("due_failed", err); });
    }, delayMs);
    timers.set(key, timer);
  };

  const schedule = (groupId: InboxGroupId, entryId: string, sendAtIso: string): void => {
    const sendAtMs = Date.parse(sendAtIso);
    const delayMs = Number.isNaN(sendAtMs) ? 0 : Math.max(0, sendAtMs - now().getTime());
    scheduleAfter(groupId, entryId, delayMs);
  };

  const scheduleRetry = (groupId: InboxGroupId, entryId: string, delayMs = RECOVERY_RETRY_DELAY_MS): void => {
    scheduleAfter(groupId, entryId, Math.min(MAX_PENDING_RETRY_DELAY_MS, Math.max(1_000, delayMs)));
  };

  const scheduleRecoveryRetry = (delayMs = RECOVERY_RETRY_DELAY_MS): void => {
    if (closed || recoveryTimer !== null) return;
    const bounded = Math.min(MAX_PENDING_RETRY_DELAY_MS, Math.max(1_000, delayMs));
    recoveryTimer = setTimeout(() => {
      recoveryTimer = null;
      if (closed) return;
      onRecover().catch((err: unknown) => { onError("recover_failed", err); });
    }, bounded);
  };

  const close = (): void => {
    closed = true;
    if (recoveryTimer !== null) {
      clearTimeout(recoveryTimer);
      recoveryTimer = null;
    }
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  };

  return {
    isClosed: () => closed,
    schedule,
    scheduleRetry,
    scheduleRecoveryRetry,
    cancel,
    close,
  };
}
