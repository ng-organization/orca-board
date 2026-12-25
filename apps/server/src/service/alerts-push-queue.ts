import type { DeviceId } from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import { DEFAULT_GITLEAKS_TIMEOUT_MS } from "@orca-board/leak-scan";
import type { ServerLogger } from "../adapters/logger.ts";
import {
  DEFAULT_PUSH_EXPIRATION_MS, type PushUrgency, type WebPushSendResult, type WebPushSender,
} from "../adapters/web-push-sender.ts";
import {
  buildAlertPushPayload, type AlertTriggeredDraft, type PrivateTextField, type PrivateTextFilter,
} from "./alert-payload-builder.ts";
import type { EligiblePushTarget } from "./alerts-service-helpers.ts";

/**
 * PushPrivacyFilter runs at most 2 sequential gitleaks scans per check:
 * round 1 scans input lines; round 2 scans the extracted AI program candidate when AI name hits.
 */
const PRIVACY_SCAN_MAX_ROUNDS = 2;
const PRIVACY_SCAN_TIMEOUT_MS = DEFAULT_GITLEAKS_TIMEOUT_MS * PRIVACY_SCAN_MAX_ROUNDS;

interface AlertsPushQueueOptions {
  readonly locale: Locale;
  readonly baseFilterPrivateText: PrivateTextFilter;
  readonly logger: ServerLogger;
  readonly nowMs: () => number;
  readonly getSender: () => WebPushSender;
  readonly selectEligibleTargets: () => readonly EligiblePushTarget[];
  readonly enrichDraft: (draft: AlertTriggeredDraft) => AlertTriggeredDraft;
}

export interface AlertsPushQueue {
  enqueue(draft: AlertTriggeredDraft): void;
  getGenerationSignal(): AbortSignal;
  onVapidRotated(): void;
  close(): void;
}

interface PreparedPushPayload {
  readonly serialized: string;
  readonly urgency: Extract<PushUrgency, "normal" | "high">;
}

type PreparedOutcome =
  | { readonly ok: true; readonly value: PreparedPushPayload }
  | { readonly ok: false; readonly reason: string };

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
  readonly pending: QueuedDeviceItem[];
  draining: boolean;
}

interface QueueRuntime {
  readonly locale: Locale;
  readonly timedFilter: PrivateTextFilter;
  readonly logger: ServerLogger;
  readonly nowMs: () => number;
  readonly getSender: () => WebPushSender;
  readonly selectEligibleTargets: () => readonly EligiblePushTarget[];
  readonly enrichDraft: (draft: AlertTriggeredDraft) => AlertTriggeredDraft;
  readonly deviceQueues: Map<DeviceId, DeviceQueue>;
  generation: number;
  generationController: AbortController;
  closed: boolean;
}

function neutralTextForField(locale: Locale, field: PrivateTextField): string {
  return t(locale, field === "projectName" ? "common.neutral_project_name" : "common.neutral_ai_name");
}

function invokeFilterAsPromise(baseFilter: PrivateTextFilter, text: string, field: PrivateTextField): Promise<string> {
  try {
    return Promise.resolve(baseFilter(text, field));
  } catch (err: unknown) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
}

function createTimedPrivateTextFilter(params: {
  readonly baseFilter: PrivateTextFilter;
  readonly locale: Locale;
  readonly logger: ServerLogger;
  readonly getCancelSignal: () => AbortSignal;
}): (text: string, field: PrivateTextField) => Promise<string> {
  return (text: string, field: PrivateTextField): Promise<string> => {
    const cancelSignal = params.getCancelSignal();
    const fallback = neutralTextForField(params.locale, field);
    if (cancelSignal.aborted) return Promise.resolve(fallback);

    return new Promise<string>((resolve) => {
      let settled = false;
      const finish = (value: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cancelSignal.removeEventListener("abort", onAbort);
        resolve(value);
      };
      const onAbort = (): void => { finish(fallback); };
      const timer = setTimeout(() => {
        if (settled) return;
        params.logger.warn("push_privacy_filter_degraded", { reason: "scanner_timeout" });
        finish(fallback);
      }, PRIVACY_SCAN_TIMEOUT_MS);
      cancelSignal.addEventListener("abort", onAbort, { once: true });

      invokeFilterAsPromise(params.baseFilter, text, field).then(
        (filtered) => { finish(filtered); },
        (err: unknown) => {
          const errorKind = err instanceof Error ? err.name : "non_error";
          if (!settled && !cancelSignal.aborted) {
            params.logger.warn("push_privacy_filter_degraded", { reason: "scanner_exception", errorKind });
          } else if (!cancelSignal.aborted) {
            params.logger.debug("push_privacy_filter_late_error", { errorKind });
          }
          finish(fallback);
        },
      );
    });
  };
}

async function preparePushPayloadSafe(
  enriched: AlertTriggeredDraft, locale: Locale, filterPrivateText: PrivateTextFilter,
): Promise<PreparedOutcome> {
  try {
    const payload = await buildAlertPushPayload(enriched, { locale, filterPrivateText });
    return {
      ok: true,
      value: { serialized: JSON.stringify(payload), urgency: enriched.severity === "new_reply" ? "normal" : "high" },
    };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function recordDeliveredWebPush(
  outcomes: readonly DeviceDeliveryOutcome[], draft: AlertTriggeredDraft, logger: ServerLogger,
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
    severity: draft.severity, merged: draft.merged,
    agentId: draft.merged ? null : (draft.items[0]?.agentId ?? null), deviceCount: deliveredCount,
  });
}

function isObsoleteItem(runtime: QueueRuntime, generation: number): boolean {
  return runtime.closed || generation !== runtime.generation;
}

async function processQueuedDeviceItem(
  runtime: QueueRuntime, deviceId: DeviceId, item: QueuedDeviceItem,
): Promise<DeviceDeliveryOutcome> {
  if (isObsoleteItem(runtime, item.generation)) return { kind: "skipped" };
  const prepared = await item.preparedPromise;
  if (!prepared.ok || isObsoleteItem(runtime, item.generation)) return { kind: "skipped" };
  const target = runtime.selectEligibleTargets().find((entry) => entry.deviceId === deviceId) ?? null;
  if (target === null) return { kind: "skipped" };
  const activeSender = runtime.getSender();
  const expiresAtMs = runtime.nowMs() + DEFAULT_PUSH_EXPIRATION_MS;
  try {
    const result = await activeSender.deliver({
      deviceId: target.deviceId, endpoint: target.endpoint, keys: target.keys,
      payload: prepared.value.serialized, urgency: prepared.value.urgency, expiresAtMs,
    });
    return isObsoleteItem(runtime, item.generation) ? { kind: "skipped" } : { kind: "sent", result };
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    return isObsoleteItem(runtime, item.generation) ? { kind: "skipped" } : { kind: "error", reason };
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
      const outcome = await processQueuedDeviceItem(runtime, deviceId, item);
      item.resolveOutcome(outcome);
    }
  } finally {
    queue.draining = false;
    if (queue.pending.length === 0) runtime.deviceQueues.delete(deviceId);
    else if (!runtime.closed) startDrainIfIdle(runtime, deviceId, queue);
  }
}

function enqueueForSingleDevice(
  runtime: QueueRuntime, deviceId: DeviceId, generation: number, preparedPromise: Promise<PreparedOutcome>,
): Promise<DeviceDeliveryOutcome> {
  let queue = runtime.deviceQueues.get(deviceId);
  if (queue === undefined) {
    queue = { pending: [], draining: false };
    runtime.deviceQueues.set(deviceId, queue);
  }
  const activeQueue = queue;
  return new Promise<DeviceDeliveryOutcome>((resolveOutcome) => {
    activeQueue.pending.push({ generation, preparedPromise, resolveOutcome });
    startDrainIfIdle(runtime, deviceId, activeQueue);
  });
}

async function finalizeAlertDelivery(
  runtime: QueueRuntime, enriched: AlertTriggeredDraft,
  preparedPromise: Promise<PreparedOutcome>, outcomePromises: readonly Promise<DeviceDeliveryOutcome>[],
): Promise<void> {
  const [prepared, outcomes] = await Promise.all([preparedPromise, Promise.all(outcomePromises)]);
  if (runtime.closed) return;
  if (!prepared.ok) {
    runtime.logger.warn("alerts_web_push_dispatch_failed", { reason: prepared.reason });
    return;
  }
  recordDeliveredWebPush(outcomes, enriched, runtime.logger);
}

function flushPendingQueues(deviceQueues: Map<DeviceId, DeviceQueue>): void {
  for (const queue of deviceQueues.values()) {
    for (;;) {
      const item = queue.pending.shift();
      if (item === undefined) break;
      item.resolveOutcome({ kind: "skipped" });
    }
  }
}

export function createAlertsPushQueue(options: AlertsPushQueueOptions): AlertsPushQueue {
  const timedFilter = createTimedPrivateTextFilter({
    baseFilter: options.baseFilterPrivateText, locale: options.locale, logger: options.logger,
    getCancelSignal: () => runtime.generationController.signal,
  });
  const runtime: QueueRuntime = {
    locale: options.locale, timedFilter, logger: options.logger, nowMs: options.nowMs,
    getSender: options.getSender, selectEligibleTargets: options.selectEligibleTargets,
    enrichDraft: options.enrichDraft, deviceQueues: new Map<DeviceId, DeviceQueue>(),
    generation: 0, generationController: new AbortController(), closed: false,
  };

  return {
    enqueue(draft: AlertTriggeredDraft): void {
      if (runtime.closed) return;
      const initialTargets = runtime.selectEligibleTargets();
      if (initialTargets.length === 0) return;
      const generation = runtime.generation;
      const enriched = runtime.enrichDraft(draft);
      const preparedPromise = preparePushPayloadSafe(enriched, runtime.locale, runtime.timedFilter);
      const outcomePromises = initialTargets.map((target) =>
        enqueueForSingleDevice(runtime, target.deviceId, generation, preparedPromise),
      );
      finalizeAlertDelivery(runtime, enriched, preparedPromise, outcomePromises).catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err);
        if (runtime.closed) runtime.logger.debug("alerts_web_push_dispatch_aborted", { reason });
        else runtime.logger.warn("alerts_web_push_dispatch_failed", { reason });
      });
    },
    getGenerationSignal(): AbortSignal {
      return runtime.generationController.signal;
    },
    onVapidRotated(): void {
      if (runtime.closed) return;
      runtime.generation += 1;
      flushPendingQueues(runtime.deviceQueues);
      const previousController = runtime.generationController;
      runtime.generationController = new AbortController();
      previousController.abort();
    },
    close(): void {
      if (runtime.closed) return;
      runtime.closed = true;
      flushPendingQueues(runtime.deviceQueues);
      runtime.generationController.abort();
      runtime.deviceQueues.clear();
    },
  };
}
