export const FOREGROUND_RECONNECT_QUIET_MS = 2_000;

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
  return subscribeDocumentVisibility((hidden) => {
    if (!hidden) {
      onForeground();
    }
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
