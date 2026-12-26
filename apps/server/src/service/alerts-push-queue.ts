import type { AlertTriggeredItem, DeviceId } from "@orca-board/contract";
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
  finalizePreparedAlertDelivery,
  logPushDispatchFailure,
  preparePushPayloadSafe,
  type DeviceDeliveryOutcome,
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
  readonly onDelivered?: (items: readonly AlertTriggeredItem[]) => void;
}

export interface AlertsPushQueue {
  enqueue(draft: AlertTriggeredDraft): void;
  getGenerationSignal(): AbortSignal;
  onSubscriptionChanged(deviceId: DeviceId): void;
  onVapidRotated(): void;
  close(): void;
}

interface QueuedDeviceItem {
  readonly generation: number;
  readonly preparedPromise: Promise<PreparedOutcome>;
  readonly resolveOutcome: (outcome: DeviceDeliveryOutcome) => void;
}

interface InFlightDelivery {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
  readonly cancelController: AbortController;
}

interface DeviceQueue {
  readonly pending: QueuedDeviceItem[];
  inFlight: InFlightDelivery | null;
  draining: boolean;
}

interface QueueRuntime {
  readonly locale: Locale;
  readonly timedFilter: PrivateTextFilter;
  readonly logger: ServerLogger;
  readonly nowMs: () => number;
  readonly deliver: (job: WebPushJob, cancelSignal: AbortSignal) => Promise<WebPushSendResult>;
  readonly selectEligibleTargets: () => readonly EligiblePushTarget[];
  readonly enrichDraft: (draft: AlertTriggeredDraft) => AlertTriggeredDraft;
  readonly onDelivered: ((items: readonly AlertTriggeredItem[]) => void) | undefined;
  readonly deviceQueues: Map<DeviceId, DeviceQueue>;
  generation: number;
  generationController: AbortController;
  closed: boolean;
}

function matchesInFlightTarget(inFlight: InFlightDelivery, target: EligiblePushTarget): boolean {
  return (
    inFlight.endpoint === target.endpoint &&
    inFlight.p256dh === target.keys.p256dh &&
    inFlight.auth === target.keys.auth
  );
}

function isObsoleteGeneration(runtime: QueueRuntime, generation: number): boolean {
  return runtime.closed || generation !== runtime.generation;
}

function isCancelledDelivery(
  runtime: QueueRuntime,
  generation: number,
  inFlight: InFlightDelivery,
): boolean {
  return isObsoleteGeneration(runtime, generation) || inFlight.cancelController.signal.aborted;
}

function cancelInFlightOnDevice(runtime: QueueRuntime, deviceId: DeviceId): void {
  runtime.deviceQueues.get(deviceId)?.inFlight?.cancelController.abort();
}

function clearAllDeviceQueues(runtime: QueueRuntime): void {
  for (const queue of runtime.deviceQueues.values()) {
    for (;;) {
      const item = queue.pending.shift();
      if (item === undefined) break;
      item.resolveOutcome({ kind: "skipped" });
    }
    queue.inFlight?.cancelController.abort();
  }
}

async function deliverPreparedToTarget(
  runtime: QueueRuntime,
  queue: DeviceQueue,
  target: EligiblePushTarget,
  prepared: Extract<PreparedOutcome, { readonly ok: true }>,
  generation: number,
): Promise<DeviceDeliveryOutcome> {
  const inFlight: InFlightDelivery = {
    endpoint: target.endpoint,
    p256dh: target.keys.p256dh,
    auth: target.keys.auth,
    cancelController: new AbortController(),
  };
  queue.inFlight = inFlight;
  try {
    const result = await runtime.deliver(
      {
        deviceId: target.deviceId,
        endpoint: target.endpoint,
        keys: target.keys,
        payload: prepared.value.serialized,
        urgency: prepared.value.urgency,
        expiresAtMs: runtime.nowMs() + DEFAULT_PUSH_EXPIRATION_MS,
      },
      inFlight.cancelController.signal,
    );
    return isCancelledDelivery(runtime, generation, inFlight)
      ? { kind: "skipped" }
      : { kind: "sent", result };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return isCancelledDelivery(runtime, generation, inFlight)
      ? { kind: "skipped" }
      : { kind: "error", reason };
  } finally {
    if (queue.inFlight === inFlight) {
      queue.inFlight = null;
    }
  }
}

async function processQueuedDeviceItem(
  runtime: QueueRuntime,
  queue: DeviceQueue,
  deviceId: DeviceId,
  item: QueuedDeviceItem,
): Promise<DeviceDeliveryOutcome> {
  if (isObsoleteGeneration(runtime, item.generation)) return { kind: "skipped" };
  let prepared: PreparedOutcome;
  let target: EligiblePushTarget | null;
  try {
    prepared = await item.preparedPromise;
    if (!prepared.ok || isObsoleteGeneration(runtime, item.generation)) return { kind: "skipped" };
    target = runtime.selectEligibleTargets().find((entry) => entry.deviceId === deviceId) ?? null;
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return isObsoleteGeneration(runtime, item.generation) ? { kind: "skipped" } : { kind: "error", reason };
  }
  if (target === null) return { kind: "skipped" };
  return deliverPreparedToTarget(runtime, queue, target, prepared, item.generation);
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

async function drainDeviceQueue(
  runtime: QueueRuntime,
  deviceId: DeviceId,
  queue: DeviceQueue,
): Promise<void> {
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
    } else if (!runtime.closed) {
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
  let queue = runtime.deviceQueues.get(target.deviceId);
  if (queue === undefined) {
    queue = {
      pending: [],
      inFlight: null,
      draining: false,
    };
    runtime.deviceQueues.set(target.deviceId, queue);
  } else if (queue.inFlight !== null && !matchesInFlightTarget(queue.inFlight, target)) {
    queue.inFlight.cancelController.abort();
  }
  const activeQueue = queue;
  return new Promise<DeviceDeliveryOutcome>((resolveOutcome) => {
    activeQueue.pending.push({ generation, preparedPromise, resolveOutcome });
    startDrainIfIdle(runtime, target.deviceId, activeQueue);
  });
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
    finalizePreparedAlertDelivery({
      isClosed: () => runtime.closed,
      logger: runtime.logger,
      enriched,
      preparedPromise,
      outcomePromises,
      ...(runtime.onDelivered !== undefined ? { onDelivered: runtime.onDelivered } : {}),
    }).catch((err: unknown) => {
      logPushDispatchFailure(runtime.logger, runtime.closed, err);
    });
  } catch (err: unknown) {
    logPushDispatchFailure(runtime.logger, runtime.closed, err);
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
    onDelivered: options.onDelivered,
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
      cancelInFlightOnDevice(runtime, deviceId);
    },
    onVapidRotated(): void {
      if (runtime.closed) return;
      runtime.generation += 1;
      clearAllDeviceQueues(runtime);
      const previousController = runtime.generationController;
      runtime.generationController = new AbortController();
      previousController.abort();
    },
    close(): void {
      if (runtime.closed) return;
      runtime.closed = true;
      clearAllDeviceQueues(runtime);
      runtime.generationController.abort();
      runtime.deviceQueues.clear();
    },
  };
}
