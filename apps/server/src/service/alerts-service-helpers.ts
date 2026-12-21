import {
  DeviceIdSchema,
  type DeviceId,
  type DevicePushStatus,
  type PushSubscriptionKeys,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { StoredPushSubscription } from "../adapters/sqlite-push-subscriptions.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { DEFAULT_CONSECUTIVE_FAILURE_ALERT_THRESHOLD } from "../adapters/web-push-sender.ts";
import type { AlertTriggeredDraft } from "./alert-payload-builder.ts";
import type { QuestionService } from "./question-service.ts";

export const STALE_REMINDER_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
export const OWNER_HOST_PRESENCE_DEVICE_ID: DeviceId = DeviceIdSchema.parse("dev:owner-host");

export type AlertsServiceErrorCode =
  | "INVALID_INPUT"
  | "DEVICE_NOT_FOUND"
  | "PUSH_SUBSCRIPTION_NOT_FOUND";

export class AlertsServiceError extends Error {
  readonly code: AlertsServiceErrorCode;
  readonly field: string | undefined;
  readonly deviceId: DeviceId | undefined;

  constructor(
    code: AlertsServiceErrorCode,
    detail: { readonly field?: string; readonly deviceId?: DeviceId } = {},
  ) {
    super(code);
    this.name = "AlertsServiceError";
    this.code = code;
    this.field = detail.field;
    this.deviceId = detail.deviceId;
  }
}

export interface EligiblePushTarget {
  readonly deviceId: DeviceId;
  readonly endpoint: string;
  readonly keys: PushSubscriptionKeys;
}

export interface CancellableSleepController {
  readonly sleep: (ms: number) => Promise<void>;
  readonly cancelAll: () => void;
}

const EMPTY_DEVICE_PUSH_STATUS: DevicePushStatus = {
  subscribed: false,
  vapidPublicKeyMatches: false,
  lastPushStatus: null,
  lastPushAt: null,
  lastSuccessAt: null,
  consecutiveFailures: 0,
  needsReenableAlert: false,
  staleReminderSuggested: false,
};

function isStaleReminderSuggested(
  sub: StoredPushSubscription,
  nowMs: number,
): boolean {
  if (!sub.subscribed) return false;
  const referenceMs = Date.parse(sub.lastSuccessAt ?? sub.createdAt);
  if (!Number.isFinite(referenceMs)) return false;
  return nowMs - referenceMs >= STALE_REMINDER_WINDOW_MS;
}

export function computeDevicePushStatus(
  sub: StoredPushSubscription | null,
  currentVapidPublicKey: string,
  nowMs: number,
): DevicePushStatus {
  if (sub === null) {
    return { ...EMPTY_DEVICE_PUSH_STATUS };
  }
  return {
    subscribed: sub.subscribed,
    vapidPublicKeyMatches:
      sub.subscribed && sub.vapidPublicKey === currentVapidPublicKey,
    lastPushStatus: sub.lastPushStatus,
    lastPushAt: sub.lastPushAt,
    lastSuccessAt: sub.lastSuccessAt,
    consecutiveFailures: sub.consecutiveFailures,
    needsReenableAlert:
      sub.lastPushStatus === "expired" ||
      sub.consecutiveFailures >= DEFAULT_CONSECUTIVE_FAILURE_ALERT_THRESHOLD,
    staleReminderSuggested: isStaleReminderSuggested(sub, nowMs),
  };
}

export function buildNeutralTestPushPayload(locale: Locale): string {
  return JSON.stringify({
    title: t(locale, "alerts.push.brand_title"),
    body: "Test alert — this device is ready to receive Web Push alerts.",
    tag: "test",
    url: "/",
  });
}

export function enrichDraftWithQuestionIds(
  draft: AlertTriggeredDraft,
  questionService: QuestionService | undefined,
): AlertTriggeredDraft {
  const findQuestionId = questionService?.findPendingQuestionIdForAgent?.bind(questionService);
  if (findQuestionId === undefined) return draft;
  let changed = false;
  const items = [];
  for (const item of draft.items) {
    if (item.status === "waiting" && item.questionId === null) {
      const questionId = findQuestionId(item.agentId);
      if (questionId !== null) {
        changed = true;
        items.push({ ...item, questionId });
        continue;
      }
    }
    items.push(item);
  }
  return changed ? { ...draft, items } : draft;
}

export function selectEligibleMobileSubscriptions(
  store: StoragePort,
  currentVapidPublicKey: string,
): readonly EligiblePushTarget[] {
  const activeDeviceIds = new Set(
    store.listActiveDevices().map((device) => device.deviceId),
  );
  const targets: EligiblePushTarget[] = [];
  for (const sub of store.listPushSubscriptions()) {
    if (!sub.subscribed || sub.endpoint === null || sub.keys === null) continue;
    if (!activeDeviceIds.has(sub.deviceId)) continue;
    if (sub.clientKind === "desktop") continue;
    if (sub.vapidPublicKey !== currentVapidPublicKey) continue;
    targets.push({
      deviceId: sub.deviceId,
      endpoint: sub.endpoint,
      keys: sub.keys,
    });
  }
  return targets;
}

export function createCancellableSleep(): CancellableSleepController {
  const activeCancels = new Set<() => void>();
  return {
    sleep(ms: number): Promise<void> {
      return new Promise<void>((resolve) => {
        const cancel = (): void => {
          clearTimeout(timer);
          activeCancels.delete(cancel);
          resolve();
        };
        const timer = setTimeout(() => {
          activeCancels.delete(cancel);
          resolve();
        }, ms);
        activeCancels.add(cancel);
      });
    },
    cancelAll(): void {
      for (const cancel of [...activeCancels]) cancel();
      activeCancels.clear();
    },
  };
}
