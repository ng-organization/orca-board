import {
  DeviceIdSchema,
  LOCAL_MACHINE_CODE,
  type AgentId,
  type DeviceId,
  type DevicePushStatus,
  type MachineCode,
  type PushSubscriptionKeys,
  type QuestionId,
} from "@orca-board/contract";
import { t, type Locale } from "@orca-board/i18n";
import type { ServerLogger } from "../adapters/logger.ts";
import type { PushPrivacyFilter } from "../adapters/push-privacy-filter.ts";
import type { StoredPushSubscription } from "../adapters/sqlite-push-subscriptions.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import {
  DEFAULT_CONSECUTIVE_FAILURE_ALERT_THRESHOLD,
  type PushFetchFn,
  type PushReceiptStore,
} from "../adapters/web-push-sender.ts";
import type { AlertTriggeredDraft, PrivateTextField } from "./alert-payload-builder.ts";
import type { AlertQuestionLookup } from "./alert-question-lookup.ts";
import type { AlertRuleEngine } from "./alert-rule-engine.ts";
import type { AgentLifecycleEvent, BoardService } from "./board-service.ts";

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

function isStaleReminderSuggested(sub: StoredPushSubscription, nowMs: number): boolean {
  if (!sub.subscribed) return false;
  const referenceMs = Date.parse(sub.lastSuccessAt ?? sub.createdAt);
  return Number.isFinite(referenceMs) && nowMs - referenceMs >= STALE_REMINDER_WINDOW_MS;
}

export function computeDevicePushStatus(
  sub: StoredPushSubscription | null,
  currentVapidPublicKey: string,
  nowMs: number,
): DevicePushStatus {
  if (sub === null) return { ...EMPTY_DEVICE_PUSH_STATUS };
  return {
    subscribed: sub.subscribed,
    vapidPublicKeyMatches: sub.subscribed && sub.vapidPublicKey === currentVapidPublicKey,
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

export function buildFilterPrivateText(
  privacyFilter: PushPrivacyFilter,
  locale: Locale,
): (text: string, field: PrivateTextField) => Promise<string> {
  return async (text, field) => {
    const filtered = await privacyFilter.filter({
      projectName: field === "projectName" ? text : "",
      aiName: field === "agentName" ? text : "",
      locale,
    });
    return field === "projectName" ? filtered.projectName : filtered.aiName;
  };
}

export function enrichDraftWithQuestionIds(
  draft: AlertTriggeredDraft,
  findQuestionId: (agentId: AgentId) => QuestionId | null,
): AlertTriggeredDraft {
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
  const activeDeviceIds = new Set(store.listActiveDevices().map((device) => device.deviceId));
  const targets: EligiblePushTarget[] = [];
  for (const sub of store.listPushSubscriptions()) {
    if (!sub.subscribed || sub.endpoint === null || sub.keys === null) continue;
    if (!activeDeviceIds.has(sub.deviceId) || sub.clientKind === "desktop") continue;
    if (sub.vapidPublicKey !== currentVapidPublicKey) continue;
    targets.push({ deviceId: sub.deviceId, endpoint: sub.endpoint, keys: sub.keys });
  }
  return targets;
}

function createClosedAbortError(): Error {
  const err = new Error("alerts_service_closed");
  err.name = "AbortError";
  return err;
}

export function createAbortableSleep(shutdownSignal: AbortSignal): (ms: number) => Promise<void> {
  return (ms: number): Promise<void> => {
    if (shutdownSignal.aborted) return Promise.reject(createClosedAbortError());
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(createClosedAbortError());
      };
      const timer = setTimeout(() => {
        shutdownSignal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      shutdownSignal.addEventListener("abort", onAbort, { once: true });
    });
  };
}

export function createAbortablePushFetch(baseFetch: PushFetchFn, shutdownSignal: AbortSignal): PushFetchFn {
  return (url: string, init: RequestInit): Promise<Response> => {
    if (shutdownSignal.aborted) return Promise.reject(createClosedAbortError());
    const signal =
      init.signal !== undefined && init.signal !== null
        ? AbortSignal.any([init.signal, shutdownSignal])
        : shutdownSignal;
    return baseFetch(url, { ...init, signal });
  };
}

export function createGuardedPushReceiptStore(store: StoragePort, isClosed: () => boolean): PushReceiptStore {
  return {
    recordPushDeliveryReceipt(input) {
      if (isClosed()) return null;
      return store.recordPushDeliveryReceipt(input);
    },
  };
}

interface LifecycleBridgeState {
  initialized: boolean;
  readonly knownConnectedMachines: Set<MachineCode>;
  readonly pendingFirstConnectMachines: Set<MachineCode>;
  readonly seenFirstConnectAgents: Set<AgentId>;
}

function shouldTreatAsFirstMachineBaseline(
  state: LifecycleBridgeState,
  machineCode: MachineCode,
  agentId: AgentId,
  machineReachable: boolean | undefined,
): boolean {
  if (machineReachable === false || state.knownConnectedMachines.has(machineCode)) return false;
  if (state.seenFirstConnectAgents.has(agentId)) return false;
  state.seenFirstConnectAgents.add(agentId);
  if (!state.pendingFirstConnectMachines.has(machineCode)) {
    state.pendingFirstConnectMachines.add(machineCode);
    queueMicrotask(() => {
      state.pendingFirstConnectMachines.delete(machineCode);
      state.knownConnectedMachines.add(machineCode);
      for (const id of [...state.seenFirstConnectAgents]) {
        if (id.startsWith(`${machineCode}:`)) state.seenFirstConnectAgents.delete(id);
      }
    });
  }
  return true;
}

export function createBoardLifecycleBridge(params: {
  readonly boardService: BoardService;
  readonly ruleEngine: AlertRuleEngine;
  readonly questionLookup: Pick<AlertQuestionLookup, "observe" | "forget">;
  readonly logger: ServerLogger;
  readonly isClosed: () => boolean;
}): (event: AgentLifecycleEvent) => void {
  const state: LifecycleBridgeState = {
    initialized: false,
    knownConnectedMachines: new Set<MachineCode>([LOCAL_MACHINE_CODE]),
    pendingFirstConnectMachines: new Set<MachineCode>(),
    seenFirstConnectAgents: new Set<AgentId>(),
  };
  const applyEvent = (event: AgentLifecycleEvent): void => {
    if (event.kind === "snapshot_reconciled") {
      for (const code of event.connectedMachines) {
        state.pendingFirstConnectMachines.delete(code);
        state.knownConnectedMachines.add(code);
      }
      if (event.isInitial || !state.initialized) {
        state.initialized = true;
        params.ruleEngine.onSnapshot(params.boardService.listAgents({ kind: "owner" }).projects, { reason: "initial" });
      }
      return;
    }
    if (!state.initialized) return;
    if (event.kind === "updated") {
      const runtime = params.boardService.getAgentRuntime(event.agentId);
      if (runtime === null) return;
      const baselineOnly = shouldTreatAsFirstMachineBaseline(
        state, runtime.summary.machineCode, runtime.summary.id, runtime.summary.machineReachable,
      );
      if (baselineOnly || runtime.summary.machineReachable === false) params.questionLookup.forget(event.agentId);
      else params.questionLookup.observe(runtime.summary);
      params.ruleEngine.onAgentUpserted({ project: runtime.project, agent: runtime.summary, ...(baselineOnly ? { baselineOnly: true } : {}) });
      return;
    }
    if (event.kind === "removed" || event.kind === "terminal_finished") {
      state.seenFirstConnectAgents.delete(event.agentId);
      params.questionLookup.forget(event.agentId);
      params.ruleEngine.onAgentRemoved(event.agentId);
      return;
    }
    params.ruleEngine.onAgentMarkedRead(event.agentId);
  };
  return (event) => {
    if (params.isClosed()) return;
    try {
      applyEvent(event);
    } catch (err: unknown) {
      params.logger.warn("alerts_board_lifecycle_failed", {
        kind: event.kind,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  };
}
