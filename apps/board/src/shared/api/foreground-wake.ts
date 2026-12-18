import { useEffect, useRef, useState } from "react";

export const FOREGROUND_RECONNECT_QUIET_MS = 2_000;
export const FOREGROUND_EVENT_DEDUP_MS = 100;

export function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export function subscribeDocumentVisibility(
  onVisibility: (hidden: boolean) => void,
): () => void {
  const canListenDoc =
    typeof document !== "undefined" && typeof document.addEventListener === "function";
  const canListenWin =
    typeof window !== "undefined" && typeof window.addEventListener === "function";
  if (!canListenDoc && !canListenWin) {
    return () => undefined;
  }
  const handleVisibility = (): void => {
    onVisibility(isDocumentHidden());
  };
  const handlePageShow = (): void => {
    if (!isDocumentHidden()) {
      onVisibility(false);
    }
  };
  if (canListenDoc) {
    document.addEventListener("visibilitychange", handleVisibility);
  }
  if (canListenWin) {
    window.addEventListener("pageshow", handlePageShow);
  }
  return () => {
    if (canListenDoc) {
      document.removeEventListener("visibilitychange", handleVisibility);
    }
    if (canListenWin) {
      window.removeEventListener("pageshow", handlePageShow);
    }
  };
}

export function subscribeForegroundReturn(onForeground: () => void): () => void {
  let lastFiredAtMs: number | null = null;
  return subscribeDocumentVisibility((hidden) => {
    if (hidden) {
      lastFiredAtMs = null;
      return;
    }
    const nowMs = Date.now();
    if (
      lastFiredAtMs !== null &&
      nowMs >= lastFiredAtMs &&
      nowMs - lastFiredAtMs < FOREGROUND_EVENT_DEDUP_MS
    ) {
      return;
    }
    lastFiredAtMs = nowMs;
    onForeground();
  });
}

export function subscribeReconnectWake(onWake: () => void): () => void {
  const unsubscribeForeground = subscribeForegroundReturn(onWake);
  const canListenWin =
    typeof window !== "undefined" && typeof window.addEventListener === "function";
  if (!canListenWin) {
    return unsubscribeForeground;
  }
  window.addEventListener("online", onWake);
  return () => {
    unsubscribeForeground();
    window.removeEventListener("online", onWake);
  };
}

export function useForegroundNetworkErrorQuiet(
  hasNetworkError: boolean,
  parentQuiet: boolean = false,
): boolean {
  const [localQuiet, setLocalQuiet] = useState<boolean>(false);
  const hasErrorRef = useRef<boolean>(hasNetworkError);
  const prevHasErrorRef = useRef<boolean>(hasNetworkError);
  const clearTimerRef = useRef<() => void>(() => undefined);

  useEffect(() => {
    hasErrorRef.current = hasNetworkError;
    const recovered = prevHasErrorRef.current && !hasNetworkError;
    prevHasErrorRef.current = hasNetworkError;
    if (recovered) {
      clearTimerRef.current();
      setLocalQuiet(false);
    }
  }, [hasNetworkError]);

  useEffect(() => {
    let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
    const clearTimer = (): void => {
      if (timer !== null) {
        globalThis.clearTimeout(timer);
        timer = null;
      }
    };
    clearTimerRef.current = clearTimer;
    let sawHidden = isDocumentHidden();
    const unsubVis = subscribeDocumentVisibility((hidden) => {
      if (hidden) {
        sawHidden = true;
      }
    });
    const unsubFg = subscribeForegroundReturn(() => {
      const shouldQuiet = sawHidden || hasErrorRef.current;
      sawHidden = false;
      if (!shouldQuiet) {
        return;
      }
      clearTimer();
      setLocalQuiet(true);
      timer = globalThis.setTimeout(() => {
        timer = null;
        setLocalQuiet(false);
      }, FOREGROUND_RECONNECT_QUIET_MS);
    });
    return () => {
      unsubFg();
      unsubVis();
      clearTimer();
    };
  }, []);

  return localQuiet || parentQuiet;
}
