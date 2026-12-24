import {
  SubscribePushOutputSchema,
  type DeviceId,
  type PushClientKind,
  type SubscribePushInput,
} from "@orca-board/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BoardStore } from "../agents/state/board-store.ts";
import type { VapidRotationNotice } from "../agents/state/board-store-projection.ts";
import type { PairingDeviceEnvironment } from "../pairing/exchange/device-environment.ts";
import type { BoardApiClientBundle } from "../shared/api/api-client.ts";
import { subscribeForegroundReturn } from "../shared/api/foreground-wake.ts";
import { createPresenceReporter } from "./presence-reporter.ts";
import { syncBoardUnreadBadge, type BadgeHostLike } from "./push-badge.ts";
import {
  reconcilePushSubscription,
  requestPushPermissionAndSubscribe,
  type PushPermissionState,
} from "./push-subscription.ts";
import {
  observeServiceWorkerVersion,
  readInitialServiceWorkerVersion,
} from "./service-worker-bridge.ts";

export interface BoardPushController {
  readonly showEnablePushPrompt: boolean;
  readonly showDeniedPushHint: boolean;
  readonly canReenableOnThisDevice: (deviceId: DeviceId) => boolean;
  readonly requestPushPermission: (dismissDeviceId?: DeviceId) => void;
}

export interface UseBoardPushControllerParams {
  readonly token: string | null;
  readonly hasSnapshot: boolean;
  readonly unhandledAgentCount: number;
  readonly latestVapidRotation: VapidRotationNotice | null;
  readonly deviceEnvironment: PairingDeviceEnvironment;
  readonly apiBundle: BoardApiClientBundle;
  readonly boardStore: BoardStore;
}

function isObjectRecord(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function resolvePushClientKind(env: PairingDeviceEnvironment): PushClientKind {
  if (
    env.deviceKind === "iphone" ||
    env.deviceKind === "ipad" ||
    env.deviceKind === "android"
  ) {
    return "mobile";
  }
  return "desktop";
}

function parsePermissionState(raw: unknown): PushPermissionState | null {
  if (raw === "granted" || raw === "denied" || raw === "default") return raw;
  return null;
}

function readBrowserPermission(): PushPermissionState | null {
  if (typeof Notification === "undefined") return null;
  return parsePermissionState(Notification.permission);
}

function invokeBrowserRequestPermissionSync(
  onError: (reason: string) => void,
): Promise<PushPermissionState> {
  if (typeof Notification === "undefined") {
    return Promise.resolve("denied");
  }
  if (typeof Notification.requestPermission !== "function") {
    return Promise.resolve(readBrowserPermission() ?? "denied");
  }
  return Promise.resolve(Notification.requestPermission()).then(
    (result) => parsePermissionState(result) ?? readBrowserPermission() ?? "denied",
    (err: unknown) => {
      onError(err instanceof Error ? err.message : String(err));
      return readBrowserPermission() ?? "denied";
    },
  );
}

function hasBrowserPushApis(): boolean {
  if (readBrowserPermission() === null) return false;
  if (typeof navigator === "undefined") return false;
  const sw: unknown = Reflect.get(navigator, "serviceWorker");
  return isObjectRecord(sw);
}

function isPushManagerLike(value: unknown): value is PushManager {
  return (
    isObjectRecord(value) &&
    typeof Reflect.get(value, "getSubscription") === "function" &&
    typeof Reflect.get(value, "subscribe") === "function"
  );
}

const SW_READY_TIMEOUT_MS = 3_000;

function extractPushManager(registration: unknown): PushManager | null {
  if (!isObjectRecord(registration)) return null;
  const pm: unknown = Reflect.get(registration, "pushManager");
  return isPushManagerLike(pm) ? pm : null;
}

async function waitForReadyWithTimeout(ready: unknown): Promise<unknown> {
  let resolveTimeout: ((value: null) => void) | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    resolveTimeout = resolve;
  });
  const timer = globalThis.setTimeout(() => {
    resolveTimeout?.(null);
  }, SW_READY_TIMEOUT_MS);
  try {
    return await Promise.race([Promise.resolve(ready), timeoutPromise]);
  } finally {
    globalThis.clearTimeout(timer);
  }
}

async function resolveBrowserPushManager(): Promise<PushManager | null> {
  if (typeof navigator === "undefined") return null;
  const sw: unknown = Reflect.get(navigator, "serviceWorker");
  if (!isObjectRecord(sw)) return null;
  const getReg: unknown = Reflect.get(sw, "getRegistration");
  if (typeof getReg === "function") {
    const pm = extractPushManager(await Promise.resolve(Reflect.apply(getReg, sw, [])));
    if (pm !== null) return pm;
  }
  const ready: unknown = Reflect.get(sw, "ready");
  if (ready !== undefined && ready !== null) {
    return extractPushManager(await waitForReadyWithTimeout(ready));
  }
  return null;
}

function buildBadgeOnlyHost(): BadgeHostLike {
  const host: BadgeHostLike = { setTitle: () => undefined };
  if (typeof navigator === "undefined") return host;
  const rawSet: unknown = Reflect.get(navigator, "setAppBadge");
  if (typeof rawSet === "function") {
    host.setAppBadge = (count: number): Promise<void> =>
      Promise.resolve(Reflect.apply(rawSet, navigator, [count])).then(() => undefined);
  }
  const rawClear: unknown = Reflect.get(navigator, "clearAppBadge");
  if (typeof rawClear === "function") {
    host.clearAppBadge = (): Promise<void> =>
      Promise.resolve(Reflect.apply(rawClear, navigator, [])).then(() => undefined);
  }
  return host;
}

function useUnreadBadgeEffect(
  isAuthenticated: boolean,
  hasSnapshot: boolean,
  unhandledAgentCount: number,
): void {
  const lastErrorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isAuthenticated || !hasSnapshot) return;
    syncBoardUnreadBadge(unhandledAgentCount, buildBadgeOnlyHost()).catch((err: unknown) => {
      lastErrorRef.current = err instanceof Error ? err.message : String(err);
    });
  }, [hasSnapshot, isAuthenticated, unhandledAgentCount]);
}

function usePresenceReporterEffect(
  token: string | null,
  apiBundle: BoardApiClientBundle,
): void {
  useEffect(() => {
    if (token === null) return;
    const reporter = createPresenceReporter({
      initialSwVersion: readInitialServiceWorkerVersion(),
      reportPresence: (input) =>
        apiBundle.client.alerts.reportPresence(input, {
          context: { keepalive: !input.visible },
        }),
    });
    reporter.start();
    const stopObservingSw = observeServiceWorkerVersion((swVersion) => {
      reporter.setSwVersion(swVersion);
    });
    const onInteract = (): void => {
      reporter.recordInteraction();
    };
    if (typeof window !== "undefined") {
      window.addEventListener("pointerdown", onInteract, { passive: true });
      window.addEventListener("keydown", onInteract, { passive: true });
    }
    return () => {
      stopObservingSw();
      if (typeof window !== "undefined") {
        window.removeEventListener("pointerdown", onInteract);
        window.removeEventListener("keydown", onInteract);
      }
      reporter.stop();
    };
  }, [apiBundle, token]);
}

interface PushOperationControls {
  readonly permissionState: PushPermissionState | null;
  readonly isSubscribed: boolean;
  readonly currentDeviceId: DeviceId | null;
  readonly runReconcile: (forcedVapidPublicKey?: string) => void;
  readonly requestPushPermission: (dismissDeviceId?: DeviceId) => void;
}

function usePushOperations(params: {
  readonly canUseMobilePush: boolean;
  readonly clientKind: PushClientKind;
  readonly requiresHomeScreenGuide: boolean;
  readonly apiBundle: BoardApiClientBundle;
  readonly boardStore: BoardStore;
}): PushOperationControls {
  const { canUseMobilePush, clientKind, requiresHomeScreenGuide, apiBundle, boardStore } = params;
  const [permissionState, setPermissionState] = useState<PushPermissionState | null>(() => readBrowserPermission());
  const [isSubscribed, setIsSubscribed] = useState<boolean>(false);
  const [currentDeviceId, setCurrentDeviceId] = useState<DeviceId | null>(null);
  const opQueueRef = useRef<Promise<void>>(Promise.resolve());
  const lastErrorRef = useRef<string | null>(null);
  const mountedRef = useRef<boolean>(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const enqueuePushOp = useCallback((task: () => Promise<void>): void => {
    const run = async (): Promise<void> => {
      try { await task(); } catch (err: unknown) { lastErrorRef.current = err instanceof Error ? err.message : String(err); }
    };
    opQueueRef.current = opQueueRef.current.then(run, run);
  }, []);

  const submitPushSubscription = useCallback(async (input: SubscribePushInput): Promise<void> => {
    const parsed = SubscribePushOutputSchema.safeParse(await apiBundle.client.alerts.subscribePush(input));
    if (mountedRef.current && parsed.success) setCurrentDeviceId(parsed.data.deviceId);
  }, [apiBundle]);

  const runReconcile = useCallback((forcedVapidPublicKey?: string): void => {
    if (!canUseMobilePush) return;
    enqueuePushOp(async () => {
      const permission = readBrowserPermission();
      if (mountedRef.current) setPermissionState(permission);
      if (permission === null) return;
      const result = await reconcilePushSubscription({
        permission, requiresHomeScreenGuide, pushManager: await resolveBrowserPushManager(),
        getPushConfig: () => apiBundle.client.alerts.getPushConfig(), subscribePush: submitPushSubscription,
        clientKind, ...(forcedVapidPublicKey !== undefined ? { forcedVapidPublicKey } : {}),
      });
      if (mountedRef.current) setIsSubscribed(result.status === "subscribed");
    });
  }, [apiBundle, canUseMobilePush, clientKind, enqueuePushOp, requiresHomeScreenGuide, submitPushSubscription]);

  const requestPushPermission = useCallback((dismissDeviceId?: DeviceId): void => {
    if (!canUseMobilePush) return;
    const permissionPromise = invokeBrowserRequestPermissionSync((reason) => { lastErrorRef.current = reason; });
    enqueuePushOp(async () => {
      const pushManager = await resolveBrowserPushManager();
      if (pushManager === null) {
        const settled = await permissionPromise;
        if (mountedRef.current) setPermissionState(settled);
        return;
      }
      const result = await requestPushPermissionAndSubscribe({
        requestPermission: () => permissionPromise, getPushConfig: () => apiBundle.client.alerts.getPushConfig(),
        pushManager, subscribePush: submitPushSubscription, clientKind,
      });
      const subscribed = result.status === "subscribed";
      if (mountedRef.current) { setPermissionState(subscribed ? "granted" : result.status); setIsSubscribed(subscribed); }
      if (subscribed && dismissDeviceId !== undefined) boardStore.dismissPushDeliveryAlert(dismissDeviceId);
    });
  }, [apiBundle, boardStore, canUseMobilePush, clientKind, enqueuePushOp, submitPushSubscription]);

  return { permissionState, isSubscribed, currentDeviceId, runReconcile, requestPushPermission };
}

export function useBoardPushController(
  params: UseBoardPushControllerParams,
): BoardPushController {
  const {
    token, hasSnapshot, unhandledAgentCount, latestVapidRotation,
    deviceEnvironment, apiBundle, boardStore,
  } = params;
  const isAuthenticated = token !== null;
  const clientKind = resolvePushClientKind(deviceEnvironment);
  const canUseMobilePush =
    isAuthenticated && clientKind === "mobile" &&
    !deviceEnvironment.requiresHomeScreenGuide && hasBrowserPushApis();
  const lastHandledRotationRef = useRef<number | null>(null);
  const ops = usePushOperations({
    canUseMobilePush, clientKind, requiresHomeScreenGuide: deviceEnvironment.requiresHomeScreenGuide,
    apiBundle, boardStore,
  });
  const { runReconcile, currentDeviceId } = ops;

  useEffect(() => {
    if (!canUseMobilePush) return;
    runReconcile();
    return subscribeForegroundReturn(() => { runReconcile(); });
  }, [canUseMobilePush, runReconcile]);

  useEffect(() => {
    if (!canUseMobilePush || latestVapidRotation === null) return;
    if (lastHandledRotationRef.current === latestVapidRotation.rotationId) return;
    lastHandledRotationRef.current = latestVapidRotation.rotationId;
    runReconcile(latestVapidRotation.vapidPublicKey);
  }, [canUseMobilePush, latestVapidRotation, runReconcile]);

  useUnreadBadgeEffect(isAuthenticated, hasSnapshot, unhandledAgentCount);
  usePresenceReporterEffect(token, apiBundle);

  const canReenableOnThisDevice = useCallback(
    (deviceId: DeviceId): boolean =>
      canUseMobilePush && currentDeviceId !== null && currentDeviceId === deviceId,
    [canUseMobilePush, currentDeviceId],
  );

  return {
    showEnablePushPrompt: canUseMobilePush && !ops.isSubscribed && ops.permissionState === "default",
    showDeniedPushHint: canUseMobilePush && ops.permissionState === "denied",
    canReenableOnThisDevice,
    requestPushPermission: ops.requestPushPermission,
  };
}
