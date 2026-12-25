import {
  createStaleViewportGuard,
  isSnapshotUntypedStaleViewport,
  subscribeForegroundResume,
  type StaleViewportGuard,
} from "./foreground-resume.ts";
import {
  computeDetailViewportMetrics,
  type DetailViewportStyleState,
  type ViewportWindowLike,
} from "./visual-viewport.ts";

const INACTIVE_WINDOW_VIEWPORT_STATE: DetailViewportStyleState = {
  active: false,
  keyboardOpen: false,
  heightPx: null,
  offsetTopPx: 0,
};

const storeChangeListeners = new Set<() => void>();
let activeStoreGuard: StaleViewportGuard | null = null;
let teardownSharedListeners: (() => void) | null = null;

function notifyAllStoreListeners(): void {
  for (const listener of [...storeChangeListeners]) listener();
}

function attachSharedStoreSubscription(): void {
  if (teardownSharedListeners !== null || typeof window === "undefined") return;
  const win: ViewportWindowLike = window;
  const doc = typeof document !== "undefined" ? document : null;
  const vv = win.visualViewport ?? null;
  const guard = createStaleViewportGuard(win, doc, notifyAllStoreListeners);
  activeStoreGuard = guard;

  const handleVvResize = (): void => {
    guard.notifyVisualViewportResize();
    notifyAllStoreListeners();
  };

  const unsubscribeForeground = subscribeForegroundResume(
    win,
    doc,
    notifyAllStoreListeners,
    notifyAllStoreListeners,
  );
  win.addEventListener("resize", notifyAllStoreListeners);
  win.addEventListener("orientationchange", notifyAllStoreListeners);
  doc?.addEventListener("focusin", notifyAllStoreListeners);
  doc?.addEventListener("focusout", notifyAllStoreListeners);
  vv?.addEventListener("resize", handleVvResize);
  vv?.addEventListener("scroll", notifyAllStoreListeners);

  teardownSharedListeners = (): void => {
    if (activeStoreGuard === guard) activeStoreGuard = null;
    guard.dispose();
    unsubscribeForeground();
    win.removeEventListener("resize", notifyAllStoreListeners);
    win.removeEventListener("orientationchange", notifyAllStoreListeners);
    doc?.removeEventListener("focusin", notifyAllStoreListeners);
    doc?.removeEventListener("focusout", notifyAllStoreListeners);
    vv?.removeEventListener("resize", handleVvResize);
    vv?.removeEventListener("scroll", notifyAllStoreListeners);
  };
}

function detachSharedStoreSubscriptionIfUnused(): void {
  if (storeChangeListeners.size > 0 || teardownSharedListeners === null) return;
  const teardown = teardownSharedListeners;
  teardownSharedListeners = null;
  teardown();
}

/** Reads how much of the page the soft keyboard leaves visible right now. */
export function readWindowViewportState(): DetailViewportStyleState | null {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  const win: ViewportWindowLike = window;
  const vv = win.visualViewport ?? null;
  if (vv === null) return null;
  const state = computeDetailViewportMetrics({
    layoutHeight: Math.max(win.innerHeight, document.documentElement.clientHeight),
    visualHeight: vv.height,
    offsetTop: vv.offsetTop,
    scale: vv.scale ?? 1,
  });
  const suppressUntypedShrink = activeStoreGuard !== null
    ? activeStoreGuard.shouldSuppressUntypedShrink(state.active)
    : isSnapshotUntypedStaleViewport(win, document, state.active);
  if (!state.active || suppressUntypedShrink) {
    return INACTIVE_WINDOW_VIEWPORT_STATE;
  }
  return state;
}

export function subscribeWindowViewport(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  attachSharedStoreSubscription();
  storeChangeListeners.add(onStoreChange);

  let unsubscribed = false;
  return (): void => {
    if (unsubscribed) return;
    unsubscribed = true;
    storeChangeListeners.delete(onStoreChange);
    detachSharedStoreSubscriptionIfUnused();
  };
}
