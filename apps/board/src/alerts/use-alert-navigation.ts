import {
  ALERT_NAVIGATION_PARAMS, AgentIdSchema, AlertSeveritySchema, QuestionIdSchema,
  parseAlertNavigationUrl, type AlertNavigationTarget, type ContractInputs,
} from "@orca-board/contract";
import { useCallback, useEffect, useRef } from "react";
import { z } from "zod";
import type { LocationHistoryLike } from "../pairing/shell/auth.ts";
import {
  isDocumentHidden, subscribeDocumentVisibility, subscribeForegroundReturn,
} from "../shared/api/foreground-wake.ts";
import { reportBackgroundFailure } from "../shared/errors/report-background-failure.ts";
import {
  ALERT_OVERVIEW_QUERY_PARAM, clearPendingAlertClick, consumePendingAlertClick, isOverviewAlertSearch,
} from "./service-worker-alert-cache.ts";

export type AlertNavigationRoute = ContractInputs["alerts"]["reportOpened"]["route"];

const PICKUP_RETRY_DELAYS_MS = [0, 50, 150, 350, 750, 1_200] as const;

const NavigateAlertMessageSchema = z.object({
  type: z.literal("orca:navigate-alert"),
  url: z.string().optional(),
  agentId: AgentIdSchema,
  focus: AlertSeveritySchema,
  questionId: QuestionIdSchema.nullable().optional(),
  clickId: z.string().min(1).optional(),
});

function reportPickupFailure(err: unknown): void {
  reportBackgroundFailure("alert_click_pickup", err, "cache_error");
}

function reportClearFailure(err: unknown): void {
  reportBackgroundFailure("alert_click_clear", err, "cache_error");
}

function resolveNavigationOrigin(fallbackBaseUrl: string): string {
  if (typeof window !== "undefined" && window.location.origin.startsWith("http")) {
    return window.location.origin;
  }
  return fallbackBaseUrl;
}

export function readInitialAlertNavigationTarget(
  locationTarget: LocationHistoryLike | undefined,
  fallbackBaseUrl: string,
): AlertNavigationTarget | null {
  if (locationTarget === undefined) return null;
  const rawPath = `${locationTarget.location.pathname}${locationTarget.location.search}`;
  return parseAlertNavigationUrl(rawPath, resolveNavigationOrigin(fallbackBaseUrl));
}

export function readInitialOverviewAlertLanding(
  locationTarget: LocationHistoryLike | undefined,
): boolean {
  if (locationTarget === undefined) return false;
  return isOverviewAlertSearch(locationTarget.location.search);
}

function stripAlertQueryParams(locationTarget: LocationHistoryLike): void {
  const params = new URLSearchParams(locationTarget.location.search);
  let changed = false;
  for (const key of [...Object.values(ALERT_NAVIGATION_PARAMS), ALERT_OVERVIEW_QUERY_PARAM]) {
    if (params.has(key)) { params.delete(key); changed = true; }
  }
  if (!changed) return;
  const nextSearch = params.toString();
  const nextUrl = `${locationTarget.location.pathname}${nextSearch.length > 0 ? `?${nextSearch}` : ""}${locationTarget.location.hash}`;
  locationTarget.history.replaceState(null, "", nextUrl);
}

interface MessageEventTargetLike {
  addEventListener(type: "message", listener: (event: Event) => void): void;
  removeEventListener(type: "message", listener: (event: Event) => void): void;
}

function isMessageEventTarget(value: unknown): value is MessageEventTargetLike {
  return (
    typeof value === "object" && value !== null &&
    typeof Reflect.get(value, "addEventListener") === "function" &&
    typeof Reflect.get(value, "removeEventListener") === "function"
  );
}

function resolveServiceWorkerMessageTarget(): MessageEventTargetLike | null {
  if (typeof navigator === "undefined") return null;
  const sw: unknown = Reflect.get(navigator, "serviceWorker");
  return isMessageEventTarget(sw) ? sw : null;
}

interface QueuedAlertDelivery {
  readonly target: AlertNavigationTarget;
  readonly route: AlertNavigationRoute;
}

function attachForegroundPickupLoop(params: {
  readonly origin: string;
  readonly consumedClickIds: Set<string>;
  readonly deliverTarget: (target: AlertNavigationTarget, route: AlertNavigationRoute) => void;
}): () => void {
  const controller = new AbortController();
  let wakeToken = 0;
  let timers: ReturnType<typeof globalThis.setTimeout>[] = [];

  const clearRetryTimers = (): void => {
    for (const timerId of timers) globalThis.clearTimeout(timerId);
    timers = [];
  };
  const isAborted = (): boolean => controller.signal.aborted;

  const runPickupAttempt = async (tokenAtStart: number): Promise<void> => {
    if (isAborted() || tokenAtStart !== wakeToken || isDocumentHidden()) return;
    const record = await consumePendingAlertClick(globalThis.caches, params.origin);
    if (record === null) return;
    clearRetryTimers();
    if (params.consumedClickIds.has(record.clickId)) return;
    params.consumedClickIds.add(record.clickId);
    if (!isAborted()) params.deliverTarget(record.target, "pickup");
  };

  const startWakeRetries = (): void => {
    wakeToken += 1;
    clearRetryTimers();
    const currentToken = wakeToken;
    for (const delayMs of PICKUP_RETRY_DELAYS_MS) {
      if (delayMs === 0) runPickupAttempt(currentToken).catch(reportPickupFailure);
      else timers.push(globalThis.setTimeout(() => { runPickupAttempt(currentToken).catch(reportPickupFailure); }, delayMs));
    }
  };

  const unsubForeground = subscribeForegroundReturn(startWakeRetries);
  const unsubVisibility = subscribeDocumentVisibility((hidden) => {
    if (hidden) { wakeToken += 1; clearRetryTimers(); }
  });

  return () => {
    controller.abort();
    wakeToken += 1;
    clearRetryTimers();
    unsubForeground();
    unsubVisibility();
  };
}

function useForegroundAlertPickupEffect(params: {
  readonly isAuthenticated: boolean;
  readonly apiBaseUrl: string;
  readonly consumedClickIdsRef: { readonly current: Set<string> };
  readonly deliverTarget: (target: AlertNavigationTarget, route: AlertNavigationRoute) => void;
}): void {
  const { isAuthenticated, apiBaseUrl, consumedClickIdsRef, deliverTarget } = params;
  useEffect(() => {
    if (!isAuthenticated) return;
    return attachForegroundPickupLoop({
      origin: resolveNavigationOrigin(apiBaseUrl),
      consumedClickIds: consumedClickIdsRef.current,
      deliverTarget,
    });
  }, [apiBaseUrl, consumedClickIdsRef, deliverTarget, isAuthenticated]);
}

function useInitialAlertPickupEffect(params: {
  readonly isAuthenticated: boolean;
  readonly hasSnapshot: boolean;
  readonly hasInitialTarget: boolean;
  readonly apiBaseUrl: string;
  readonly hasRunInitialPickupRef: { current: boolean };
  readonly consumedClickIdsRef: { readonly current: Set<string> };
  readonly deliverTarget: (target: AlertNavigationTarget, route: AlertNavigationRoute) => void;
  readonly onInitialPickupSettled?: (() => void) | undefined;
}): void {
  const {
    isAuthenticated, hasSnapshot, hasInitialTarget, apiBaseUrl,
    hasRunInitialPickupRef, consumedClickIdsRef, deliverTarget, onInitialPickupSettled,
  } = params;
  useEffect(() => {
    if (!isAuthenticated || !hasSnapshot || hasInitialTarget || hasRunInitialPickupRef.current) return undefined;
    if (isDocumentHidden() || typeof globalThis.caches === "undefined") {
      onInitialPickupSettled?.();
      return undefined;
    }
    hasRunInitialPickupRef.current = true;
    let cancelled = false;
    consumePendingAlertClick(globalThis.caches, resolveNavigationOrigin(apiBaseUrl))
      .then((record) => {
        if (cancelled || isDocumentHidden()) return;
        if (record !== null && !consumedClickIdsRef.current.has(record.clickId)) {
          consumedClickIdsRef.current.add(record.clickId);
          deliverTarget(record.target, "pickup");
        }
      })
      .catch(reportPickupFailure)
      .finally(() => {
        if (!cancelled) onInitialPickupSettled?.();
      });
    return () => { cancelled = true; };
  }, [apiBaseUrl, consumedClickIdsRef, deliverTarget, hasInitialTarget, hasRunInitialPickupRef, hasSnapshot, isAuthenticated, onInitialPickupSettled]);
}

function useServiceWorkerAlertMessageEffect(params: {
  readonly apiBaseUrl: string;
  readonly authInvalidatedRef: { readonly current: boolean };
  readonly consumedClickIdsRef: { readonly current: Set<string> };
  readonly deliverTarget: (target: AlertNavigationTarget, route: AlertNavigationRoute) => void;
}): void {
  const { apiBaseUrl, authInvalidatedRef, consumedClickIdsRef, deliverTarget } = params;
  useEffect(() => {
    const swTarget = resolveServiceWorkerMessageTarget();
    if (swTarget === null) return;
    const origin = resolveNavigationOrigin(apiBaseUrl);
    const handleMessage = (event: Event): void => {
      const parsed = NavigateAlertMessageSchema.safeParse(Reflect.get(event, "data"));
      if (!parsed.success) return;
      const { clickId } = parsed.data;
      if (clickId !== undefined) {
        if (consumedClickIdsRef.current.has(clickId)) return;
        consumedClickIdsRef.current.add(clickId);
      }
      clearPendingAlertClick(globalThis.caches, origin).catch(reportClearFailure);
      if (authInvalidatedRef.current) return;
      deliverTarget(
        { agentId: parsed.data.agentId, focus: parsed.data.focus, questionId: parsed.data.questionId ?? null },
        "message",
      );
    };
    swTarget.addEventListener("message", handleMessage);
    return () => { swTarget.removeEventListener("message", handleMessage); };
  }, [apiBaseUrl, authInvalidatedRef, consumedClickIdsRef, deliverTarget]);
}

function useAuthLossCleanupEffect(params: {
  readonly isAuthenticated: boolean;
  readonly apiBaseUrl: string;
  readonly wasAuthenticatedRef: { current: boolean };
  readonly authInvalidatedRef: { current: boolean };
  readonly hasRunInitialPickupRef: { current: boolean };
  readonly queuedRef: { readonly current: QueuedAlertDelivery[] };
}): void {
  const {
    isAuthenticated, apiBaseUrl, wasAuthenticatedRef, authInvalidatedRef, hasRunInitialPickupRef, queuedRef,
  } = params;
  useEffect(() => {
    if (isAuthenticated) {
      wasAuthenticatedRef.current = true;
      authInvalidatedRef.current = false;
      return;
    }
    if (!wasAuthenticatedRef.current) return;
    wasAuthenticatedRef.current = false;
    authInvalidatedRef.current = true;
    hasRunInitialPickupRef.current = false;
    queuedRef.current.splice(0);
    clearPendingAlertClick(globalThis.caches, resolveNavigationOrigin(apiBaseUrl)).catch(reportClearFailure);
  }, [apiBaseUrl, authInvalidatedRef, hasRunInitialPickupRef, isAuthenticated, queuedRef, wasAuthenticatedRef]);
}

export function useAlertNavigationEffects(params: {
  readonly isAuthenticated: boolean;
  readonly hasSnapshot: boolean;
  readonly initialTarget: AlertNavigationTarget | null;
  readonly initialOverviewLanding?: boolean;
  readonly locationTarget: LocationHistoryLike | undefined;
  readonly apiBaseUrl: string;
  readonly onNavigateTarget: (target: AlertNavigationTarget, route: AlertNavigationRoute) => void;
  readonly onOverviewAlertLanding?: (() => void) | undefined;
  readonly onInitialPickupSettled?: (() => void) | undefined;
}): void {
  const consumedInitialRef = useRef<boolean>(false);
  const consumedOverviewRef = useRef<boolean>(false);
  const hasRunInitialPickupRef = useRef<boolean>(false);
  const wasAuthenticatedRef = useRef<boolean>(params.isAuthenticated);
  const authInvalidatedRef = useRef<boolean>(false);
  const consumedClickIdsRef = useRef<Set<string>>(new Set());
  const queuedRef = useRef<QueuedAlertDelivery[]>([]);
  const navigateRef = useRef(params.onNavigateTarget);
  const overviewRef = useRef(params.onOverviewAlertLanding);
  const isReady = params.isAuthenticated && params.hasSnapshot;
  const readyRef = useRef<boolean>(isReady);

  useEffect(() => {
    navigateRef.current = params.onNavigateTarget;
    overviewRef.current = params.onOverviewAlertLanding;
    readyRef.current = isReady;
  });

  const deliverTarget = useCallback((target: AlertNavigationTarget, route: AlertNavigationRoute): void => {
    if (readyRef.current) navigateRef.current(target, route);
    else queuedRef.current.push({ target, route });
  }, []);

  const {
    isAuthenticated, hasSnapshot, initialTarget, initialOverviewLanding = false,
    locationTarget, apiBaseUrl, onInitialPickupSettled,
  } = params;
  useAuthLossCleanupEffect({
    isAuthenticated, apiBaseUrl, wasAuthenticatedRef, authInvalidatedRef, hasRunInitialPickupRef, queuedRef,
  });

  useEffect(() => {
    if (!isAuthenticated || !hasSnapshot) return;
    if (initialTarget !== null && !consumedInitialRef.current) {
      consumedInitialRef.current = true;
      hasRunInitialPickupRef.current = true;
      clearPendingAlertClick(globalThis.caches, resolveNavigationOrigin(apiBaseUrl)).catch(reportClearFailure);
      navigateRef.current(initialTarget, "url");
      if (locationTarget !== undefined) stripAlertQueryParams(locationTarget);
    } else if (initialOverviewLanding && !consumedOverviewRef.current) {
      consumedOverviewRef.current = true;
      hasRunInitialPickupRef.current = true;
      clearPendingAlertClick(globalThis.caches, resolveNavigationOrigin(apiBaseUrl)).catch(reportClearFailure);
      overviewRef.current?.();
      if (locationTarget !== undefined) stripAlertQueryParams(locationTarget);
    }
    for (const queued of queuedRef.current.splice(0)) navigateRef.current(queued.target, queued.route);
  }, [apiBaseUrl, hasSnapshot, initialOverviewLanding, initialTarget, isAuthenticated, locationTarget]);

  useServiceWorkerAlertMessageEffect({ apiBaseUrl, authInvalidatedRef, consumedClickIdsRef, deliverTarget });
  useInitialAlertPickupEffect({
    isAuthenticated, hasSnapshot, hasInitialTarget: initialTarget !== null || initialOverviewLanding,
    apiBaseUrl, hasRunInitialPickupRef, consumedClickIdsRef, deliverTarget, onInitialPickupSettled,
  });
  useForegroundAlertPickupEffect({ isAuthenticated, apiBaseUrl, consumedClickIdsRef, deliverTarget });
}
