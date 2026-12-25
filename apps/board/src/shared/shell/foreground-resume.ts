interface ForegroundEventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

interface ForegroundViewportSampleLike {
  readonly height: number;
  readonly offsetTop: number;
  readonly scale?: number | undefined;
}

interface ForegroundWindowLike extends ForegroundEventTargetLike {
  readonly innerHeight?: number | undefined;
  readonly visualViewport?: ForegroundViewportSampleLike | null | undefined;
}

interface VisibilityDocumentLike extends ForegroundEventTargetLike {
  readonly visibilityState?: DocumentVisibilityState | undefined;
}

interface ActiveElementDocumentLike {
  readonly activeElement?: Element | null | undefined;
}

interface SwMessageTargetLike {
  addEventListener(type: "message", listener: (event: Event) => void): void;
  removeEventListener(type: "message", listener: (event: Event) => void): void;
}

export interface StaleViewportGuard {
  readonly notifyVisualViewportResize: () => void;
  shouldSuppressUntypedShrink(isCurrentlyShrunk: boolean): boolean;
  readonly dispose: () => void;
}

const FOREGROUND_SETTLE_DELAYS_MS = [120, 300, 600, 1_000, 1_500, 2_200, 3_000] as const;
const EXTRA_SETTLE_INTERVAL_MS = 400;
const MAX_EXTRA_SETTLE_TICKS = 5;
const RESIZE_HEIGHT_CHANGE_EPSILON_PX = 0.5;
const PINCH_ZOOM_SCALE_THRESHOLD = 1.01;
const FOCUS_TRANSFER_GRACE_MS = 180;

const NON_TYPABLE_INPUT_TYPES: ReadonlySet<string> = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function unwrapActiveElement(doc: ActiveElementDocumentLike | null | undefined): Element | null {
  let current = doc?.activeElement ?? null;
  while (current !== null && current.shadowRoot !== null && current.shadowRoot.activeElement !== null) {
    current = current.shadowRoot.activeElement;
  }
  return current;
}

function resolveContentEditableFlag(element: Element): boolean | null {
  let cursor: Element | null = element;
  while (cursor !== null) {
    const raw = cursor.getAttribute("contenteditable");
    if (raw !== null) {
      const normalized = raw.trim().toLowerCase();
      if (normalized === "false") return false;
      if (normalized === "" || normalized === "true" || normalized === "plaintext-only") return true;
    }
    cursor = cursor.parentElement;
  }
  return null;
}

export function isTypableActiveElement(doc: ActiveElementDocumentLike | null | undefined): boolean {
  const active = unwrapActiveElement(doc);
  if (active === null) return false;
  if (active.hasAttribute("disabled") || active.hasAttribute("readonly")) return false;
  const tag = active.tagName.toLowerCase();
  if (tag === "textarea") return true;
  if (tag === "input") {
    const rawType = active instanceof HTMLInputElement ? active.type : (active.getAttribute("type") ?? "text");
    return !NON_TYPABLE_INPUT_TYPES.has(rawType.trim().toLowerCase());
  }
  const editableAttr = resolveContentEditableFlag(active);
  if (editableAttr !== null) return editableAttr;
  return active instanceof HTMLElement && active.isContentEditable;
}

function isSamplePinchZoomed(vv: ForegroundViewportSampleLike | null): boolean {
  const scale = vv?.scale;
  return scale !== undefined && Number.isFinite(scale) && scale > PINCH_ZOOM_SCALE_THRESHOLD;
}

function isSwMessageTarget(candidate: unknown): candidate is SwMessageTargetLike {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof Reflect.get(candidate, "addEventListener") === "function" &&
    typeof Reflect.get(candidate, "removeEventListener") === "function"
  );
}

function resolveSwMessageTarget(win: ForegroundWindowLike): SwMessageTargetLike | null {
  if (typeof window === "undefined" || win !== window || typeof navigator === "undefined") {
    return null;
  }
  const sw: unknown = Reflect.get(navigator, "serviceWorker");
  return isSwMessageTarget(sw) ? sw : null;
}

interface GlobalResumeRecord {
  unverifiedHeightPx: number;
}

const globalResumeByViewport = new WeakMap<ForegroundViewportSampleLike, GlobalResumeRecord>();
let globalResumeListenerInstalled = false;

function markGlobalUnverifiedViewport(win: ForegroundWindowLike): void {
  const vv = win.visualViewport ?? null;
  if (vv === null) return;
  if (isSamplePinchZoomed(vv)) {
    globalResumeByViewport.delete(vv);
    return;
  }
  globalResumeByViewport.set(vv, { unverifiedHeightPx: vv.height });
}

function ensureGlobalResumeTracker(): void {
  if (globalResumeListenerInstalled || typeof window === "undefined" || typeof document === "undefined") {
    return;
  }
  globalResumeListenerInstalled = true;
  const onGlobalResume = (): void => {
    if (document.visibilityState === "hidden") return;
    markGlobalUnverifiedViewport(window);
  };
  const onGlobalSwMessage = (event: Event): void => {
    const payload: unknown = Reflect.get(event, "data");
    if (typeof payload === "object" && payload !== null && Reflect.get(payload, "type") === "orca:navigate-alert") {
      onGlobalResume();
    }
  };
  window.addEventListener("pageshow", onGlobalResume);
  window.addEventListener("focus", onGlobalResume);
  document.addEventListener("visibilitychange", onGlobalResume);
  resolveSwMessageTarget(window)?.addEventListener("message", onGlobalSwMessage);
}

ensureGlobalResumeTracker();

interface FocusGraceController {
  readonly isHolding: () => boolean;
  readonly start: () => void;
  readonly clear: () => void;
}

function createFocusGraceController(
  isInactive: () => boolean,
  onGraceExpired: () => void,
): FocusGraceController {
  let timer: ReturnType<typeof globalThis.setTimeout> | null = null;
  const clear = (): void => {
    if (timer !== null) {
      globalThis.clearTimeout(timer);
      timer = null;
    }
  };
  const start = (): void => {
    if (timer !== null || isInactive()) return;
    timer = globalThis.setTimeout(() => {
      timer = null;
      if (!isInactive()) onGraceExpired();
    }, FOCUS_TRANSFER_GRACE_MS);
  };
  return { isHolding: () => timer !== null, start, clear };
}

/**
 * Tracks whether a shrunk `visualViewport.height` after returning to foreground is still unverified
 * (WebKit standalone stuck at pre-background keyboard height) and suppresses it once focus leaves
 * typable controls, while keeping a short focus-transfer grace window on focus loss so moving focus
 * between inputs does not flash full screen (#1194) regardless of event listener order.
 */
export function createStaleViewportGuard(
  win: ForegroundWindowLike,
  doc: (VisibilityDocumentLike & ActiveElementDocumentLike) | null,
  onChange: () => void,
): StaleViewportGuard {
  ensureGlobalResumeTracker();
  let disposed = false;
  const isInactive = (): boolean => disposed || doc?.visibilityState === "hidden";
  let trackedVv: ForegroundViewportSampleLike | null = null;
  let unverifiedHeightPx: number | null = null;
  let hadTypableFocus = isTypableActiveElement(doc);
  const grace = createFocusGraceController(isInactive, onChange);

  const clearUnverified = (vv: ForegroundViewportSampleLike | null): void => {
    unverifiedHeightPx = null;
    if (vv !== null) globalResumeByViewport.delete(vv);
  };

  const syncTrackedVv = (): ForegroundViewportSampleLike | null => {
    const currentVv = win.visualViewport ?? null;
    if (currentVv !== trackedVv) {
      trackedVv = currentVv;
      const globalRecord = currentVv !== null ? globalResumeByViewport.get(currentVv) : undefined;
      unverifiedHeightPx = globalRecord !== undefined ? globalRecord.unverifiedHeightPx : null;
    } else if (currentVv !== null && unverifiedHeightPx === null) {
      const globalRecord = globalResumeByViewport.get(currentVv);
      if (globalRecord !== undefined) unverifiedHeightPx = globalRecord.unverifiedHeightPx;
    }
    return currentVv;
  };

  const observeFocusTransition = (): boolean => {
    const typable = isTypableActiveElement(doc);
    if (typable) {
      hadTypableFocus = true;
      grace.clear();
      return true;
    }
    if (hadTypableFocus) {
      hadTypableFocus = false;
      if (unverifiedHeightPx !== null) grace.start();
    }
    return false;
  };

  const notifyVisualViewportResize = (): void => {
    if (disposed) return;
    const vv = syncTrackedVv();
    if (vv === null) return;
    if (isSamplePinchZoomed(vv)) {
      clearUnverified(vv);
      return;
    }
    if (
      unverifiedHeightPx !== null &&
      Math.abs(vv.height - unverifiedHeightPx) > RESIZE_HEIGHT_CHANGE_EPSILON_PX
    ) {
      clearUnverified(vv);
    }
  };

  const markResume = (): void => {
    grace.clear();
    hadTypableFocus = isTypableActiveElement(doc);
    const vv = syncTrackedVv();
    if (vv === null) return;
    if (isSamplePinchZoomed(vv)) {
      clearUnverified(vv);
      return;
    }
    unverifiedHeightPx = vv.height;
    globalResumeByViewport.set(vv, { unverifiedHeightPx: vv.height });
  };

  const handleFocusEvent = (): void => {
    if (disposed) return;
    syncTrackedVv();
    observeFocusTransition();
  };

  const handleVisibility = (): void => {
    if (doc?.visibilityState === "hidden") {
      grace.clear();
      return;
    }
    markResume();
  };

  const handleSwMessage = (event: Event): void => {
    const payload: unknown = Reflect.get(event, "data");
    if (typeof payload === "object" && payload !== null && Reflect.get(payload, "type") === "orca:navigate-alert") {
      if (!isInactive()) markResume();
    }
  };

  syncTrackedVv();
  const swTarget = resolveSwMessageTarget(win);
  win.addEventListener("pageshow", markResume);
  win.addEventListener("focus", markResume);
  doc?.addEventListener("visibilitychange", handleVisibility);
  doc?.addEventListener("focusin", handleFocusEvent);
  doc?.addEventListener("focusout", handleFocusEvent);
  swTarget?.addEventListener("message", handleSwMessage);

  return {
    notifyVisualViewportResize,
    shouldSuppressUntypedShrink(isCurrentlyShrunk: boolean): boolean {
      const vv = syncTrackedVv();
      if (vv === null || isSamplePinchZoomed(vv) || !isCurrentlyShrunk) {
        hadTypableFocus = isTypableActiveElement(doc);
        clearUnverified(vv);
        grace.clear();
        return false;
      }
      const typable = observeFocusTransition();
      if (unverifiedHeightPx === null) return false;
      if (Math.abs(vv.height - unverifiedHeightPx) > RESIZE_HEIGHT_CHANGE_EPSILON_PX) {
        unverifiedHeightPx = vv.height;
        globalResumeByViewport.set(vv, { unverifiedHeightPx: vv.height });
      }
      if (typable || grace.isHolding()) return false;
      return true;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      grace.clear();
      trackedVv = null;
      win.removeEventListener("pageshow", markResume);
      win.removeEventListener("focus", markResume);
      doc?.removeEventListener("visibilitychange", handleVisibility);
      doc?.removeEventListener("focusin", handleFocusEvent);
      doc?.removeEventListener("focusout", handleFocusEvent);
      swTarget?.removeEventListener("message", handleSwMessage);
    },
  };
}

/**
 * Evaluates a one-shot snapshot read against the shared foreground resume tracker when no live
 * `StaleViewportGuard` subscription is currently active.
 */
export function isSnapshotUntypedStaleViewport(
  win: ForegroundWindowLike,
  doc: ActiveElementDocumentLike | null,
  isCurrentlyShrunk: boolean,
): boolean {
  ensureGlobalResumeTracker();
  const vv = win.visualViewport ?? null;
  if (vv === null) return false;
  if (isSamplePinchZoomed(vv) || !isCurrentlyShrunk) {
    globalResumeByViewport.delete(vv);
    return false;
  }
  const record = globalResumeByViewport.get(vv);
  if (record === undefined) return false;
  return !isTypableActiveElement(doc);
}

function readViewportSignature(win: ForegroundWindowLike): string {
  const vv = win.visualViewport ?? null;
  const inner = win.innerHeight ?? -1;
  if (vv === null) return `${String(inner)}:none`;
  return `${String(inner)}:${String(vv.height)}:${String(vv.offsetTop)}:${String(vv.scale ?? 1)}`;
}

function createForegroundSettleScheduler(
  win: ForegroundWindowLike,
  isInactive: () => boolean,
  onTick: () => void,
): { readonly restart: () => void; readonly cancel: () => void } {
  let cycleSeq = 0;
  let lastSignature = "";
  const timers = new Set<ReturnType<typeof globalThis.setTimeout>>();

  const cancel = (): void => {
    cycleSeq += 1;
    for (const handle of timers) globalThis.clearTimeout(handle);
    timers.clear();
  };

  const scheduleExtra = (seq: number, step: number): void => {
    if (step > MAX_EXTRA_SETTLE_TICKS) return;
    const handle = globalThis.setTimeout(() => {
      timers.delete(handle);
      if (seq !== cycleSeq || isInactive()) return;
      onTick();
      const nextSig = readViewportSignature(win);
      const changed = nextSig !== lastSignature;
      lastSignature = nextSig;
      if (changed) scheduleExtra(seq, step + 1);
    }, EXTRA_SETTLE_INTERVAL_MS);
    timers.add(handle);
  };

  const restart = (): void => {
    cancel();
    const seq = cycleSeq;
    lastSignature = readViewportSignature(win);
    const lastIdx = FOREGROUND_SETTLE_DELAYS_MS.length - 1;
    FOREGROUND_SETTLE_DELAYS_MS.forEach((delayMs, idx) => {
      const handle = globalThis.setTimeout(() => {
        timers.delete(handle);
        if (seq !== cycleSeq || isInactive()) return;
        onTick();
        const nextSig = readViewportSignature(win);
        const changed = nextSig !== lastSignature;
        lastSignature = nextSig;
        if (idx === lastIdx && changed) scheduleExtra(seq, 1);
      }, delayMs);
      timers.add(handle);
    });
  };

  return { restart, cancel };
}

/**
 * Subscribes to foreground return signals (`pageshow`, non-hidden `visibilitychange`,
 * `window` `focus`, and Service Worker `orca:navigate-alert` messages) and re-triggers
 * `onSettleTick` across staggered settle checks until the viewport metrics stabilize.
 */
export function subscribeForegroundResume(
  win: ForegroundWindowLike,
  doc: VisibilityDocumentLike | null,
  onResume: () => void,
  onSettleTick: () => void = onResume,
): () => void {
  ensureGlobalResumeTracker();
  let disposed = false;
  const isInactive = (): boolean => disposed || doc?.visibilityState === "hidden";
  const settleScheduler = createForegroundSettleScheduler(win, isInactive, onSettleTick);

  const triggerResume = (): void => {
    if (isInactive()) return;
    markGlobalUnverifiedViewport(win);
    settleScheduler.cancel();
    onResume();
    if (!isInactive()) settleScheduler.restart();
  };

  const handleVisibilityChange = (): void => {
    if (doc?.visibilityState === "hidden") {
      settleScheduler.cancel();
      return;
    }
    triggerResume();
  };

  const handleSwMessage = (event: Event): void => {
    const payload: unknown = Reflect.get(event, "data");
    if (typeof payload === "object" && payload !== null && Reflect.get(payload, "type") === "orca:navigate-alert") {
      triggerResume();
    }
  };

  const swTarget = resolveSwMessageTarget(win);
  win.addEventListener("pageshow", triggerResume);
  win.addEventListener("focus", triggerResume);
  doc?.addEventListener("visibilitychange", handleVisibilityChange);
  swTarget?.addEventListener("message", handleSwMessage);

  return (): void => {
    disposed = true;
    settleScheduler.cancel();
    win.removeEventListener("pageshow", triggerResume);
    win.removeEventListener("focus", triggerResume);
    doc?.removeEventListener("visibilitychange", handleVisibilityChange);
    swTarget?.removeEventListener("message", handleSwMessage);
  };
}
