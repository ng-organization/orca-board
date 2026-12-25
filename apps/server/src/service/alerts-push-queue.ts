import type { DeviceId } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import type { ServerLogger } from "../adapters/logger.ts";
import {
  DEFAULT_PUSH_EXPIRATION_MS,
  type WebPushJob,
  type WebPushSendResult,
} from "../adapters/web-push-sender.ts";
import type { AlertTriggeredDraft, PrivateTextFilter } from "./alert-payload-builder.ts";
import {
  createTimedPrivateTextFilter,
  preparePushPayloadSafe,
  type PreparedOutcome,
} from "./alerts-push-payload-prep.ts";
import type { EligiblePushTarget } from "./alerts-service-helpers.ts";

interface AlertsPushQueueOptions {
  readonly locale: Locale;
  readonly baseFilterPrivateText: PrivateTextFilter;
  readonly logger: ServerLogger;
  readonly nowMs: () => number;
  readonly deliver: (job: WebPushJob, cancelSignal: AbortSignal) => Promise<WebPushSendResult>;
  readonly selectEligibleTargets: () => readonly EligiblePushTarget[];
  readonly enrichDraft: (draft: AlertTriggeredDraft) => AlertTriggeredDraft;
}

export interface AlertsPushQueue {
  enqueue(draft: AlertTriggeredDraft): void;
  getGenerationSignal(): AbortSignal;
  onSubscriptionChanged(deviceId: DeviceId): void;
  onVapidRotated(): void;
  close(): void;
}

type DeviceDeliveryOutcome =
  | { readonly kind: "sent"; readonly result: WebPushSendResult }
  | { readonly kind: "skipped" }
  | { readonly kind: "error"; readonly reason: string };

interface QueuedDeviceItem {
  readonly generation: number;
  readonly preparedPromise: Promise<PreparedOutcome>;
  readonly resolveOutcome: (outcome: DeviceDeliveryOutcome) => void;
}

interface DeviceQueue {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly cancelController: AbortController;
  readonly pending: QueuedDeviceItem[];
  draining: boolean;
  superseded: boolean;
}

interface QueueRuntime {
  readonly locale: Locale;
  readonly timedFilter: PrivateTextFilter;
  readonly logger: ServerLogger;
  readonly nowMs: () => number;
  readonly deliver: (job: WebPushJob, cancelSignal: AbortSignal) => Promise<WebPushSendResult>;
  readonly selectEligibleTargets: () => readonly EligiblePushTarget[];
  readonly enrichDraft: (draft: AlertTriggeredDraft) => AlertTriggeredDraft;
  readonly deviceQueues: Map<DeviceId, DeviceQueue>;
  generation: number;
  generationController: AbortController;
  closed: boolean;
}

function recordDeliveredWebPush(
  outcomes: readonly DeviceDeliveryOutcome[],
  draft: AlertTriggeredDraft,
  logger: ServerLogger,
): void {
  let deliveredCount = 0;
  for (const outcome of outcomes) {
    if (outcome.kind === "error") {
      logger.warn("alerts_web_push_delivery_error", { reason: outcome.reason });
    } else if (outcome.kind === "sent" && outcome.result.status === "ok") {
      deliveredCount += 1;
    }
  }
  if (deliveredCount === 0) return;
  logger.operation("alerts_web_push_sent", {
    severity: draft.severity,
    merged: draft.merged,
    agentId: draft.merged ? null : (draft.items[0]?.agentId ?? null),
    deviceCount: deliveredCount,
  });
}

function matchesQueueSubscription(queue: DeviceQueue, target: EligiblePushTarget): boolean {
  return (
    !queue.superseded &&
    queue.endpoint === target.endpoint &&
    queue.p256dh === target.keys.p256dh &&
    queue.auth === target.keys.auth
  );
}

function isObsoleteQueueItem(runtime: QueueRuntime, queue: DeviceQueue, generation: number): boolean {
  return (
    runtime.closed ||
    queue.superseded ||
    queue.cancelController.signal.aborted ||
    generation !== runtime.generation
  );
}

function supersedeDeviceQueue(runtime: QueueRuntime, deviceId: DeviceId, queue: DeviceQueue): void {
  if (queue.superseded) return;
  queue.superseded = true;
  if (runtime.deviceQueues.get(deviceId) === queue) {
    runtime.deviceQueues.delete(deviceId);
  }
  for (;;) {
    const item = queue.pending.shift();
    if (item === undefined) break;
    item.resolveOutcome({ kind: "skipped" });
  }
  queue.cancelController.abort();
}

function supersedeAllDeviceQueues(runtime: QueueRuntime): void {
  for (const [deviceId, queue] of [...runtime.deviceQueues.entries()]) {
    supersedeDeviceQueue(runtime, deviceId, queue);
  }
}

async function processQueuedDeviceItem(
  runtime: QueueRuntime,
  queue: DeviceQueue,
  deviceId: DeviceId,
  item: QueuedDeviceItem,
): Promise<DeviceDeliveryOutcome> {
  if (isObsoleteQueueItem(runtime, queue, item.generation)) return { kind: "skipped" };
  try {
    const prepared = await item.preparedPromise;
    if (!prepared.ok || isObsoleteQueueItem(runtime, queue, item.generation)) return { kind: "skipped" };
    const target = runtime.selectEligibleTargets().find((entry) => entry.deviceId === deviceId) ?? null;
    if (target === null || !matchesQueueSubscription(queue, target)) return { kind: "skipped" };
    const expiresAtMs = runtime.nowMs() + DEFAULT_PUSH_EXPIRATION_MS;
    const result = await runtime.deliver(
      {
        deviceId: target.deviceId,
        endpoint: target.endpoint,
        keys: target.keys,
        payload: prepared.value.serialized,
        urgency: prepared.value.urgency,
        expiresAtMs,
      },
      queue.cancelController.signal,
    );
    return isObsoleteQueueItem(runtime, queue, item.generation) ? { kind: "skipped" } : { kind: "sent", result };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return isObsoleteQueueItem(runtime, queue, item.generation) ? { kind: "skipped" } : { kind: "error", reason };
  }
}

function startDrainIfIdle(runtime: QueueRuntime, deviceId: DeviceId, queue: DeviceQueue): void {
  if (queue.draining) return;
  queue.draining = true;
  drainDeviceQueue(runtime, deviceId, queue).catch((err: unknown) => {
    const reason = err instanceof Error ? err.message : String(err);
    if (runtime.closed) runtime.logger.debug("alerts_web_push_queue_aborted", { reason });
    else runtime.logger.warn("alerts_web_push_queue_failed", { reason });
  });
}

async function drainDeviceQueue(runtime: QueueRuntime, deviceId: DeviceId, queue: DeviceQueue): Promise<void> {
  try {
    for (;;) {
      const item = queue.pending.shift();
      if (item === undefined) break;
      const outcome = await processQueuedDeviceItem(runtime, queue, deviceId, item);
      item.resolveOutcome(outcome);
    }
  } finally {
    queue.draining = false;
    if (queue.pending.length === 0) {
      if (runtime.deviceQueues.get(deviceId) === queue) {
        runtime.deviceQueues.delete(deviceId);
      }
    } else if (!runtime.closed && !queue.superseded) {
      startDrainIfIdle(runtime, deviceId, queue);
    }
  }
}

function enqueueForSingleDevice(
  runtime: QueueRuntime,
  target: EligiblePushTarget,
  generation: number,
  preparedPromise: Promise<PreparedOutcome>,
): Promise<DeviceDeliveryOutcome> {
  const existing = runtime.deviceQueues.get(target.deviceId);
  if (existing !== undefined && !matchesQueueSubscription(existing, target)) {
    supersedeDeviceQueue(runtime, target.deviceId, existing);
  }
  let queue = runtime.deviceQueues.get(target.deviceId);
  if (queue === undefined) {
    queue = {
      endpoint: target.endpoint,
      p256dh: target.keys.p256dh,
      auth: target.keys.auth,
      cancelController: new AbortController(),
      pending: [],
      draining: false,
      superseded: false,
    };
    runtime.deviceQueues.set(target.deviceId, queue);
  }
  const activeQueue = queue;
  return new Promise<DeviceDeliveryOutcome>((resolveOutcome) => {
    activeQueue.pending.push({ generation, preparedPromise, resolveOutcome });
    startDrainIfIdle(runtime, target.deviceId, activeQueue);
  });
}

async function finalizeAlertDelivery(
  runtime: QueueRuntime,
  enriched: AlertTriggeredDraft,
  preparedPromise: Promise<PreparedOutcome>,
  outcomePromises: readonly Promise<DeviceDeliveryOutcome>[],
): Promise<void> {
  const [prepared, outcomes] = await Promise.all([preparedPromise, Promise.all(outcomePromises)]);
  if (runtime.closed) return;
  if (!prepared.ok) {
    runtime.logger.warn("alerts_web_push_dispatch_failed", { reason: prepared.reason });
    return;
  }
  recordDeliveredWebPush(outcomes, enriched, runtime.logger);
}

function logDispatchFailure(runtime: QueueRuntime, err: unknown): void {
  const reason = err instanceof Error ? err.message : String(err);
  if (runtime.closed) runtime.logger.debug("alerts_web_push_dispatch_aborted", { reason });
  else runtime.logger.warn("alerts_web_push_dispatch_failed", { reason });
}

function enqueueAlertDraft(runtime: QueueRuntime, draft: AlertTriggeredDraft): void {
  if (runtime.closed) return;
  try {
    const initialTargets = runtime.selectEligibleTargets();
    if (initialTargets.length === 0) return;
    const generation = runtime.generation;
    const enriched = runtime.enrichDraft(draft);
    const preparedPromise = preparePushPayloadSafe(enriched, runtime.locale, runtime.timedFilter);
    const outcomePromises = initialTargets.map((target) =>
      enqueueForSingleDevice(runtime, target, generation, preparedPromise),
    );
    finalizeAlertDelivery(runtime, enriched, preparedPromise, outcomePromises).catch((err: unknown) => {
      logDispatchFailure(runtime, err);
    });
  } catch (err: unknown) {
    logDispatchFailure(runtime, err);
  }
}

export function createAlertsPushQueue(options: AlertsPushQueueOptions): AlertsPushQueue {
  const timedFilter = createTimedPrivateTextFilter({
    baseFilter: options.baseFilterPrivateText,
    locale: options.locale,
    logger: options.logger,
    getCancelSignal: () => runtime.generationController.signal,
  });
  const runtime: QueueRuntime = {
    locale: options.locale,
    timedFilter,
    logger: options.logger,
    nowMs: options.nowMs,
    deliver: options.deliver,
    selectEligibleTargets: options.selectEligibleTargets,
    enrichDraft: options.enrichDraft,
    deviceQueues: new Map<DeviceId, DeviceQueue>(),
    generation: 0,
    generationController: new AbortController(),
    closed: false,
  };

  return {
    enqueue(draft: AlertTriggeredDraft): void {
      enqueueAlertDraft(runtime, draft);
    },
    getGenerationSignal(): AbortSignal {
      return runtime.generationController.signal;
    },
    onSubscriptionChanged(deviceId: DeviceId): void {
      if (runtime.closed) return;
      const existing = runtime.deviceQueues.get(deviceId);
      if (existing !== undefined) {
        supersedeDeviceQueue(runtime, deviceId, existing);
      }
    },
    onVapidRotated(): void {
      if (runtime.closed) return;
      runtime.generation += 1;
      supersedeAllDeviceQueues(runtime);
      const previousController = runtime.generationController;
      runtime.generationController = new AbortController();
      previousController.abort();
    },
    close(): void {
      if (runtime.closed) return;
      runtime.closed = true;
      supersedeAllDeviceQueues(runtime);
      runtime.generationController.abort();
      runtime.deviceQueues.clear();
    },
  };
}
