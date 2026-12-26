import { createHash } from "node:crypto";
import {
  ALLOWED_PUSH_ENDPOINT_HOSTS, buildAlertNavigationUrl, isAllowedPushEndpointUrl,
  type AgentId, type AlertTriggeredItem, type BoardLocale, type ContractInputs, type ContractOutputs, type DeviceId, type DevicePushStatus,
  type GetPushConfigOutput, type PushClientKind, type ReportPresenceInput, type ReportPresenceOutput,
  type RotateVapidOutput, type SendTestPushInput, type SendTestPushOutput, type SubscribePushInput,
  type SubscribePushOutput, type UnsubscribePushOutput,
} from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import type { ServerLogger } from "../adapters/logger.ts";
import { createPushPrivacyFilter, type PushPrivacyFilterOptions } from "../adapters/push-privacy-filter.ts";
import type { StoredPushSubscription } from "../adapters/sqlite-push-subscriptions.ts";
import type { StoragePort } from "../adapters/sqlite-store.ts";
import { VapidEnvConfiguredError, createVapidKeyStore, type VapidKeyStore, type VapidKeys } from "../adapters/vapid-key-store.ts";
import { createDefaultWebPushFetch } from "../adapters/web-push-http.ts";
import {
  DEFAULT_PUSH_EXPIRATION_MS,
  createWebPushSender, type PushDeliveryAlert, type PushFetchFn, type WebPushSender,
} from "../adapters/web-push-sender.ts";
import { computeAlertUnreadCounts, type AlertTriggeredDraft } from "./alert-payload-builder.ts";
import { createAlertPresenceTracker, type AlertPresenceTracker, type AlertPresenceTrackerOptions } from "./alert-presence-tracker.ts";
import { createAlertQuestionLookup, type AlertQuestionLookup } from "./alert-question-lookup.ts";
import { createAlertRuleEngine, type AlertRuleEngine, type AlertRuleEngineOptions } from "./alert-rule-engine.ts";
import { createAlertsPushQueue, type AlertsPushQueue } from "./alerts-push-queue.ts";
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
import {
  createWatchdogNotificationLedger,
  type NotificationCategory,
  type WatchdogNotificationLedger,
} from "./watchdog-notification-ledger.ts";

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
  readonly notificationLedger?: WatchdogNotificationLedger;
  readonly logger: ServerLogger;
  readonly now?: () => Date;
  readonly alerts?: StartServerAlertsOptions;
}

interface WatchdogPushRequest {
  readonly title: string;
  readonly body: string;
  readonly tag: string;
  readonly agentId?: string;
  readonly agentName?: string;
  readonly parentName?: string;
  readonly reasonKind?: string;
  readonly statusMs?: number | null;
  readonly statusState?: string | null;
  readonly lastOutputMs?: number | null;
  readonly formatBody?: (filteredAgentName: string, locale: Locale, filteredParentName?: string) => string;
}

export interface AlertsService {
  getPushConfig(): GetPushConfigOutput;
  subscribePush(deviceId: DeviceId | null, input: SubscribePushInput): SubscribePushOutput;
  unsubscribePush(deviceId: DeviceId | null): UnsubscribePushOutput;
  sendTestPush(input: SendTestPushInput): Promise<SendTestPushOutput>;
  rotateVapid(): RotateVapidOutput;
  reportPresence(deviceId: DeviceId | null, input: ReportPresenceInput): ReportPresenceOutput;
  reportOpened(deviceId: DeviceId | null, input: ContractInputs["alerts"]["reportOpened"]): ContractOutputs["alerts"]["reportOpened"];
  getDevicePushStatus(deviceId: DeviceId): DevicePushStatus;
  setShouldSuppressPush?(fn: (agentId: string, waitingKind: string | null) => boolean): void;
  sendWatchdogPush?(notice: WatchdogPushRequest): Promise<boolean>;
  close(): void;
}

function isSameActiveSubscription(
  previous: StoredPushSubscription | null,
  input: SubscribePushInput,
  clientKind: PushClientKind,
  vapidPublicKey: string,
): boolean {
  return (
    previous !== null &&
    previous.subscribed &&
    previous.endpoint === input.endpoint &&
    previous.keys?.p256dh === input.keys.p256dh &&
    previous.keys.auth === input.keys.auth &&
    previous.clientKind === clientKind &&
    previous.vapidPublicKey === vapidPublicKey
  );
}

function toWebPushTopic(tag: string): string {
  return createHash("sha256").update(tag).digest("base64url").slice(0, 32);
}

function parseIsoMs(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

interface AgentNotificationTiming {
  readonly terminalId: string;
  readonly statusMs: number | null;
  readonly statusState: string | null;
  readonly lastOutputMs: number | null;
}

function readAgentNotificationTiming(boardService: BoardService, agentId: AgentId): AgentNotificationTiming {
  const runtime = boardService.getAgentRuntime(agentId);
  const terminalId = runtime?.summary.terminalId ?? agentId;
  const terminal = runtime?.terminal;
  if (terminal?.state === "finished") {
    const finishedMs = terminal.finished_ms ?? null;
    return { terminalId, statusMs: finishedMs, statusState: "finished", lastOutputMs: finishedMs };
  }
  const statusState = terminal?.status?.state ?? runtime?.summary.status ?? null;
  const lastActivityMs = parseIsoMs(runtime?.summary.lastActivityAt);
  const lastOutputMs = lastActivityMs ?? terminal?.status_ms ?? null;
  if (statusState === "working" || statusState === null) {
    return { terminalId, statusMs: null, statusState, lastOutputMs };
  }
  const statusMs = terminal?.status_ms ?? parseIsoMs(runtime?.summary.statusSince) ?? null;
  return { terminalId, statusMs, statusState, lastOutputMs };
}

function transferPendingPushTimings(
  pendingTimings: WeakMap<AlertTriggeredItem, AgentNotificationTiming>,
  original: AlertTriggeredDraft,
  enriched: AlertTriggeredDraft,
): void {
  if (enriched === original) return;
  for (let i = 0; i < enriched.items.length; i += 1) {
    const originalItem = original.items[i];
    const enrichedItem = enriched.items[i];
    if (originalItem === undefined || enrichedItem === undefined || enrichedItem === originalItem) continue;
    const timing = pendingTimings.get(originalItem);
    if (timing === undefined) continue;
    pendingTimings.set(enrichedItem, timing);
    pendingTimings.delete(originalItem);
  }
}

class AlertsServiceImpl implements AlertsService {
  private readonly options: AlertsServiceOptions;
  private readonly now: () => Date;
  private readonly locale: Locale;
  private readonly privacyFilter: ReturnType<typeof createPushPrivacyFilter>;
  private readonly vapidKeyStore: VapidKeyStore;
  private readonly basePushFetch: PushFetchFn;
  private readonly shutdownController = new AbortController();
  private readonly presenceTracker: AlertPresenceTracker;
  private readonly questionLookup: AlertQuestionLookup;
  private readonly pushQueue: AlertsPushQueue;
  private readonly ruleEngine: AlertRuleEngine;
  private readonly unsubscribeBoard: () => void;
  private readonly unsubscribeRevoke: () => void;
  private readonly notificationLedger: WatchdogNotificationLedger;
  private shouldSuppressPushFn: ((agentId: string, waitingKind: string | null) => boolean) | undefined;
  private currentVapid: VapidKeys;
  private sender: WebPushSender;
  private closed = false;

  constructor(options: AlertsServiceOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.locale = options.defaultLocale === "en" ? "en" : "zh-CN";
    this.notificationLedger = options.notificationLedger ?? createWatchdogNotificationLedger();
    this.vapidKeyStore = createVapidKeyStore({
      dataDir: options.dataDir,
      ...(options.env !== undefined ? { env: options.env } : {}),
    });
    this.currentVapid = this.vapidKeyStore.load();
    this.basePushFetch = options.alerts?.pushFetch ?? createDefaultWebPushFetch();
    const privacyFilter = createPushPrivacyFilter({
      ...(options.env !== undefined ? { env: options.env } : {}),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.alerts?.privacy ?? {}),
      logger: options.logger,
    });
    this.privacyFilter = privacyFilter;
    this.presenceTracker = createAlertPresenceTracker(options.alerts?.presence);
    this.questionLookup = createAlertQuestionLookup({
      questionService: options.questionService, logger: options.logger,
      getAgent: (agentId) => options.boardService.getAgentRuntime(agentId)?.summary ?? null,
      isPushWanted: () => selectEligibleMobileSubscriptions(options.store, this.currentVapid.publicKey).length > 0,
    });
    const pendingPushTimings = new WeakMap<AlertTriggeredItem, AgentNotificationTiming>();
    this.pushQueue = createAlertsPushQueue({
      locale: this.locale,
      baseFilterPrivateText: buildFilterPrivateText(privacyFilter, this.locale),
      logger: options.logger,
      nowMs: () => this.now().getTime(),
      deliver: (job, cancelSignal) => this.buildSender(this.currentVapid, cancelSignal).deliver(job),
      selectEligibleTargets: () => selectEligibleMobileSubscriptions(options.store, this.currentVapid.publicKey),
      enrichDraft: (draft) => {
        const enriched = enrichDraftWithQuestionIds(draft, (agentId) => this.questionLookup.findQuestionId(agentId));
        transferPendingPushTimings(pendingPushTimings, draft, enriched);
        return enriched;
      },
      onDelivered: (items) => {
        const nowMs = this.now().getTime();
        for (const item of items) {
          const timing = pendingPushTimings.get(item);
          pendingPushTimings.delete(item);
          if (timing === undefined) continue;
          this.notificationLedger.markReported({
            terminalId: timing.terminalId,
            statusMs: timing.statusMs,
            audience: "owner",
            category: "specific",
            statusState: timing.statusState,
            reasonKind: item.status,
            reportedAtMs: nowMs,
            lastOutputMsAtReport: timing.lastOutputMs,
          });
        }
      },
    });
    this.sender = this.buildSender(this.currentVapid);
    this.ruleEngine = createAlertRuleEngine({
      presenceTracker: { getSuppressionState: () => this.presenceTracker.getSuppressionState(this.now().getTime()) },
      onMergeWindowEntered: (agent) => { this.questionLookup.begin(agent); },
      shouldSuppressPush: (item) => {
        if (item.status === "waiting" && this.shouldSuppressPushFn?.(item.agentId, item.waitingKind) === true) {
          return true;
        }
        const timing = readAgentNotificationTiming(options.boardService, item.agentId);
        const suppressed = this.notificationLedger.hasReported({
          terminalId: timing.terminalId,
          statusMs: timing.statusMs,
          audience: "owner",
          category: "specific",
          statusState: timing.statusState,
          currentLastOutputMs: timing.lastOutputMs,
        });
        if (!suppressed) {
          pendingPushTimings.set(item, timing);
        }
        return suppressed;
      },
      emitSseAlert: (draft) => { this.emitSseAlert(draft); },
      sendWebPush: (draft) => { this.pushQueue.enqueue(draft); },
      ...(options.alerts?.rules ?? {}),
    });
    const bridge = createBoardLifecycleBridge({
      boardService: options.boardService, ruleEngine: this.ruleEngine,
      logger: options.logger, isClosed: () => this.isClosed(),
    });
    this.unsubscribeBoard = options.boardService.onAgentLifecycleChange((ev) => {
      if (ev.kind === "updated") {
        const runtime = options.boardService.getAgentRuntime(ev.agentId);
        if (runtime?.summary.status === "working") {
          this.notificationLedger.observeWorking(runtime.summary.terminalId, runtime.terminal?.status_ms ?? null);
        }
      }
      bridge(ev);
    });
    this.unsubscribeRevoke = options.authService.onDeviceRevoked((deviceId) => { this.presenceTracker.clearDevice(deviceId); });
  }

  private buildSender(vapid: VapidKeys, itemCancelSignal?: AbortSignal): WebPushSender {
    const signals = [this.shutdownController.signal, this.pushQueue.getGenerationSignal()];
    if (itemCancelSignal !== undefined) signals.push(itemCancelSignal);
    const cancelSignal = AbortSignal.any(signals);
    return createWebPushSender({
      fetch: createAbortablePushFetch(this.basePushFetch, cancelSignal),
      vapid,
      now: () => this.now().getTime(),
      sleep: createAbortableSleep(cancelSignal),
      store: createGuardedPushReceiptStore(this.options.store, () => this.isClosed() || cancelSignal.aborted),
      onDeliveryAlert: (alert) => {
        if (!cancelSignal.aborted) this.handleDeliveryAlert(alert);
      },
    });
  }

  private handleDeliveryAlert(alert: PushDeliveryAlert): void {
    if (this.isClosed()) return;
    try {
      const device = this.options.store.getDevice(alert.deviceId);
      if (device === null || device.revokedAt !== null) return;
      this.options.eventBus.publishAlertEvent({
        kind: "push_delivery_alert", deviceId: alert.deviceId, deviceName: device.name,
        reason: alert.reason, consecutiveFailures: alert.consecutiveFailures,
      });
    } catch (err: unknown) {
      this.options.logger.warn("alerts_delivery_alert_emit_failed", {
        deviceId: alert.deviceId, reason: err instanceof Error ? err.message : String(err),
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
      this.options.logger.warn("alerts_sse_emit_failed", { reason: err instanceof Error ? err.message : String(err) });
    }
  }

  private isClosed(): boolean {
    return this.closed;
  }

  getPushConfig(): GetPushConfigOutput {
    return { vapidPublicKey: this.currentVapid.publicKey, subject: this.currentVapid.subject, allowedEndpointHosts: [...ALLOWED_PUSH_ENDPOINT_HOSTS] };
  }

  subscribePush(deviceId: DeviceId | null, input: SubscribePushInput): SubscribePushOutput {
    if (deviceId === null) throw new AlertsServiceError("INVALID_INPUT", { field: "deviceId" });
    if (!isAllowedPushEndpointUrl(input.endpoint)) throw new AlertsServiceError("INVALID_INPUT", { field: "endpoint" });
    const device = this.options.store.getDevice(deviceId);
    if (device === null || device.revokedAt !== null) throw new AlertsServiceError("DEVICE_NOT_FOUND", { deviceId });
    const previous = this.options.store.getPushSubscription(deviceId);
    const clientKind: PushClientKind = input.clientKind ?? "mobile";
    const nowIso = this.now().toISOString();
    this.options.store.upsertPushSubscription({
      deviceId, endpoint: input.endpoint, keys: input.keys, vapidPublicKey: this.currentVapid.publicKey, clientKind, nowIso,
    });
    if (!isSameActiveSubscription(previous, input, clientKind, this.currentVapid.publicKey)) {
      this.pushQueue.onSubscriptionChanged(deviceId);
    }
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
      if (err instanceof VapidEnvConfiguredError) throw new AlertsServiceError("INVALID_INPUT", { field: "vapid" });
      throw err;
    }
    this.currentVapid = this.vapidKeyStore.load();
    const invalidatedSubscriptions = this.options.store.clearAllPushSubscriptions();
    this.pushQueue.onVapidRotated();
    this.sender = this.buildSender(this.currentVapid);
    const rotatedAt = this.now().toISOString();
    this.options.eventBus.publishAlertEvent({ kind: "vapid_rotated", vapidPublicKey: this.currentVapid.publicKey });
    this.options.logger.operation("alerts_vapid_rotated", { invalidatedSubscriptions });
    return { vapidPublicKey: this.currentVapid.publicKey, rotatedAt, invalidatedSubscriptions };
  }

  reportPresence(deviceId: DeviceId | null, input: ReportPresenceInput): ReportPresenceOutput {
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const effectiveDeviceId = deviceId ?? OWNER_HOST_PRESENCE_DEVICE_ID;
    const outcome = this.presenceTracker.reportPresence({
      deviceId: effectiveDeviceId, visible: input.visible,
      ...(input.interactedAt !== undefined ? { interactedAt: input.interactedAt } : {}),
      ...(input.swVersion !== undefined ? { swVersion: input.swVersion } : {}),
      nowMs,
    });
    if (outcome.swVersionChanged && input.swVersion !== undefined) {
      this.options.logger.operation("alerts_presence_sw_version", { deviceId: effectiveDeviceId, swVersion: input.swVersion });
    }
    const state = this.presenceTracker.getSuppressionState(nowMs);
    return { serverTime: nowDate.toISOString(), pushSuppressed: state.pushSuppressed, suppressUntil: state.suppressUntilMs !== null ? new Date(state.suppressUntilMs).toISOString() : null };
  }

  reportOpened(deviceId: DeviceId | null, input: ContractInputs["alerts"]["reportOpened"]): ContractOutputs["alerts"]["reportOpened"] {
    this.options.logger.operation("alert_opened", {
      ...(deviceId !== null ? { deviceId } : {}),
      agentId: input.agentId, route: input.route, swVersion: input.swVersion,
    });
    return { ok: true, recorded: true, serverTime: this.now().toISOString() };
  }

  getDevicePushStatus(deviceId: DeviceId): DevicePushStatus {
    return computeDevicePushStatus(this.options.store.getPushSubscription(deviceId), this.currentVapid.publicKey, this.now().getTime());
  }

  setShouldSuppressPush(fn: (agentId: string, waitingKind: string | null) => boolean): void {
    this.shouldSuppressPushFn = fn;
  }

  async sendWatchdogPush(notice: WatchdogPushRequest): Promise<boolean> {
    if (this.closed) return false;
    const nowMs = this.now().getTime();
    if (this.presenceTracker.getSuppressionState(nowMs).pushSuppressed) return false;
    const category: NotificationCategory = notice.reasonKind === "silent_timeout" ? "stalled" : "specific";
    const statusMs = notice.statusMs ?? null;
    const statusState = notice.statusState ?? null;
    const lastOutputMs = notice.lastOutputMs ?? null;
    if (notice.agentId !== undefined && this.notificationLedger.hasReported({
      terminalId: notice.agentId,
      statusMs,
      audience: "owner",
      category,
      statusState,
      currentLastOutputMs: lastOutputMs,
    })) {
      return true;
    }
    const targets = selectEligibleMobileSubscriptions(this.options.store, this.currentVapid.publicKey);
    if (targets.length === 0) return false;
    const rawName = notice.agentName ?? notice.body;
    const filtered = await this.privacyFilter.filter({ projectName: "", aiName: rawName, locale: this.locale });
    const filteredParentName = notice.parentName !== undefined
      ? (await this.privacyFilter.filter({ projectName: "", aiName: notice.parentName, locale: this.locale })).aiName
      : undefined;
    const body = notice.formatBody !== undefined
      ? notice.formatBody(filtered.aiName, this.locale, filteredParentName)
      : filtered.aiName;
    const agents = this.options.boardService.listAgents({ kind: "owner" }).projects.flatMap((p) => p.agents);
    const unreadCounts = computeAlertUnreadCounts(agents);
    const matchedAgent = notice.agentId !== undefined
      ? agents.find((agent) => agent.terminalId === notice.agentId || agent.id === notice.agentId)
      : undefined;
    const url = matchedAgent !== undefined
      ? buildAlertNavigationUrl({
          agentId: matchedAgent.id,
          focus: notice.statusState === "error" || notice.reasonKind === "terminal_error" || notice.reasonKind === "unexpected_exit"
            ? "error"
            : "waiting",
          questionId: this.questionLookup.findQuestionId(matchedAgent.id),
        })
      : "/";
    const serialized = JSON.stringify({
      title: notice.title,
      body,
      tag: notice.tag,
      url,
      unreadCounts,
    });
    const sender = this.buildSender(this.currentVapid);
    const topic = toWebPushTopic(notice.tag);
    const expiresAtMs = nowMs + DEFAULT_PUSH_EXPIRATION_MS;
    const results = await Promise.allSettled(
      targets.map((target) =>
        sender.deliver({
          deviceId: target.deviceId,
          endpoint: target.endpoint,
          keys: target.keys,
          payload: serialized,
          urgency: "high",
          topic,
          expiresAtMs,
        }),
      ),
    );
    const ok = results.some((result) => result.status === "fulfilled" && result.value.status === "ok");
    if (ok && notice.agentId !== undefined) {
      this.notificationLedger.markReported({
        terminalId: notice.agentId,
        statusMs,
        audience: "owner",
        category,
        statusState,
        reasonKind: notice.reasonKind ?? "unknown",
        reportedAtMs: nowMs,
        lastOutputMsAtReport: lastOutputMs,
      });
    }
    return ok;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeBoard();
    this.unsubscribeRevoke();
    this.ruleEngine.close();
    this.questionLookup.close();
    this.pushQueue.close();
    this.shutdownController.abort();
  }
}

export function createAlertsService(options: AlertsServiceOptions): AlertsService {
  return new AlertsServiceImpl(options);
}
