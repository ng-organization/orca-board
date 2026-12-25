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

const FOREGROUND_SETTLE_DELAYS_MS = [120, 300, 600, 1_000, 1_500, 2_200, 3_000] as const;
const EXTRA_SETTLE_INTERVAL_MS = 400;
const MAX_EXTRA_SETTLE_TICKS = 5;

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
  let disposed = false;
  const isInactive = (): boolean => disposed || doc?.visibilityState === "hidden";
  const settleScheduler = createForegroundSettleScheduler(win, isInactive, onSettleTick);

  const triggerResume = (): void => {
    if (isInactive()) return;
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
