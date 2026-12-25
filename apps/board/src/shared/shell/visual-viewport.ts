import { useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { isTypableActiveElement, subscribeForegroundResume } from "./foreground-resume.ts";

export const KEYBOARD_OPEN_CLASS = "board-shell--keyboard-open";
const DETAIL_OPEN_CLASS = "board-shell--detail-open";
const OFFLINE_CLASS = "board-shell--offline";
const KEYBOARD_OCCLUSION_THRESHOLD_PX = 80;
const HEIGHT_DIFF_EPSILON_PX = 1;
const OFFSET_TOP_EPSILON_PX = 0.5;
const PINCH_ZOOM_SCALE_THRESHOLD = 1.01;
const SETTLE_ANIMATION_FRAMES = 2;

export interface DetailViewportInput {
  readonly layoutHeight: number; readonly visualHeight: number; readonly offsetTop: number; readonly scale: number;
}
export interface DetailViewportStyleState {
  readonly active: boolean; readonly keyboardOpen: boolean; readonly heightPx: number | null; readonly offsetTopPx: number;
}
export interface VisualViewportLike {
  readonly height: number; readonly offsetTop: number; readonly scale?: number;
  addEventListener(type: string, listener: () => void): void; removeEventListener(type: string, listener: () => void): void;
}
export interface ViewportWindowLike {
  readonly innerHeight: number; readonly innerWidth?: number; readonly scrollX?: number; readonly scrollY: number;
  readonly visualViewport?: VisualViewportLike | null;
  scrollTo(x: number, y: number): void;
  addEventListener(type: string, listener: () => void): void; removeEventListener(type: string, listener: () => void): void;
  requestAnimationFrame?(callback: () => void): number; cancelAnimationFrame?(handle: number): void;
}
export interface BindDetailVisualViewportOptions { readonly onStateChange?: (state: DetailViewportStyleState) => void; }
export interface DetailShellViewportBinding { readonly shellRef: RefObject<HTMLDivElement | null>; readonly isKeyboardOpen: boolean; }

interface NaturalShellHeightCache {
  naturalHeight: number; appliedHeightCss: string;
  winInnerHeight: number; winInnerWidth: number | undefined; docClientHeight: number; invalidated: boolean;
}

const INACTIVE_VIEWPORT_STATE: DetailViewportStyleState = { active: false, keyboardOpen: false, heightPx: null, offsetTopPx: 0 };
const naturalShellHeightMap = new WeakMap<HTMLElement, NaturalShellHeightCache>();

function roundSubpixel(px: number): number { return Math.round(px * 100) / 100; }
function positiveFinite(value: number): number { return Number.isFinite(value) && value > 0 ? value : 0; }
function isPinchZoomScale(scale: number | undefined): boolean {
  return scale !== undefined && Number.isFinite(scale) && scale > PINCH_ZOOM_SCALE_THRESHOLD;
}

export function isPinchZoomed(win: ViewportWindowLike): boolean {
  return isPinchZoomScale(win.visualViewport?.scale);
}

export function computeDetailViewportMetrics(input: DetailViewportInput): DetailViewportStyleState {
  const { layoutHeight, visualHeight, offsetTop, scale } = input;
  if (!Number.isFinite(layoutHeight) || !Number.isFinite(visualHeight) || layoutHeight <= 0 || visualHeight <= 0 || isPinchZoomScale(scale)) {
    return INACTIVE_VIEWPORT_STATE;
  }
  const clampedHeight = roundSubpixel(Math.max(1, Math.min(layoutHeight, visualHeight)));
  const heightShrink = layoutHeight - clampedHeight;
  const clampedOffset = roundSubpixel(Math.min(Math.max(0, heightShrink), positiveFinite(offsetTop)));
  const hasOffset = clampedOffset > OFFSET_TOP_EPSILON_PX;
  if (heightShrink <= HEIGHT_DIFF_EPSILON_PX && !hasOffset) return INACTIVE_VIEWPORT_STATE;
  return {
    active: true, keyboardOpen: heightShrink >= KEYBOARD_OCCLUSION_THRESHOLD_PX,
    heightPx: clampedHeight, offsetTopPx: hasOffset ? clampedOffset : 0,
  };
}

function measureShellBoxHeight(shellEl: HTMLElement): number {
  return Math.max(
    positiveFinite(shellEl.getBoundingClientRect().height),
    positiveFinite(shellEl.offsetHeight),
    positiveFinite(shellEl.clientHeight),
  );
}

/** 只带外壳的类名、不带行内高度的空元素：高度规则跟真外壳同一套，不占位置、看不见、读屏软件读不到。 */
function createShellHeightProbe(shellEl: HTMLElement): HTMLElement {
  const probe = shellEl.ownerDocument.createElement("div");
  probe.className = shellEl.className;
  probe.setAttribute("aria-hidden", "true");
  probe.style.position = "fixed"; probe.style.top = "0"; probe.style.left = "0";
  probe.style.visibility = "hidden"; probe.style.pointerEvents = "none";
  return probe;
}

/**
 * 量「没有行内高度时外壳多高」。不许为了量去动真外壳的样式：外壳一变高，对话区的 scrollTop 就被浏览器夹小，改回来也不恢复（#1194）。
 * 量具放在 body 末尾、同一个同步任务里拿掉，外壳上的 MutationObserver 看不到它，别处按类名找外壳也碰不到它。
 */
function sampleUnstyledShellHeight(shellEl: HTMLElement): number {
  const probe = createShellHeightProbe(shellEl);
  try {
    shellEl.ownerDocument.body.append(probe);
    return measureShellBoxHeight(probe);
  } finally { probe.remove(); }
}

function invalidateNaturalShellHeight(shellEl: HTMLElement): void {
  const cached = naturalShellHeightMap.get(shellEl);
  if (cached !== undefined) cached.invalidated = true;
}

function resolveNaturalShellHeight(shellEl: HTMLElement, win: ViewportWindowLike, winHeight: number, docClientHeight: number): number {
  const currentInlineHeight = shellEl.style.height;
  const cached = naturalShellHeightMap.get(shellEl);
  if (currentInlineHeight === "") {
    const measured = measureShellBoxHeight(shellEl);
    naturalShellHeightMap.set(shellEl, {
      naturalHeight: measured, appliedHeightCss: "",
      winInnerHeight: winHeight, winInnerWidth: win.innerWidth, docClientHeight, invalidated: false,
    });
    return measured;
  }
  if (cached === undefined || currentInlineHeight !== cached.appliedHeightCss) return 0;
  const envChanged = cached.invalidated || cached.winInnerHeight !== winHeight
    || cached.winInnerWidth !== win.innerWidth || cached.docClientHeight !== docClientHeight;
  if (!envChanged) return cached.naturalHeight;
  const measured = sampleUnstyledShellHeight(shellEl);
  cached.naturalHeight = measured; cached.winInnerHeight = winHeight;
  cached.winInnerWidth = win.innerWidth; cached.docClientHeight = docClientHeight; cached.invalidated = false;
  return measured;
}

function resolveDetailLayoutHeight(shellEl: HTMLElement, win: ViewportWindowLike): number {
  const winHeight = positiveFinite(win.innerHeight);
  if (!shellEl.isConnected) return winHeight;
  const docEl = shellEl.ownerDocument.documentElement;
  const docClientHeight = positiveFinite(docEl.clientHeight);
  if (!shellEl.classList.contains(DETAIL_OPEN_CLASS)) {
    naturalShellHeightMap.delete(shellEl);
    return Math.max(winHeight, docClientHeight);
  }
  const docBoxHeight = positiveFinite(docEl.getBoundingClientRect().height);
  return Math.max(winHeight, docClientHeight, docBoxHeight, resolveNaturalShellHeight(shellEl, win, winHeight, docClientHeight));
}

function setStyleProp(style: CSSStyleDeclaration, prop: "minHeight" | "height" | "maxHeight" | "position" | "top", value: string): void {
  if (style[prop] !== value) style[prop] = value;
}
function setKeyboardOpenClass(shellEl: HTMLElement, open: boolean): void {
  if (shellEl.classList.contains(KEYBOARD_OPEN_CLASS) !== open) shellEl.classList.toggle(KEYBOARD_OPEN_CLASS, open);
}

export function clearDetailShellViewportStyle(shellEl: HTMLElement): void {
  setStyleProp(shellEl.style, "minHeight", ""); setStyleProp(shellEl.style, "height", "");
  setStyleProp(shellEl.style, "maxHeight", ""); setStyleProp(shellEl.style, "position", ""); setStyleProp(shellEl.style, "top", "");
  setKeyboardOpenClass(shellEl, false);
  naturalShellHeightMap.delete(shellEl);
}

function resetWindowScrollIfNeeded(shellEl: HTMLElement, win: ViewportWindowLike): void {
  if (win.scrollY !== 0 || (win.scrollX ?? 0) !== 0) win.scrollTo(0, 0);
  if (!shellEl.isConnected) return;
  const doc = shellEl.ownerDocument;
  if (doc.defaultView !== win) return;
  if (doc.documentElement.scrollTop !== 0) doc.documentElement.scrollTop = 0;
  if (doc.scrollingElement !== null && doc.scrollingElement.scrollTop !== 0) doc.scrollingElement.scrollTop = 0;
}

function recordAppliedShellHeight(shellEl: HTMLElement, win: ViewportWindowLike, heightCss: string): void {
  const cached = naturalShellHeightMap.get(shellEl);
  if (cached !== undefined) { cached.appliedHeightCss = heightCss; return; }
  naturalShellHeightMap.set(shellEl, {
    naturalHeight: 0, appliedHeightCss: heightCss,
    winInnerHeight: positiveFinite(win.innerHeight), winInnerWidth: win.innerWidth, docClientHeight: 0, invalidated: true,
  });
}

function applyDetailShellViewport(
  shellEl: HTMLElement,
  win: ViewportWindowLike,
  suppressUntypedShrink: boolean,
): { readonly state: DetailViewportStyleState; readonly keepStaleSuppression: boolean } {
  if (isPinchZoomed(win)) {
    clearDetailShellViewportStyle(shellEl);
    return { state: INACTIVE_VIEWPORT_STATE, keepStaleSuppression: false };
  }
  resetWindowScrollIfNeeded(shellEl, win);
  const vv = win.visualViewport ?? null;
  if (vv === null) {
    clearDetailShellViewportStyle(shellEl);
    return { state: INACTIVE_VIEWPORT_STATE, keepStaleSuppression: false };
  }
  const rawState = computeDetailViewportMetrics({
    layoutHeight: resolveDetailLayoutHeight(shellEl, win),
    visualHeight: vv.height,
    offsetTop: vv.offsetTop,
    scale: vv.scale ?? 1,
  });
  if (!rawState.active || rawState.heightPx === null) {
    clearDetailShellViewportStyle(shellEl);
    return { state: INACTIVE_VIEWPORT_STATE, keepStaleSuppression: false };
  }
  if (suppressUntypedShrink && !isTypableActiveElement(shellEl.ownerDocument)) {
    clearDetailShellViewportStyle(shellEl);
    return { state: INACTIVE_VIEWPORT_STATE, keepStaleSuppression: true };
  }
  const heightCss = `${String(rawState.heightPx)}px`;
  setStyleProp(shellEl.style, "minHeight", "0");
  setStyleProp(shellEl.style, "height", heightCss);
  setStyleProp(shellEl.style, "maxHeight", heightCss);
  setStyleProp(shellEl.style, "position", rawState.offsetTopPx > 0 ? "relative" : "");
  setStyleProp(shellEl.style, "top", rawState.offsetTopPx > 0 ? `${String(rawState.offsetTopPx)}px` : "");
  setKeyboardOpenClass(shellEl, rawState.keyboardOpen);
  recordAppliedShellHeight(shellEl, win, heightCss);
  return { state: rawState, keepStaleSuppression: false };
}

export function syncDetailShellViewport(shellEl: HTMLElement, win: ViewportWindowLike): DetailViewportStyleState {
  return applyDetailShellViewport(shellEl, win, false).state;
}

function createSettleFrameScheduler(
  win: ViewportWindowLike,
  onFrame: () => void,
): { readonly schedule: () => void; readonly cancel: () => void } {
  if (typeof win.requestAnimationFrame !== "function" || typeof win.cancelAnimationFrame !== "function") {
    return { schedule: () => undefined, cancel: () => undefined };
  }
  const raf = win.requestAnimationFrame.bind(win), caf = win.cancelAnimationFrame.bind(win);
  let generation = 0, pendingId: number | null = null;
  const cancel = (): void => {
    generation += 1;
    if (pendingId !== null) { const id = pendingId; pendingId = null; caf(id); }
  };
  const step = (expectedGen: number, remaining: number): void => {
    pendingId = raf(() => {
      if (generation !== expectedGen) return;
      pendingId = null;
      onFrame();
      if (generation === expectedGen && remaining > 1) step(expectedGen, remaining - 1);
    });
  };
  return { schedule: () => { cancel(); step(generation, SETTLE_ANIMATION_FRAMES); }, cancel };
}

function attachShellMutationObservers(shellEl: HTMLElement, onSelfClassMutate: () => void, onSubtreeChildMutate: () => void): () => void {
  if (typeof MutationObserver !== "function") return () => undefined;
  const selfClassObserver = new MutationObserver(onSelfClassMutate);
  selfClassObserver.observe(shellEl, { attributes: true, attributeFilter: ["class"] });
  const subtreeChildObserver = new MutationObserver(onSubtreeChildMutate);
  subtreeChildObserver.observe(shellEl, { childList: true, subtree: true });
  return () => { selfClassObserver.disconnect(); subtreeChildObserver.disconnect(); };
}

interface ViewportEventHandlers {
  readonly onSync: () => void;
  readonly onSyncWithSettle: () => void;
  readonly onVisualViewportResize: () => void;
  readonly onWindowGeometryChange: () => void;
  readonly onSelfClassMutate: () => void;
}

function attachViewportListeners(shellEl: HTMLElement, win: ViewportWindowLike, handlers: ViewportEventHandlers): () => void {
  const vv = win.visualViewport ?? null;
  vv?.addEventListener("resize", handlers.onVisualViewportResize);
  vv?.addEventListener("scroll", handlers.onSyncWithSettle);
  win.addEventListener("resize", handlers.onWindowGeometryChange); win.addEventListener("orientationchange", handlers.onWindowGeometryChange);
  win.addEventListener("scroll", handlers.onSync);
  shellEl.addEventListener("focusin", handlers.onSyncWithSettle); shellEl.addEventListener("focusout", handlers.onSyncWithSettle);
  shellEl.addEventListener("input", handlers.onSync);
  const disconnectObservers = attachShellMutationObservers(shellEl, handlers.onSelfClassMutate, handlers.onSync);
  return () => {
    disconnectObservers();
    vv?.removeEventListener("resize", handlers.onVisualViewportResize);
    vv?.removeEventListener("scroll", handlers.onSyncWithSettle);
    win.removeEventListener("resize", handlers.onWindowGeometryChange); win.removeEventListener("orientationchange", handlers.onWindowGeometryChange);
    win.removeEventListener("scroll", handlers.onSync);
    shellEl.removeEventListener("focusin", handlers.onSyncWithSettle); shellEl.removeEventListener("focusout", handlers.onSyncWithSettle);
    shellEl.removeEventListener("input", handlers.onSync);
  };
}

export function bindDetailVisualViewport(
  shellEl: HTMLElement,
  win: ViewportWindowLike,
  options?: BindDetailVisualViewportOptions,
): () => void {
  let syncing = false;
  let detached = false;
  let staleUntilResize = false;
  let lastSyncedClassName = shellEl.className;
  function sync(): void {
    if (syncing || detached) return;
    syncing = true;
    try {
      if (isPinchZoomed(win)) settleFrames.cancel();
      const result = applyDetailShellViewport(shellEl, win, staleUntilResize);
      staleUntilResize = result.keepStaleSuppression;
      options?.onStateChange?.(result.state);
      lastSyncedClassName = shellEl.className;
    } finally {
      syncing = false;
    }
  }
  const settleFrames = createSettleFrameScheduler(win, sync);
  const syncWithSettle = (): void => {
    sync();
    if (detached || isPinchZoomed(win)) { settleFrames.cancel(); return; }
    settleFrames.schedule();
  };
  const onVisualViewportResize = (): void => {
    staleUntilResize = false;
    syncWithSettle();
  };
  const syncOnWindowGeometryChange = (): void => { invalidateNaturalShellHeight(shellEl); sync(); };
  const onSelfClassMutate = (): void => { if (shellEl.className !== lastSyncedClassName) sync(); };
  const remeasureOnForeground = (): void => {
    invalidateNaturalShellHeight(shellEl);
    syncWithSettle();
  };
  const handleForegroundResume = (): void => {
    staleUntilResize = !isTypableActiveElement(shellEl.ownerDocument);
    remeasureOnForeground();
  };

  sync();
  const detachListeners = attachViewportListeners(shellEl, win, {
    onSync: sync,
    onSyncWithSettle: syncWithSettle,
    onVisualViewportResize,
    onWindowGeometryChange: syncOnWindowGeometryChange,
    onSelfClassMutate,
  });
  const unsubscribeForeground = subscribeForegroundResume(
    win,
    shellEl.ownerDocument,
    handleForegroundResume,
    remeasureOnForeground,
  );
  return () => {
    if (detached) return;
    detached = true;
    settleFrames.cancel();
    unsubscribeForeground();
    detachListeners();
    clearDetailShellViewportStyle(shellEl);
    options?.onStateChange?.(INACTIVE_VIEWPORT_STATE);
  };
}

export function isViewportLockedDetailOpen(params: {
  readonly isAuthenticated: boolean; readonly isWorkspaceReady: boolean; readonly isWideViewport: boolean;
  readonly hasSelection: boolean; readonly isDevicesOpen: boolean; readonly hasMainSubpageOpen?: boolean;
}): boolean {
  if (!params.isAuthenticated || !params.isWorkspaceReady) return false;
  if (params.hasMainSubpageOpen === true) return true;
  return params.isWideViewport ? params.hasSelection || params.isDevicesOpen : params.hasSelection && !params.isDevicesOpen;
}

export function formatBoardShellClassName(params: {
  readonly detailOpen: boolean; readonly keyboardOpen: boolean; readonly offline: boolean;
}): string {
  const classes = ["board-shell"];
  if (params.detailOpen) classes.push(DETAIL_OPEN_CLASS);
  if (params.detailOpen && params.keyboardOpen) classes.push(KEYBOARD_OPEN_CLASS);
  if (params.offline) classes.push(OFFLINE_CLASS);
  return classes.join(" ");
}

interface KeyboardOpenStore {
  readonly getSnapshot: () => boolean; readonly subscribe: (listener: () => void) => () => void; readonly set: (next: boolean) => void;
}

function createKeyboardOpenStore(): KeyboardOpenStore {
  let open = false;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => open,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    set: (next) => { if (open === next) return; open = next; for (const fn of [...listeners]) fn(); },
  };
}

export function useDetailShellViewport(active: boolean): DetailShellViewportBinding {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [keyboardStore] = useState<KeyboardOpenStore>(createKeyboardOpenStore);
  const rawKeyboardOpen = useSyncExternalStore(keyboardStore.subscribe, keyboardStore.getSnapshot, () => false);
  useLayoutEffect(() => {
    const shellEl = shellRef.current;
    if (shellEl === null || typeof window === "undefined") return;
    if (!active) { clearDetailShellViewportStyle(shellEl); keyboardStore.set(false); return; }
    return bindDetailVisualViewport(shellEl, window, { onStateChange: (state) => { keyboardStore.set(state.keyboardOpen); } });
  }, [active, keyboardStore]);
  return { shellRef, isKeyboardOpen: active && rawKeyboardOpen };
}

export function useDetailVisualViewport(active: boolean): RefObject<HTMLDivElement | null> {
  return useDetailShellViewport(active).shellRef;
}
