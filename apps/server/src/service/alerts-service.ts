import {
  ALLOWED_PUSH_ENDPOINT_HOSTS, LOCAL_MACHINE_CODE, isAllowedPushEndpointUrl,
  type BoardLocale, type DeviceId, type DevicePushStatus, type GetPushConfigOutput,
  type MachineCode, type ReportPresenceInput, type ReportPresenceOutput,
  type RotateVapidOutput, type SendTestPushInput, type SendTestPushOutput,
  type SubscribePushInput, type SubscribePushOutput, type UnsubscribePushOutput,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import type { ServerLogger } from "../adapters/logger.ts";
import { createPushPrivacyFilter, type PushPrivacyFilter, type PushPrivacyFilterOptions } from "../adapters/push-privacy-filter.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { createVapidKeyStore, type VapidKeyStore, type VapidKeys } from "../adapters/vapid-key-store.ts";
import { createDefaultWebPushFetch } from "../adapters/web-push-http.ts";
import { createWebPushSender, type PushDeliveryAlert, type PushFetchFn, type WebPushSender } from "../adapters/web-push-sender.ts";
import { buildAlertPushPayload, type AlertTriggeredDraft, type PrivateTextField } from "./alert-payload-builder.ts";
import { createAlertPresenceTracker, type AlertPresenceTracker, type AlertPresenceTrackerOptions } from "./alert-presence-tracker.ts";
import { createAlertRuleEngine, type AlertRuleEngine, type AlertRuleEngineOptions } from "./alert-rule-engine.ts";
import {
  AlertsServiceError, OWNER_HOST_PRESENCE_DEVICE_ID, buildNeutralTestPushPayload,
  computeDevicePushStatus, createCancellableSleep, enrichDraftWithQuestionIds,
  selectEligibleMobileSubscriptions, type CancellableSleepController,
} from "./alerts-service-helpers.ts";
import type { AuthService } from "./auth-service.ts";
import type { AgentLifecycleEvent, BoardService } from "./board-service.ts";
import type { BoardEventBus } from "./event-bus.ts";
import type { QuestionService } from "./question-service.ts";

export { AlertsServiceError };

export interface StartServerAlertsOptions {
  readonly pushFetch?: PushFetchFn;
  readonly privacy?: Pick<PushPrivacyFilterOptions, "scanLines" | "privateConfigPath">;
  readonly rules?: Pick<AlertRuleEngineOptions, "holdMs" | "mergeWindowMs" | "workingResetMs">;
  readonly presence?: AlertPresenceTrackerOptions;
}

export interface AlertsServiceOptions {
  readonly dataDir: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homeDir?: string;
  readonly defaultLocale?: BoardLocale | null;
  readonly store: StoragePort;
  readonly authService: AuthService;
  readonly boardService: BoardService;
  readonly questionService?: QuestionService;
  readonly eventBus: BoardEventBus;
  readonly logger: ServerLogger;
  readonly now?: () => Date;
  readonly alerts?: StartServerAlertsOptions;
}

export interface AlertsService {
  getPushConfig(): GetPushConfigOutput;
  subscribePush(deviceId: DeviceId | null, input: SubscribePushInput): SubscribePushOutput;
  unsubscribePush(deviceId: DeviceId | null): UnsubscribePushOutput;
  sendTestPush(input: SendTestPushInput): Promise<SendTestPushOutput>;
  rotateVapid(): RotateVapidOutput;
  reportPresence(deviceId: DeviceId | null, input: ReportPresenceInput): ReportPresenceOutput;
  getDevicePushStatus(deviceId: DeviceId): DevicePushStatus;
  close(): void;
}

function buildFilterPrivateText(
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

function createBoardLifecycleBridge(params: {
  readonly boardService: BoardService;
  readonly ruleEngine: AlertRuleEngine;
  readonly isClosed: () => boolean;
}): (event: AgentLifecycleEvent) => void {
  let initialized = false;
  const knownConnectedMachines = new Set<MachineCode>([LOCAL_MACHINE_CODE]);
  return (event) => {
    if (params.isClosed()) return;
    if (event.kind === "snapshot_reconciled") {
      for (const code of event.connectedMachines) knownConnectedMachines.add(code);
      if (event.isInitial || !initialized) {
        initialized = true;
        params.ruleEngine.onSnapshot(params.boardService.listAgents({ kind: "owner" }).projects, { reason: "initial" });
      }
      return;
    }
    if (!initialized) return;
    if (event.kind === "updated") {
      const runtime = params.boardService.getAgentRuntime(event.agentId);
      if (runtime === null) return;
      const isFirstConnect = runtime.summary.machineReachable !== false && !knownConnectedMachines.has(runtime.summary.machineCode);
      params.ruleEngine.onAgentUpserted({ project: runtime.project, agent: runtime.summary, ...(isFirstConnect ? { baselineOnly: true } : {}) });
      return;
    }
    if (event.kind === "removed" || event.kind === "terminal_finished") {
      params.ruleEngine.onAgentRemoved(event.agentId);
      return;
    }
    params.ruleEngine.onAgentMarkedRead(event.agentId);
  };
}

class AlertsServiceImpl implements AlertsService {
  private readonly options: AlertsServiceOptions;
  private readonly now: () => Date;
  private readonly locale: Locale;
  private readonly vapidKeyStore: VapidKeyStore;
  private readonly pushFetch: PushFetchFn;
  private readonly filterPrivateText: (text: string, field: PrivateTextField) => Promise<string>;
  private readonly presenceTracker: AlertPresenceTracker;
  private readonly sleeps: CancellableSleepController;
  private readonly ruleEngine: AlertRuleEngine;
  private readonly unsubscribeBoard: () => void;
  private readonly unsubscribeRevoke: () => void;
  private currentVapid: VapidKeys;
  private sender: WebPushSender;
  private closed = false;

  constructor(options: AlertsServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.locale = options.defaultLocale === "en" ? "en" : "zh-CN";
    this.vapidKeyStore = createVapidKeyStore({
      dataDir: options.dataDir,
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    this.currentVapid = this.vapidKeyStore.load();
    this.pushFetch = options.alerts?.pushFetch ?? createDefaultWebPushFetch();
    const privacyFilter = createPushPrivacyFilter({
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.alerts?.privacy ?? {}),
      logger: options.logger,
    });
    this.filterPrivateText = buildFilterPrivateText(privacyFilter, this.locale);
    this.presenceTracker = createAlertPresenceTracker(options.alerts?.presence);
    this.sleeps = createCancellableSleep();
    this.sender = this.buildSender(this.currentVapid);
    this.ruleEngine = createAlertRuleEngine({
      presenceTracker: { getSuppressionState: () => this.presenceTracker.getSuppressionState(this.now().getTime()) },
      emitSseAlert: (draft) => { this.emitSseAlert(draft); },
      sendWebPush: (draft) => {
        this.deliverAlertPush(draft).catch((err: unknown) => {
          this.options.logger.warn("alerts_web_push_dispatch_failed", { reason: err instanceof Error ? err.message : String(err) });
        });
      },
      ...(options.alerts?.rules ?? {}),
    });
    this.unsubscribeBoard = options.boardService.onAgentLifecycleChange(
      createBoardLifecycleBridge({ boardService: options.boardService, ruleEngine: this.ruleEngine, isClosed: () => this.closed }),
    );
    this.unsubscribeRevoke = options.authService.onDeviceRevoked((deviceId) => { this.presenceTracker.clearDevice(deviceId); });
  }

  private buildSender(vapid: VapidKeys): WebPushSender {
    return createWebPushSender({
      fetch: this.pushFetch,
      vapid,
      now: () => this.now().getTime(),
      sleep: this.sleeps.sleep,
      store: this.options.store,
      onDeliveryAlert: (alert) => { this.handleDeliveryAlert(alert); },
    });
  }

  private handleDeliveryAlert(alert: PushDeliveryAlert): void {
    if (this.closed) return;
    const device = this.options.store.getDevice(alert.deviceId);
    if (device === null || device.revokedAt !== null) return;
    this.options.eventBus.publishAlertEvent({
      kind: "push_delivery_alert",
      deviceId: alert.deviceId,
      deviceName: device.name,
      reason: alert.reason,
      consecutiveFailures: alert.consecutiveFailures,
    });
  }

  private emitSseAlert(draft: AlertTriggeredDraft): void {
    if (this.closed) return;
    this.options.eventBus.publishAlertEvent(enrichDraftWithQuestionIds(draft, this.options.questionService));
  }

  private isClosed(): boolean {
    return this.closed;
  }

  private async deliverAlertPush(draft: AlertTriggeredDraft): Promise<void> {
    if (this.isClosed()) return;
    const targets = selectEligibleMobileSubscriptions(this.options.store, this.currentVapid.publicKey);
    if (targets.length === 0) return;
    const enriched = enrichDraftWithQuestionIds(draft, this.options.questionService);
    const payload = await buildAlertPushPayload(enriched, { locale: this.locale, filterPrivateText: this.filterPrivateText });
    if (this.isClosed()) return;
    const serialized = JSON.stringify(payload);
    const urgency = enriched.severity === "new_reply" ? "normal" : "high";
    const activeSender = this.sender;
    const results = await Promise.allSettled(
      targets.map((target) => activeSender.deliver({ deviceId: target.deviceId, endpoint: target.endpoint, keys: target.keys, payload: serialized, urgency })),
    );
    for (const outcome of results) {
      if (outcome.status === "rejected") {
        this.options.logger.warn("alerts_web_push_delivery_error", { reason: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason) });
      }
    }
  }

  getPushConfig(): GetPushConfigOutput {
    return { vapidPublicKey: this.currentVapid.publicKey, subject: this.currentVapid.subject, allowedEndpointHosts: [...ALLOWED_PUSH_ENDPOINT_HOSTS] };
  }

  subscribePush(deviceId: DeviceId | null, input: SubscribePushInput): SubscribePushOutput {
    if (deviceId === null) throw new AlertsServiceError("INVALID_INPUT", { field: "deviceId" });
    if (!isAllowedPushEndpointUrl(input.endpoint)) throw new AlertsServiceError("INVALID_INPUT", { field: "endpoint" });
    const device = this.options.store.getDevice(deviceId);
    if (device === null || device.revokedAt !== null) throw new AlertsServiceError("DEVICE_NOT_FOUND", { deviceId });
    const nowIso = this.now().toISOString();
    this.options.store.upsertPushSubscription({
      deviceId, endpoint: input.endpoint, keys: input.keys, vapidPublicKey: this.currentVapid.publicKey, clientKind: input.clientKind ?? "mobile", nowIso,
    });
    return { deviceId, subscribedAt: nowIso, vapidPublicKey: this.currentVapid.publicKey };
  }

  unsubscribePush(deviceId: DeviceId | null): UnsubscribePushOutput {
    if (deviceId === null) throw new AlertsServiceError("INVALID_INPUT", { field: "deviceId" });
    return { deviceId, unsubscribed: this.options.store.deletePushSubscription(deviceId) };
  }

  async sendTestPush(input: SendTestPushInput): Promise<SendTestPushOutput> {
    const device = this.options.store.getDevice(input.deviceId);
    if (device === null || device.revokedAt !== null) throw new AlertsServiceError("DEVICE_NOT_FOUND", { deviceId: input.deviceId });
    const sub = this.options.store.getPushSubscription(input.deviceId);
    if (sub === null || !sub.subscribed || sub.endpoint === null || sub.keys === null) {
      throw new AlertsServiceError("PUSH_SUBSCRIPTION_NOT_FOUND", { deviceId: input.deviceId });
    }
    const result = await this.sender.deliver({
      deviceId: input.deviceId, endpoint: sub.endpoint, keys: sub.keys,
      payload: buildNeutralTestPushPayload(this.locale), urgency: "high", topic: "test",
    });
    const updated = this.options.store.getPushSubscription(input.deviceId);
    return { deviceId: input.deviceId, status: result.status, httpStatus: result.httpStatus, attemptedAt: updated?.lastPushAt ?? this.now().toISOString(), reason: result.errorCode };
  }

  rotateVapid(): RotateVapidOutput {
    try {
      this.vapidKeyStore.rotate();
    } catch (err: unknown) {
      this.options.logger.warn("alerts_vapid_rotate_failed", { reason: err instanceof Error ? err.message : String(err) });
      throw new AlertsServiceError("INVALID_INPUT", { field: "vapid" });
    }
    this.currentVapid = this.vapidKeyStore.load();
    this.sender = this.buildSender(this.currentVapid);
    const invalidatedSubscriptions = this.options.store.clearAllPushSubscriptions();
    const rotatedAt = this.now().toISOString();
    this.options.eventBus.publishAlertEvent({ kind: "vapid_rotated", vapidPublicKey: this.currentVapid.publicKey });
    this.options.logger.operation("alerts_vapid_rotated", { invalidatedSubscriptions });
    return { vapidPublicKey: this.currentVapid.publicKey, rotatedAt, invalidatedSubscriptions };
  }

  reportPresence(deviceId: DeviceId | null, input: ReportPresenceInput): ReportPresenceOutput {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    this.presenceTracker.reportPresence({
      deviceId: deviceId ?? OWNER_HOST_PRESENCE_DEVICE_ID, visible: input.visible,
      ...(input.interactedAt !== undefined ? { interactedAt: input.interactedAt } : {}), nowMs,
    });
    const state = this.presenceTracker.getSuppressionState(nowMs);
    return { serverTime: nowDate.toISOString(), pushSuppressed: state.pushSuppressed, suppressUntil: state.suppressUntilMs !== null ? new Date(state.suppressUntilMs).toISOString() : null };
  }

  getDevicePushStatus(deviceId: DeviceId): DevicePushStatus {
    return computeDevicePushStatus(this.options.store.getPushSubscription(deviceId), this.currentVapid.publicKey, this.now().getTime());
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeBoard();
    this.unsubscribeRevoke();
    this.ruleEngine.close();
    this.sleeps.cancelAll();
  }
}

export function createAlertsService(options: AlertsServiceOptions): AlertsService {
  return new AlertsServiceImpl(options);
}
