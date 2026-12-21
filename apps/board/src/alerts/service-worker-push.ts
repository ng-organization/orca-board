import {
  AgentIdSchema,
  AlertSeveritySchema,
  AlertUnreadCountsSchema,
  QuestionIdSchema,
  parseJson,
} from "@orca-board/contract";
import { enShellRecovery, zhCnShellRecovery } from "@orca-board/i18n";
import { z } from "zod";
import {
  buildAlertNavigationUrl,
  parseAlertNavigationUrl,
  type AlertNavigationTarget,
} from "./alert-navigation.ts";
import { syncBoardUnreadBadge, type BadgeHostLike } from "./push-badge.ts";

export interface AlertWindowClientLike {
  readonly url: string;
  focus(): Promise<unknown>;
  postMessage(message: unknown): void;
}

export interface AlertDisplayData {
  readonly url: string;
  readonly agentId: string | null;
  readonly kind: string | null;
  readonly questionId: string | null;
}

export interface AlertDisplayOptions {
  readonly body?: string;
  readonly tag?: string;
  readonly renotify?: boolean;
  readonly data?: AlertDisplayData;
}

export interface ServiceWorkerPushHost {
  readonly origin: string;
  showNotification(title: string, options: AlertDisplayOptions): Promise<void>;
  matchWindowClients(): Promise<readonly AlertWindowClientLike[]>;
  openWindow(url: string): Promise<unknown>;
  setAppBadge?(count: number): Promise<void>;
  clearAppBadge?(): Promise<void>;
}

export interface AlertClickInput {
  readonly data?: unknown;
  readonly close?: () => void;
}

export interface ServiceWorkerPushHandlers {
  handlePush(payloadText: string | null): Promise<void>;
  handleNotificationClick(input: AlertClickInput): Promise<void>;
}

const FALLBACK_ALERT_TITLE = "orca-board";
const FALLBACK_ALERT_TAG = "orca-board:fallback";
const NAVIGATE_ALERT_MESSAGE_TYPE = "orca:navigate-alert";

function formatBilingualFallbackBody(): string {
  const zh = zhCnShellRecovery["shell_recovery.push_fallback_body"];
  const en = enShellRecovery["shell_recovery.push_fallback_body"];
  return `${zh} / ${en}`;
}

const PushPayloadSchema = z.object({
  title: z.string().trim().min(1),
  body: z.string().default(""),
  tag: z.string().trim().min(1),
  url: z.string().optional(),
  kind: AlertSeveritySchema.optional(),
  merged: z.boolean().optional(),
  agentId: AgentIdSchema.nullable().optional(),
  questionId: QuestionIdSchema.nullable().optional(),
  unreadCounts: AlertUnreadCountsSchema.optional(),
});

type ParsedPushPayload = z.infer<typeof PushPayloadSchema>;
type PushPayloadParseOutcome =
  | { readonly ok: true; readonly payload: ParsedPushPayload }
  | { readonly ok: false; readonly reason: string };

function readProp(target: object, key: string): unknown {
  return Reflect.get(target, key);
}

function isObjectRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function hasFunctionProp(target: object, key: string): boolean {
  return typeof readProp(target, key) === "function";
}

function parsePushPayload(payloadText: string | null): PushPayloadParseOutcome {
  if (payloadText === null || payloadText.trim().length === 0) {
    return { ok: false, reason: "empty_payload" };
  }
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

function resolveClickNavigation(
  data: unknown,
  origin: string,
): { readonly safeUrl: string; readonly target: AlertNavigationTarget | null } {
  const rawUrl = isObjectRecord(data) ? readProp(data, "url") : null;
  if (typeof rawUrl !== "string") return { safeUrl: "/", target: null };
  const target = parseAlertNavigationUrl(rawUrl, origin);
  if (target === null) return { safeUrl: "/", target: null };
  return { safeUrl: buildAlertNavigationUrl(target), target };
}

async function handlePushEvent(host: ServiceWorkerPushHost, badgeHost: BadgeHostLike, payloadText: string | null): Promise<void> {
  const parsed = parsePushPayload(payloadText);
  if (!parsed.ok) {
    await host.showNotification(FALLBACK_ALERT_TITLE, {
      body: formatBilingualFallbackBody(), tag: FALLBACK_ALERT_TAG, renotify: true,
      data: { url: "/", agentId: null, kind: null, questionId: null },
    });
    return;
  }
  const { payload } = parsed;
  const displayTask = host.showNotification(payload.title, {
    body: payload.body, tag: payload.tag, renotify: true,
    data: {
      url: sanitizeAlertUrl(payload.url, host.origin),
      agentId: payload.agentId ?? null, kind: payload.kind ?? null, questionId: payload.questionId ?? null,
    },
  });
  if (payload.unreadCounts !== undefined) {
    await Promise.all([displayTask, syncBoardUnreadBadge(payload.unreadCounts.total, badgeHost)]);
    return;
  }
  await displayTask;
}

type ClientActionOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

async function tryFocusWindowClient(
  client: AlertWindowClientLike,
): Promise<ClientActionOutcome> {
  try {
    await client.focus();
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function tryPostNavigationMessage(
  client: AlertWindowClientLike,
  safeUrl: string,
  target: AlertNavigationTarget,
): ClientActionOutcome {
  try {
    client.postMessage({
      type: NAVIGATE_ALERT_MESSAGE_TYPE,
      url: safeUrl,
      agentId: target.agentId,
      focus: target.focus,
      questionId: target.questionId,
    });
    return { ok: true };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

async function handleClickEvent(
  host: ServiceWorkerPushHost,
  input: AlertClickInput,
): Promise<void> {
  if (typeof input.close === "function") input.close();
  const { safeUrl, target } = resolveClickNavigation(input.data, host.origin);
  const windowClients = await host.matchWindowClients();
  const sameOriginClient = windowClients.find((client) =>
    isSameOriginClientUrl(client.url, host.origin),
  );
  if (sameOriginClient !== undefined) {
    const focusOutcome = await tryFocusWindowClient(sameOriginClient);
    if (target !== null) {
      tryPostNavigationMessage(sameOriginClient, safeUrl, target);
    }
    if (!focusOutcome.ok) {
      await host.openWindow(safeUrl);
    }
    return;
  }
  await host.openWindow(safeUrl);
}

export function createServiceWorkerPushHandlers(
  host: ServiceWorkerPushHost,
): ServiceWorkerPushHandlers {
  const badgeHost = buildBadgeHost(host);
  return {
    handlePush: (payloadText) => handlePushEvent(host, badgeHost, payloadText),
    handleNotificationClick: (input) => handleClickEvent(host, input),
  };
}

interface ExtendableEventLike { waitUntil(promise: Promise<unknown>): void }
interface PushEventLike extends ExtendableEventLike { readonly data?: { text(): string } | null }
interface AlertClickEventLike extends ExtendableEventLike {
  readonly notification?: { readonly data?: unknown; close?(): void };
}
interface PushScopeLike {
  readonly location: { readonly origin: string };
  readonly registration: { showNotification(title: string, options: AlertDisplayOptions): Promise<void> };
  readonly clients: {
    matchAll(options: { readonly type: "window"; readonly includeUncontrolled: boolean }): Promise<readonly AlertWindowClientLike[]>;
    openWindow(url: string): Promise<unknown>;
  };
  readonly navigator?: object;
  addEventListener(type: "push", listener: (event: PushEventLike) => void): void;
  addEventListener(type: "notificationclick", listener: (event: AlertClickEventLike) => void): void;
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
  const baseHost: {
    readonly origin: string;
    showNotification: ServiceWorkerPushHost["showNotification"];
    matchWindowClients: ServiceWorkerPushHost["matchWindowClients"];
    openWindow: ServiceWorkerPushHost["openWindow"];
    setAppBadge?: (count: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  } = {
    origin: scope.location.origin,
    showNotification: (title, options) => scope.registration.showNotification(title, options),
    matchWindowClients: () => scope.clients.matchAll({ type: "window", includeUncontrolled: true }),
    openWindow: (url) => scope.clients.openWindow(url),
  };
  const nav = scope.navigator;
  if (isObjectRecord(nav)) {
    const rawSet = readProp(nav, "setAppBadge");
    if (typeof rawSet === "function") {
      baseHost.setAppBadge = (count: number) =>
        Promise.resolve(Reflect.apply(rawSet, nav, [count])).then(() => undefined);
    }
    const rawClear = readProp(nav, "clearAppBadge");
    if (typeof rawClear === "function") {
      baseHost.clearAppBadge = () =>
        Promise.resolve(Reflect.apply(rawClear, nav, [])).then(() => undefined);
    }
  }
  return baseHost;
}

export function attachServiceWorkerPushListeners(scope: object): void {
  if (!isPushScope(scope)) return;
  const handlers = createServiceWorkerPushHandlers(buildScopePushHost(scope));
  scope.addEventListener("push", (event) => {
    if (typeof event.waitUntil !== "function") return;
    event.waitUntil(handlers.handlePush(readPushPayloadText(event)));
  });
  scope.addEventListener("notificationclick", (event) => {
    if (typeof event.waitUntil !== "function") return;
    const item = event.notification;
    const clickInput: AlertClickInput =
      item === undefined
        ? {}
        : {
            data: item.data,
            ...(typeof item.close === "function" ? { close: () => { item.close?.(); } } : {}),
          };
    event.waitUntil(handlers.handleNotificationClick(clickInput));
  });
}
