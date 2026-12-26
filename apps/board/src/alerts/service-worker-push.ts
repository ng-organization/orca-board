import {
  AgentIdSchema, AlertSeveritySchema, AlertUnreadCountsSchema, QuestionIdSchema,
  buildAlertNavigationUrl, parseAlertNavigationUrl, parseJson, type AlertNavigationTarget,
} from "@orca-board/contract";
import { enShellRecovery, zhCnShellRecovery } from "@orca-board/i18n";
import { z } from "zod";
import { createSwDraftHandoffVault, handleSwDraftMessage } from "../conversation/delivery/sw-draft-handoff.ts";
import { syncBoardUnreadBadge, type BadgeHostLike } from "./push-badge.ts";
import {
  BOARD_SERVICE_WORKER_VERSION, SwClientControlMessageSchema, buildNavigateOption,
  buildOverviewAlertNavigateUrl, buildSwVersionReplyMessage, createAlertClickId, createSwStateWriteQueue, readSwAlertFlags,
  writePendingAlertClick, writeSwStandaloneFlag, writeSwUnsentDraftFlag,
  type SwClientControlMessage, type SwStateWriteQueue,
} from "./service-worker-alert-cache.ts";

export interface AlertWindowClientLike { readonly url: string; focus(): Promise<unknown>; postMessage(message: unknown): void }
export interface AlertDisplayData { readonly url: string; readonly agentId: string | null; readonly kind: string | null; readonly questionId: string | null }
export interface AlertDisplayOptions { readonly body?: string; readonly tag?: string; readonly renotify?: boolean; readonly navigate?: string; readonly data?: AlertDisplayData }
export interface AlertClickInput { readonly data?: unknown; readonly close?: () => void }
export interface ServiceWorkerPushHandlers { handlePush(payloadText: string | null): Promise<void>; handleNotificationClick(input: AlertClickInput): Promise<void> }
export interface ServiceWorkerPushHost {
  readonly origin: string;
  readonly caches?: CacheStorage;
  showNotification(title: string, options: AlertDisplayOptions): Promise<void>;
  matchWindowClients(): Promise<readonly AlertWindowClientLike[]>;
  openWindow(url: string): Promise<unknown>;
  setAppBadge?(count: number): Promise<void>;
  clearAppBadge?(): Promise<void>;
}

const FALLBACK_ALERT_TITLE = "orca-board";
const FALLBACK_ALERT_TAG = "orca-board:fallback";
const NAVIGATE_ALERT_MESSAGE_TYPE = "orca:navigate-alert";

function formatBilingualFallbackBody(): string {
  return `${zhCnShellRecovery["shell_recovery.push_fallback_body"]} / ${enShellRecovery["shell_recovery.push_fallback_body"]}`;
}

const PushPayloadSchema = z.object({
  title: z.string().trim().min(1), body: z.string().default(""), tag: z.string().trim().min(1),
  url: z.string().optional(), kind: AlertSeveritySchema.optional(), merged: z.boolean().optional(),
  agentId: AgentIdSchema.nullable().optional(), questionId: QuestionIdSchema.nullable().optional(),
  unreadCounts: AlertUnreadCountsSchema.optional(),
});

type ParsedPushPayload = z.infer<typeof PushPayloadSchema>;
type PushPayloadParseOutcome = { readonly ok: true; readonly payload: ParsedPushPayload } | { readonly ok: false; readonly reason: string };
type ClientActionOutcome = { readonly ok: true } | { readonly ok: false; readonly reason: string };

const readProp = (target: object, key: string): unknown => Reflect.get(target, key);
const isObjectRecord = (value: unknown): value is object => typeof value === "object" && value !== null;
const hasFunctionProp = (target: object, key: string): boolean => typeof readProp(target, key) === "function";
const isCacheStorageLike = (value: unknown): value is CacheStorage => isObjectRecord(value) && hasFunctionProp(value, "open");

function parsePushPayload(payloadText: string | null): PushPayloadParseOutcome {
  if (payloadText === null || payloadText.trim().length === 0) return { ok: false, reason: "empty_payload" };
  try {
    return { ok: true, payload: parseJson(payloadText, PushPayloadSchema) };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function sanitizeAlertUrl(rawUrl: string | undefined, origin: string): string {
  if (rawUrl === undefined) return "/";
  const target = parseAlertNavigationUrl(rawUrl, origin);
  return target !== null ? buildAlertNavigationUrl(target) : "/";
}

function buildBadgeHost(host: ServiceWorkerPushHost): BadgeHostLike {
  return {
    ...(host.setAppBadge !== undefined ? { setAppBadge: (count: number) => host.setAppBadge?.(count) ?? Promise.resolve() } : {}),
    ...(host.clearAppBadge !== undefined ? { clearAppBadge: () => host.clearAppBadge?.() ?? Promise.resolve() } : {}),
  };
}

function isSameOriginClientUrl(clientUrl: string, origin: string): boolean {
  try {
    return new URL(clientUrl).origin === new URL(origin).origin;
  } catch (err: unknown) {
    if (err instanceof TypeError) return false;
    throw err;
  }
}

function resolveClickNavigation(data: unknown, origin: string): { readonly safeUrl: string; readonly target: AlertNavigationTarget | null } {
  const rawUrl = isObjectRecord(data) ? readProp(data, "url") : null;
  if (typeof rawUrl !== "string") return { safeUrl: "/", target: null };
  const target = parseAlertNavigationUrl(rawUrl, origin);
  return target === null ? { safeUrl: "/", target: null } : { safeUrl: buildAlertNavigationUrl(target), target };
}

async function handlePushEvent(
  host: ServiceWorkerPushHost, badgeHost: BadgeHostLike, writeQueue: SwStateWriteQueue, payloadText: string | null,
): Promise<void> {
  await writeQueue.flush();
  const flags = await readSwAlertFlags(host.caches, host.origin);
  const parsed = parsePushPayload(payloadText);
  if (!parsed.ok) {
    await host.showNotification(FALLBACK_ALERT_TITLE, {
      body: formatBilingualFallbackBody(), tag: FALLBACK_ALERT_TAG, renotify: true,
      ...buildNavigateOption("/", host.origin, flags),
      data: { url: "/", agentId: null, kind: null, questionId: null },
    });
    return;
  }
  const { payload } = parsed;
  const safeUrl = sanitizeAlertUrl(payload.url, host.origin);
  const navigateUrl = payload.merged === true && safeUrl === "/" ? buildOverviewAlertNavigateUrl() : safeUrl;
  const displayTask = host.showNotification(payload.title, {
    body: payload.body, tag: payload.tag, renotify: true, ...buildNavigateOption(navigateUrl, host.origin, flags),
    data: { url: safeUrl, agentId: payload.agentId ?? null, kind: payload.kind ?? null, questionId: payload.questionId ?? null },
  });
  if (payload.unreadCounts !== undefined) {
    await Promise.all([displayTask, syncBoardUnreadBadge(payload.unreadCounts.total, badgeHost)]);
    return;
  }
  await displayTask;
}

async function tryFocusWindowClient(client: AlertWindowClientLike): Promise<ClientActionOutcome> {
  try {
    await client.focus();
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function tryPostNavigationMessage(
  client: AlertWindowClientLike, safeUrl: string, target: AlertNavigationTarget, clickId: string,
): ClientActionOutcome {
  try {
    client.postMessage({
      type: NAVIGATE_ALERT_MESSAGE_TYPE, url: safeUrl,
      agentId: target.agentId, focus: target.focus, questionId: target.questionId, clickId,
    });
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

async function handleClickEvent(host: ServiceWorkerPushHost, input: AlertClickInput): Promise<void> {
  if (typeof input.close === "function") input.close();
  const { safeUrl, target } = resolveClickNavigation(input.data, host.origin);
  const clickId = target !== null ? createAlertClickId() : null;
  if (target !== null && clickId !== null) {
    await writePendingAlertClick({ caches: host.caches, origin: host.origin, clickId, safeUrl, target, clickedAtMs: Date.now() });
  }
  const windowClients = await host.matchWindowClients();
  const sameOriginClient = windowClients.find((client) => isSameOriginClientUrl(client.url, host.origin));
  if (sameOriginClient !== undefined) {
    const focusOutcome = await tryFocusWindowClient(sameOriginClient);
    if (target !== null && clickId !== null) tryPostNavigationMessage(sameOriginClient, safeUrl, target, clickId);
    if (!focusOutcome.ok) await host.openWindow(safeUrl);
    return;
  }
  await host.openWindow(safeUrl);
}

function createPushHandlersWithQueue(host: ServiceWorkerPushHost, writeQueue: SwStateWriteQueue): ServiceWorkerPushHandlers {
  const badgeHost = buildBadgeHost(host);
  return {
    handlePush: (payloadText) => handlePushEvent(host, badgeHost, writeQueue, payloadText),
    handleNotificationClick: (input) => handleClickEvent(host, input),
  };
}

export function createServiceWorkerPushHandlers(host: ServiceWorkerPushHost): ServiceWorkerPushHandlers {
  return createPushHandlersWithQueue(host, createSwStateWriteQueue());
}

interface ExtendableEventLike { waitUntil(promise: Promise<unknown>): void }
interface PushEventLike extends ExtendableEventLike { readonly data?: { text(): string } | null }
interface AlertClickEventLike extends ExtendableEventLike { readonly notification?: { readonly data?: unknown; close?(): void } }
interface SwMessageEventLike { readonly data?: unknown; readonly ports?: readonly unknown[]; readonly source?: unknown; waitUntil?(promise: Promise<unknown>): void }
interface PushScopeLike {
  readonly location: { readonly origin: string };
  readonly caches?: unknown;
  readonly registration: { showNotification(title: string, options: AlertDisplayOptions): Promise<void> };
  readonly clients: {
    matchAll(options: { readonly type: "window"; readonly includeUncontrolled: boolean }): Promise<readonly AlertWindowClientLike[]>;
    openWindow(url: string): Promise<unknown>;
  };
  readonly navigator?: object;
  addEventListener(type: "push", listener: (event: PushEventLike) => void): void;
  addEventListener(type: "notificationclick", listener: (event: AlertClickEventLike) => void): void;
  addEventListener(type: "message", listener: (event: SwMessageEventLike) => void): void;
}

function isPushScope(scope: object): scope is PushScopeLike {
  if (!hasFunctionProp(scope, "addEventListener")) return false;
  const loc = readProp(scope, "location");
  const reg = readProp(scope, "registration");
  const clients = readProp(scope, "clients");
  if (!isObjectRecord(loc) || typeof readProp(loc, "origin") !== "string") return false;
  if (!isObjectRecord(reg) || !hasFunctionProp(reg, "showNotification")) return false;
  return isObjectRecord(clients) && hasFunctionProp(clients, "matchAll") && hasFunctionProp(clients, "openWindow");
}

function readPushPayloadText(event: PushEventLike): string | null {
  const data = event.data;
  if (data === null || data === undefined || typeof data.text !== "function") return null;
  try {
    return data.text();
  } catch (err: unknown) {
    if (err instanceof Error) return null;
    throw err;
  }
}

function buildScopePushHost(scope: PushScopeLike): ServiceWorkerPushHost {
  const rawCaches = readProp(scope, "caches");
  const baseHost: {
    readonly origin: string; readonly caches?: CacheStorage;
    showNotification: ServiceWorkerPushHost["showNotification"];
    matchWindowClients: ServiceWorkerPushHost["matchWindowClients"];
    openWindow: ServiceWorkerPushHost["openWindow"];
    setAppBadge?: (count: number) => Promise<void>; clearAppBadge?: () => Promise<void>;
  } = {
    origin: scope.location.origin,
    ...(isCacheStorageLike(rawCaches) ? { caches: rawCaches } : {}),
    showNotification: (title, options) => scope.registration.showNotification(title, options),
    matchWindowClients: () => scope.clients.matchAll({ type: "window", includeUncontrolled: true }),
    openWindow: (url) => scope.clients.openWindow(url),
  };
  const nav = scope.navigator;
  if (isObjectRecord(nav)) {
    const rawSet = readProp(nav, "setAppBadge");
    if (typeof rawSet === "function") {
      baseHost.setAppBadge = (count: number) => Promise.resolve(Reflect.apply(rawSet, nav, [count])).then(() => undefined);
    }
    const rawClear = readProp(nav, "clearAppBadge");
    if (typeof rawClear === "function") {
      baseHost.clearAppBadge = () => Promise.resolve(Reflect.apply(rawClear, nav, [])).then(() => undefined);
    }
  }
  return baseHost;
}

function replySwVersionToEvent(event: SwMessageEventLike): void {
  const reply = buildSwVersionReplyMessage(BOARD_SERVICE_WORKER_VERSION);
  const firstPort: unknown = event.ports !== undefined ? event.ports[0] : undefined;
  if (isObjectRecord(firstPort) && hasFunctionProp(firstPort, "postMessage")) {
    const postPort = readProp(firstPort, "postMessage");
    if (typeof postPort === "function") {
      Reflect.apply(postPort, firstPort, [reply]);
      return;
    }
  }
  const src = event.source;
  if (isObjectRecord(src) && hasFunctionProp(src, "postMessage")) {
    const postSrc = readProp(src, "postMessage");
    if (typeof postSrc === "function") Reflect.apply(postSrc, src, [reply]);
  }
}

function handleClientControlMessage(
  host: ServiceWorkerPushHost, writeQueue: SwStateWriteQueue, event: SwMessageEventLike, msg: SwClientControlMessage,
): void {
  if (msg.type === "orca:get-sw-version") {
    replySwVersionToEvent(event);
    return;
  }
  const writeTask = msg.type === "orca:standalone-mode"
    ? writeQueue.enqueue(() => writeSwStandaloneFlag(host.caches, host.origin, msg.standalone))
    : writeQueue.enqueue(() => writeSwUnsentDraftFlag(host.caches, host.origin, msg.hasUnsentDraft));
  if (typeof event.waitUntil === "function") event.waitUntil(writeTask);
}

export function attachServiceWorkerPushListeners(scope: object): void {
  if (!isPushScope(scope)) return;
  const host = buildScopePushHost(scope);
  const writeQueue = createSwStateWriteQueue();
  const draftVault = createSwDraftHandoffVault();
  const handlers = createPushHandlersWithQueue(host, writeQueue);
  scope.addEventListener("push", (event) => {
    if (typeof event.waitUntil === "function") event.waitUntil(handlers.handlePush(readPushPayloadText(event)));
  });
  scope.addEventListener("notificationclick", (event) => {
    if (typeof event.waitUntil !== "function") return;
    const item = event.notification;
    const clickInput: AlertClickInput = item === undefined
      ? {}
      : { data: item.data, ...(typeof item.close === "function" ? { close: () => { item.close?.(); } } : {}) };
    event.waitUntil(handlers.handleNotificationClick(clickInput));
  });
  scope.addEventListener("message", (event) => {
    if (handleSwDraftMessage(draftVault, host.origin, event)) return;
    const parsed = SwClientControlMessageSchema.safeParse(event.data);
    if (parsed.success) handleClientControlMessage(host, writeQueue, event, parsed.data);
  });
}
