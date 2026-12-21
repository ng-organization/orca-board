import type { DeviceName, ExchangePairingInput } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { useEffect, useRef } from "react";
import { resolveDisconnectedState, type BoardStore } from "./agents/state/board-store.ts";
import { startBoardEventStream } from "./agents/state/event-stream.ts";
import { consumeOneTimeCodeFromLocation, type LocationHistoryLike } from "./pairing/shell/auth.ts";
import { classifyApiError, type BoardApiClientBundle } from "./shared/api/api-client.ts";
import { isDocumentHidden, subscribeDocumentVisibility } from "./shared/api/foreground-wake.ts";
import { MS_PER_MINUTE } from "./shared/store/duration.ts";
import type { BoardSessionSetup, PendingCodeAttempt } from "./use-board-session.ts";

export function useServerDefaultLocaleEffect(params: {
  readonly enabled: boolean;
  readonly token: string | null;
  readonly versionMismatch: boolean;
  readonly apiBundle: BoardApiClientBundle;
  readonly isManualLocale: () => boolean;
  readonly onApplyLocale: (locale: Locale) => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}): void {
  const callbacksRef = useRef({
    isManualLocale: params.isManualLocale, onApplyLocale: params.onApplyLocale,
    onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch,
  });

  useEffect(() => {
    callbacksRef.current = {
      isManualLocale: params.isManualLocale, onApplyLocale: params.onApplyLocale,
      onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch,
    };
  });

  const { enabled, token, versionMismatch, apiBundle } = params;

  useEffect(() => {
    if (!enabled || token === null || versionMismatch || callbacksRef.current.isManualLocale()) return undefined;
    let cancelled = false;
    apiBundle
      .getBoardSettings()
      .then((res) => {
        if (cancelled || callbacksRef.current.isManualLocale() || res.defaultLocale === null) return;
        callbacksRef.current.onApplyLocale(res.defaultLocale);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          const code = classifyApiError(err);
          if (code === "UNAUTHORIZED") callbacksRef.current.onUnauthorized();
          else if (code === "CONTRACT_VERSION_MISMATCH") callbacksRef.current.onVersionMismatch();
        }
      });
    return () => {
      cancelled = true;
    };
  }, [apiBundle, enabled, token, versionMismatch]);
}

export function useCredentialHydrationEffect(params: {
  readonly session: BoardSessionSetup;
  readonly hasToken: boolean;
  readonly hasPendingPairing: boolean;
  readonly isPairingActive?: () => boolean;
  readonly onTokenHydrated: (token: string) => void;
}): void {
  const stateRef = useRef({
    onTokenHydrated: params.onTokenHydrated,
    isPairingActive: params.isPairingActive,
    skipAutoSignIn: params.hasToken || params.hasPendingPairing,
  });

  useEffect(() => {
    stateRef.current.onTokenHydrated = params.onTokenHydrated;
    stateRef.current.isPairingActive = params.isPairingActive;
    if (params.hasToken || params.hasPendingPairing) {
      stateRef.current.skipAutoSignIn = true;
    }
  });

  useEffect(() => {
    const { boardStore, credentialStore, deviceEnvironment, tokenHolder } = params.session;
    if (deviceEnvironment.requiresHomeScreenGuide || credentialStore.hydrate === undefined) {
      return;
    }
    let cancelled = false;
    const isSkipped = (): boolean =>
      stateRef.current.skipAutoSignIn || stateRef.current.isPairingActive?.() === true;
    credentialStore
      .hydrate()
      .then((hydratedToken) => {
        if (cancelled || isSkipped() || hydratedToken === null || tokenHolder.get() !== null) return;
        tokenHolder.set(hydratedToken);
        stateRef.current.onTokenHydrated(hydratedToken);
      })
      .catch((err: unknown) => {
        if (!cancelled && !isSkipped() && tokenHolder.get() === null) {
          boardStore.setError(classifyApiError(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [params.session]);
}

export function useHashCodeListener(params: {
  readonly locationTarget: LocationHistoryLike | undefined;
  readonly enabled: boolean;
  readonly getDeviceName: () => DeviceName;
  readonly onNewCode: (code: string, deviceName: DeviceName) => void;
}): void {
  const callbacksRef = useRef({ getDeviceName: params.getDeviceName, onNewCode: params.onNewCode });
  useEffect(() => {
    callbacksRef.current = { getDeviceName: params.getDeviceName, onNewCode: params.onNewCode };
  });

  const { locationTarget, enabled } = params;

  useEffect(() => {
    if (
      !enabled ||
      locationTarget === undefined ||
      locationTarget.addEventListener === undefined ||
      locationTarget.removeEventListener === undefined
    ) {
      return;
    }
    const handleHashChange = (): void => {
      const nextCode = consumeOneTimeCodeFromLocation(locationTarget);
      if (nextCode !== null) {
        callbacksRef.current.onNewCode(nextCode, callbacksRef.current.getDeviceName());
      }
    };
    locationTarget.addEventListener("hashchange", handleHashChange);
    return () => {
      locationTarget.removeEventListener?.("hashchange", handleHashChange);
    };
  }, [enabled, locationTarget]);
}

export function useCodeExchangeEffect(
  pendingAttempt: PendingCodeAttempt | null,
  triggerExchange: (input: ExchangePairingInput) => void,
): void {
  const exchangedIdRef = useRef<number | null>(null);
  const triggerRef = useRef(triggerExchange);

  useEffect(() => {
    triggerRef.current = triggerExchange;
  });

  useEffect(() => {
    if (pendingAttempt === null || exchangedIdRef.current === pendingAttempt.attemptId) {
      return;
    }
    exchangedIdRef.current = pendingAttempt.attemptId;
    triggerRef.current({
      kind: "one_time_code",
      code: pendingAttempt.code,
      deviceName: pendingAttempt.deviceName,
    });
  }, [pendingAttempt]);
}

export function useEventStreamEffect(params: {
  readonly token: string | null;
  readonly session: BoardSessionSetup;
  readonly now: () => number;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}): void {
  const callbacksRef = useRef({
    now: params.now, onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch,
  });

  useEffect(() => {
    callbacksRef.current = {
      now: params.now, onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch,
    };
  });

  useEffect(() => {
    if (params.token === null) return;
    const streamHandle = startBoardEventStream({
      adapter: params.session.eventStreamAdapter,
      store: params.session.boardStore,
      fetchHealth: (init) => params.session.apiBundle.fetchHealth(init),
      now: () => callbacksRef.current.now(),
      onUnauthorized: () => { callbacksRef.current.onUnauthorized(); },
      onVersionMismatch: () => { callbacksRef.current.onVersionMismatch(); },
    });
    return () => {
      streamHandle.stop();
    };
  }, [params.token, params.session]);
}

export function useClockTickEffect(params: {
  readonly active: boolean;
  readonly now: () => number;
  readonly tickIntervalMs: number;
  readonly onTick: (ms: number) => void;
}): void {
  const clockRef = useRef({ now: params.now, onTick: params.onTick });

  useEffect(() => {
    clockRef.current = { now: params.now, onTick: params.onTick };
  });

  useEffect(() => {
    if (!params.active) return;
    const timer = globalThis.setInterval(() => {
      clockRef.current.onTick(clockRef.current.now());
    }, params.tickIntervalMs);
    return () => {
      globalThis.clearInterval(timer);
    };
  }, [params.active, params.tickIntervalMs]);
}

function syncOfflineClockTick(callbacks: {
  readonly boardStore: BoardStore;
  readonly now: () => number;
  readonly onTick: (ms: number) => void;
}): number | null {
  const currentNow = callbacks.now();
  const { boardStore } = callbacks;
  const hidden = isDocumentHidden();
  boardStore.syncVisibility(hidden, currentNow);
  callbacks.onTick(currentNow);
  const snap = boardStore.getSnapshot();
  const sinceMs = snap.disconnectedSinceMs;
  if (sinceMs === null) return null;
  if (hidden) return null;
  if (snap.connectionState === "reconnecting" || snap.connectionState === "offline") {
    boardStore.setConnectionState(resolveDisconnectedState(sinceMs, currentNow), currentNow);
  }
  const elapsedMs = Math.max(0, currentNow - sinceMs);
  return MS_PER_MINUTE - (elapsedMs % MS_PER_MINUTE);
}

export function useOfflineClockEffect(params: {
  readonly disconnectedSinceMs: number | null;
  readonly boardStore: BoardStore;
  readonly now: () => number;
  readonly onTick: (ms: number) => void;
}): void {
  const callbacksRef = useRef({ boardStore: params.boardStore, now: params.now, onTick: params.onTick });

  useEffect(() => {
    callbacksRef.current = { boardStore: params.boardStore, now: params.now, onTick: params.onTick };
  });

  const isDisconnected = params.disconnectedSinceMs !== null;

  useEffect(() => {
    if (!isDisconnected) return;
    let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
    const clearTimer = (): void => {
      if (timer !== null) {
        globalThis.clearTimeout(timer);
        timer = null;
      }
    };
    const syncAndSchedule = (): void => {
      clearTimer();
      const nextDelayMs = syncOfflineClockTick(callbacksRef.current);
      if (nextDelayMs !== null) {
        timer = globalThis.setTimeout(syncAndSchedule, nextDelayMs);
      }
    };
    syncAndSchedule();
    const unsubVisibility = subscribeDocumentVisibility(syncAndSchedule);
    if (typeof window !== "undefined") {
      window.addEventListener("offline", syncAndSchedule);
      window.addEventListener("online", syncAndSchedule);
    }
    return () => {
      clearTimer();
      unsubVisibility();
      if (typeof window !== "undefined") {
        window.removeEventListener("offline", syncAndSchedule);
        window.removeEventListener("online", syncAndSchedule);
      }
    };
  }, [isDisconnected]);
}

export const SCROLLBAR_ACTIVITY_ATTR = "data-scrolling";
export const SCROLLBAR_ACTIVITY_IDLE_MS = 900;

function resolveScrollTarget(target: EventTarget | null, doc: Document): HTMLElement | null {
  if (target === doc) {
    return doc.scrollingElement instanceof HTMLElement ? doc.scrollingElement : null;
  }
  return target instanceof HTMLElement ? target : null;
}

/**
 * Binds a single capture/passive scroll listener on `doc` that marks active scroll containers
 * with `data-scrolling="true"` and removes the attribute after `idleMs` of inactivity.
 */
function bindScrollbarActivity(doc: Document, idleMs = SCROLLBAR_ACTIVITY_IDLE_MS): () => void {
  const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

  const handleScroll = (event: Event): void => {
    const element = resolveScrollTarget(event.target, doc);
    if (element === null) return;
    const existing = timers.get(element);
    if (existing !== undefined) clearTimeout(existing);
    element.setAttribute(SCROLLBAR_ACTIVITY_ATTR, "true");
    timers.set(element, setTimeout(() => { timers.delete(element); element.removeAttribute(SCROLLBAR_ACTIVITY_ATTR); }, idleMs));
  };

  doc.addEventListener("scroll", handleScroll, { capture: true, passive: true });
  return () => {
    doc.removeEventListener("scroll", handleScroll, true);
    for (const [element, timer] of timers) {
      clearTimeout(timer);
      element.removeAttribute(SCROLLBAR_ACTIVITY_ATTR);
    }
    timers.clear();
  };
}

/** React hook wrapper around `bindScrollbarActivity` for the document root. */
export function useScrollbarActivity(idleMs = SCROLLBAR_ACTIVITY_IDLE_MS): void {
  useEffect(() => {
    if (typeof document === "undefined") return;
    return bindScrollbarActivity(document, idleMs);
  }, [idleMs]);
}
