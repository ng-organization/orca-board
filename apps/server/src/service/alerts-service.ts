import {
  ALLOWED_PUSH_ENDPOINT_HOSTS, isAllowedPushEndpointUrl,
  type BoardLocale, type DeviceId, type DevicePushStatus, type GetPushConfigOutput,
  type ReportPresenceInput, type ReportPresenceOutput, type RotateVapidOutput,
  type SendTestPushInput, type SendTestPushOutput, type SubscribePushInput,
  type SubscribePushOutput, type UnsubscribePushOutput,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import type { ServerLogger } from "../adapters/logger.ts";
import { createPushPrivacyFilter, type PushPrivacyFilterOptions } from "../adapters/push-privacy-filter.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { VapidEnvConfiguredError, createVapidKeyStore, type VapidKeyStore, type VapidKeys } from "../adapters/vapid-key-store.ts";
import { createDefaultWebPushFetch } from "../adapters/web-push-http.ts";
import { createWebPushSender, type PushDeliveryAlert, type PushFetchFn, type PushReceiptStore, type WebPushSender } from "../adapters/web-push-sender.ts";
import { buildAlertPushPayload, type AlertTriggeredDraft, type PrivateTextField } from "./alert-payload-builder.ts";
import { createAlertPresenceTracker, type AlertPresenceTracker, type AlertPresenceTrackerOptions } from "./alert-presence-tracker.ts";
import { createAlertQuestionLookup, type AlertQuestionLookup } from "./alert-question-lookup.ts";
import { createAlertRuleEngine, type AlertRuleEngine, type AlertRuleEngineOptions } from "./alert-rule-engine.ts";
import {
  AlertsServiceError, OWNER_HOST_PRESENCE_DEVICE_ID, buildFilterPrivateText,
  buildNeutralTestPushPayload, computeDevicePushStatus, createAbortablePushFetch,
  createAbortableSleep, createBoardLifecycleBridge, createGuardedPushReceiptStore,
  enrichDraftWithQuestionIds, selectEligibleMobileSubscriptions,
} from "./alerts-service-helpers.ts";
import type { AuthService } from "./auth-service.ts";
import type { BoardService } from "./board-service.ts";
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

class AlertsServiceImpl implements AlertsService {
  private readonly options: AlertsServiceOptions;
  private readonly now: () => Date;
  private readonly locale: Locale;
  private readonly vapidKeyStore: VapidKeyStore;
  private readonly pushFetch: PushFetchFn;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly receiptStore: PushReceiptStore;
  private readonly shutdownController = new AbortController();
  private readonly filterPrivateText: (text: string, field: PrivateTextField) => Promise<string>;
  private readonly presenceTracker: AlertPresenceTracker;
  private readonly questionLookup: AlertQuestionLookup;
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
    this.pushFetch = createAbortablePushFetch(
      options.alerts?.pushFetch ?? createDefaultWebPushFetch(),
      this.shutdownController.signal,
    );
    this.sleepFn = createAbortableSleep(this.shutdownController.signal);
    this.receiptStore = createGuardedPushReceiptStore(options.store, () => this.isClosed());
    const privacyFilter = createPushPrivacyFilter({
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.alerts?.privacy ?? {}),
      logger: options.logger,
    });
    this.filterPrivateText = buildFilterPrivateText(privacyFilter, this.locale);
    this.presenceTracker = createAlertPresenceTracker(options.alerts?.presence);
    this.sender = this.buildSender(this.currentVapid);
    this.questionLookup = createAlertQuestionLookup({
      questionService: options.questionService, logger: options.logger,
      getAgent: (agentId) => options.boardService.getAgentRuntime(agentId)?.summary ?? null,
      isPushWanted: () => selectEligibleMobileSubscriptions(options.store, this.currentVapid.publicKey).length > 0,
    });
    this.ruleEngine = createAlertRuleEngine({
      presenceTracker: { getSuppressionState: () => this.presenceTracker.getSuppressionState(this.now().getTime()) },
      onMergeWindowEntered: (agent) => { this.questionLookup.begin(agent); },
      emitSseAlert: (draft) => { this.emitSseAlert(draft); },
      sendWebPush: (draft) => {
        this.deliverAlertPush(draft).catch((err: unknown) => {
          const reason = err instanceof Error ? err.message : String(err);
          if (this.isClosed()) {
            this.options.logger.debug("alerts_web_push_dispatch_aborted", { reason });
          } else {
            this.options.logger.warn("alerts_web_push_dispatch_failed", { reason });
          }
        });
      },
      ...(options.alerts?.rules ?? {}),
    });
    this.unsubscribeBoard = options.boardService.onAgentLifecycleChange(
      createBoardLifecycleBridge({
        boardService: options.boardService, ruleEngine: this.ruleEngine,
        logger: options.logger, isClosed: () => this.isClosed(),
      }),
    );
    this.unsubscribeRevoke = options.authService.onDeviceRevoked((deviceId) => { this.presenceTracker.clearDevice(deviceId); });
  }

  private buildSender(vapid: VapidKeys): WebPushSender {
    return createWebPushSender({
      fetch: this.pushFetch,
      vapid,
      now: () => this.now().getTime(),
      sleep: this.sleepFn,
      store: this.receiptStore,
      onDeliveryAlert: (alert) => { this.handleDeliveryAlert(alert); },
    });
  }

  private handleDeliveryAlert(alert: PushDeliveryAlert): void {
    if (this.isClosed()) return;
    try {
      const device = this.options.store.getDevice(alert.deviceId);
      if (device === null || device.revokedAt !== null) return;
      this.options.eventBus.publishAlertEvent({
        kind: "push_delivery_alert",
        deviceId: alert.deviceId,
        deviceName: device.name,
        reason: alert.reason,
        consecutiveFailures: alert.consecutiveFailures,
      });
    } catch (err: unknown) {
      this.options.logger.warn("alerts_delivery_alert_emit_failed", {
        deviceId: alert.deviceId,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private emitSseAlert(draft: AlertTriggeredDraft): void {
    if (this.isClosed()) return;
    try {
      this.options.eventBus.publishAlertEvent(enrichDraftWithQuestionIds(
        draft, (agentId) => this.options.questionService?.findPendingQuestionIdForAgent?.(agentId) ?? null,
      ));
    } catch (err: unknown) {
      this.options.logger.warn("alerts_sse_emit_failed", {
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private isClosed(): boolean {
    return this.closed;
  }

  private async deliverAlertPush(draft: AlertTriggeredDraft): Promise<void> {
    if (this.isClosed()) return;
    if (selectEligibleMobileSubscriptions(this.options.store, this.currentVapid.publicKey).length === 0) return;
    const enriched = enrichDraftWithQuestionIds(draft, (agentId) => this.questionLookup.findQuestionId(agentId));
    const payload = await buildAlertPushPayload(enriched, { locale: this.locale, filterPrivateText: this.filterPrivateText });
    if (this.isClosed()) return;
    const activeVapidKey = this.currentVapid.publicKey;
    const activeSender = this.sender;
    const targets = selectEligibleMobileSubscriptions(this.options.store, activeVapidKey);
    if (targets.length === 0) return;
    const serialized = JSON.stringify(payload);
    const urgency = enriched.severity === "new_reply" ? "normal" : "high";
    const results = await Promise.allSettled(
      targets.map((target) => activeSender.deliver({ deviceId: target.deviceId, endpoint: target.endpoint, keys: target.keys, payload: serialized, urgency })),
    );
    if (this.isClosed()) return;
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
      if (err instanceof VapidEnvConfiguredError) {
        throw new AlertsServiceError("INVALID_INPUT", { field: "vapid" });
      }
      throw err;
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
    this.questionLookup.close();
    this.shutdownController.abort();
  }
}

export function createAlertsService(options: AlertsServiceOptions): AlertsService {
  return new AlertsServiceImpl(options);
}
