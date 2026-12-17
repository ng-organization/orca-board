import { useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";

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
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface ViewportWindowLike {
  readonly innerHeight: number; readonly scrollX?: number; readonly scrollY: number;
  readonly visualViewport?: VisualViewportLike | null;
  scrollTo(x: number, y: number): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  requestAnimationFrame?(callback: () => void): number;
  cancelAnimationFrame?(handle: number): void;
}

export interface BindDetailVisualViewportOptions {
  readonly onStateChange?: (state: DetailViewportStyleState) => void;
}

export interface DetailShellViewportBinding {
  readonly shellRef: RefObject<HTMLDivElement | null>; readonly isKeyboardOpen: boolean;
}

const INACTIVE_VIEWPORT_STATE: DetailViewportStyleState = {
  active: false, keyboardOpen: false, heightPx: null, offsetTopPx: 0,
};

function roundSubpixel(px: number): number { return Math.round(px * 100) / 100; }
function positiveFinite(value: number): number { return Number.isFinite(value) && value > 0 ? value : 0; }

function isPinchZoomScale(scale: number | undefined): boolean {
  return scale !== undefined && Number.isFinite(scale) && scale > PINCH_ZOOM_SCALE_THRESHOLD;
}

export function isPinchZoomed(win: ViewportWindowLike): boolean {
  const vv = win.visualViewport ?? null;
  return vv !== null && isPinchZoomScale(vv.scale);
}

export function computeDetailViewportMetrics(input: DetailViewportInput): DetailViewportStyleState {
  const { layoutHeight, visualHeight, offsetTop, scale } = input;
  if (!Number.isFinite(layoutHeight) || !Number.isFinite(visualHeight) || layoutHeight <= 0 || visualHeight <= 0 || isPinchZoomScale(scale)) {
    return INACTIVE_VIEWPORT_STATE;
  }
  const clampedHeight = roundSubpixel(Math.max(1, Math.min(layoutHeight, visualHeight)));
  const maxOffset = Math.max(0, layoutHeight - clampedHeight);
  const rawOffset = Number.isFinite(offsetTop) ? offsetTop : 0;
  const clampedOffset = roundSubpixel(Math.min(maxOffset, Math.max(0, rawOffset)));
  const heightShrink = layoutHeight - clampedHeight;
  const hasOffset = clampedOffset > OFFSET_TOP_EPSILON_PX;
  if (heightShrink <= HEIGHT_DIFF_EPSILON_PX && !hasOffset) return INACTIVE_VIEWPORT_STATE;
  return {
    active: true,
    keyboardOpen: heightShrink >= KEYBOARD_OCCLUSION_THRESHOLD_PX,
    heightPx: clampedHeight,
    offsetTopPx: hasOffset ? clampedOffset : 0,
  };
}

function resolveDetailLayoutHeight(shellEl: HTMLElement, win: ViewportWindowLike): number {
  const winHeight = positiveFinite(win.innerHeight);
  if (!shellEl.isConnected) return winHeight;
  const doc = shellEl.ownerDocument;
  if (doc.defaultView !== win) return winHeight;
  const docEl = doc.documentElement;
  const docClientHeight = positiveFinite(docEl.clientHeight);
  if (!shellEl.classList.contains(DETAIL_OPEN_CLASS)) return Math.max(winHeight, docClientHeight);
  const docBoxHeight = positiveFinite(docEl.getBoundingClientRect().height);
  const shellUnstyledHeight = shellEl.style.height === ""
    ? Math.max(positiveFinite(shellEl.getBoundingClientRect().height), positiveFinite(shellEl.offsetHeight), positiveFinite(shellEl.clientHeight))
    : 0;
  return Math.max(winHeight, docClientHeight, docBoxHeight, shellUnstyledHeight);
}

function setStyleProp(
  style: CSSStyleDeclaration,
  prop: "minHeight" | "height" | "maxHeight" | "position" | "top",
  value: string,
): void {
  if (style[prop] !== value) style[prop] = value;
}

function setKeyboardOpenClass(shellEl: HTMLElement, open: boolean): void {
  if (shellEl.classList.contains(KEYBOARD_OPEN_CLASS) !== open) shellEl.classList.toggle(KEYBOARD_OPEN_CLASS, open);
}

export function clearDetailShellViewportStyle(shellEl: HTMLElement): void {
  setStyleProp(shellEl.style, "minHeight", "");
  setStyleProp(shellEl.style, "height", "");
  setStyleProp(shellEl.style, "maxHeight", "");
  setStyleProp(shellEl.style, "position", "");
  setStyleProp(shellEl.style, "top", "");
  setKeyboardOpenClass(shellEl, false);
}

function resetWindowScrollIfNeeded(shellEl: HTMLElement, win: ViewportWindowLike): void {
  if (win.scrollY !== 0 || (win.scrollX ?? 0) !== 0) win.scrollTo(0, 0);
  if (!shellEl.isConnected) return;
  const doc = shellEl.ownerDocument;
  if (doc.defaultView !== win) return;
  if (doc.documentElement.scrollTop !== 0) doc.documentElement.scrollTop = 0;
  if (doc.scrollingElement !== null && doc.scrollingElement.scrollTop !== 0) doc.scrollingElement.scrollTop = 0;
}

export function syncDetailShellViewport(shellEl: HTMLElement, win: ViewportWindowLike): DetailViewportStyleState {
  if (isPinchZoomed(win)) {
    clearDetailShellViewportStyle(shellEl);
    return INACTIVE_VIEWPORT_STATE;
  }
  resetWindowScrollIfNeeded(shellEl, win);
  const vv = win.visualViewport ?? null;
  if (vv === null) {
    clearDetailShellViewportStyle(shellEl);
    return INACTIVE_VIEWPORT_STATE;
  }
  const state = computeDetailViewportMetrics({
    layoutHeight: resolveDetailLayoutHeight(shellEl, win),
    visualHeight: vv.height, offsetTop: vv.offsetTop, scale: vv.scale ?? 1,
  });
  if (!state.active || state.heightPx === null) {
    clearDetailShellViewportStyle(shellEl);
    return INACTIVE_VIEWPORT_STATE;
  }
  const heightCss = `${String(state.heightPx)}px`;
  setStyleProp(shellEl.style, "minHeight", "0");
  setStyleProp(shellEl.style, "height", heightCss);
  setStyleProp(shellEl.style, "maxHeight", heightCss);
  setStyleProp(shellEl.style, "position", state.offsetTopPx > 0 ? "relative" : "");
  setStyleProp(shellEl.style, "top", state.offsetTopPx > 0 ? `${String(state.offsetTopPx)}px` : "");
  setKeyboardOpenClass(shellEl, state.keyboardOpen);
  return state;
}

function createSettleFrameScheduler(
  win: ViewportWindowLike,
  onFrame: () => void,
): { readonly schedule: () => void; readonly cancel: () => void } {
  if (typeof win.requestAnimationFrame !== "function" || typeof win.cancelAnimationFrame !== "function") {
    return { schedule: () => undefined, cancel: () => undefined };
  }
  let pendingId: number | null = null;
  const cancel = (): void => {
    if (pendingId !== null && typeof win.cancelAnimationFrame === "function") {
      win.cancelAnimationFrame(pendingId);
      pendingId = null;
    }
  };
  const step = (remaining: number): void => {
    if (typeof win.requestAnimationFrame !== "function") return;
    pendingId = win.requestAnimationFrame(() => {
      pendingId = null;
      onFrame();
      if (remaining > 1) step(remaining - 1);
    });
  };
  return { schedule: () => { cancel(); step(SETTLE_ANIMATION_FRAMES); }, cancel };
}

function attachShellMutationObserver(shellEl: HTMLElement, onMutate: () => void): MutationObserver | null {
  if (typeof MutationObserver !== "function") return null;
  const observer = new MutationObserver(onMutate);
  observer.observe(shellEl, { attributes: true, attributeFilter: ["class"], childList: true, subtree: true });
  return observer;
}

export function bindDetailVisualViewport(
  shellEl: HTMLElement,
  win: ViewportWindowLike,
  options?: BindDetailVisualViewportOptions,
): () => void {
  let syncing = false;
  let lastKeyboardOpen: boolean | null = null;
  const notifyState = (state: DetailViewportStyleState): void => {
    if (options?.onStateChange === undefined || lastKeyboardOpen === state.keyboardOpen) return;
    lastKeyboardOpen = state.keyboardOpen;
    options.onStateChange(state);
  };
  const sync = (): void => {
    if (syncing) return;
    syncing = true;
    try { notifyState(syncDetailShellViewport(shellEl, win)); } finally { syncing = false; }
  };
  const settleFrames = createSettleFrameScheduler(win, sync);
  const syncWithSettle = (): void => { sync(); if (!isPinchZoomed(win)) settleFrames.schedule(); };

  sync();
  const vv = win.visualViewport ?? null;
  vv?.addEventListener("resize", syncWithSettle);
  vv?.addEventListener("scroll", syncWithSettle);
  win.addEventListener("resize", sync);
  win.addEventListener("orientationchange", sync);
  win.addEventListener("scroll", sync);
  shellEl.addEventListener("focusin", syncWithSettle);
  shellEl.addEventListener("focusout", syncWithSettle);
  shellEl.addEventListener("input", sync);
  const observer = attachShellMutationObserver(shellEl, sync);

  return () => {
    settleFrames.cancel();
    observer?.disconnect();
    vv?.removeEventListener("resize", syncWithSettle);
    vv?.removeEventListener("scroll", syncWithSettle);
    win.removeEventListener("resize", sync);
    win.removeEventListener("orientationchange", sync);
    win.removeEventListener("scroll", sync);
    shellEl.removeEventListener("focusin", syncWithSettle);
    shellEl.removeEventListener("focusout", syncWithSettle);
    shellEl.removeEventListener("input", sync);
    clearDetailShellViewportStyle(shellEl);
    notifyState(INACTIVE_VIEWPORT_STATE);
  };
}

export function isViewportLockedDetailOpen(params: {
  readonly isAuthenticated: boolean; readonly isWorkspaceReady: boolean; readonly isWideViewport: boolean;
  readonly hasSelection: boolean; readonly isDevicesOpen: boolean;
}): boolean {
  if (!params.isAuthenticated || !params.isWorkspaceReady) return false;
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
  readonly getSnapshot: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly set: (next: boolean) => void;
}

function createKeyboardOpenStore(): KeyboardOpenStore {
  let open = false;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => open,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    set: (next) => {
      if (open === next) return;
      open = next;
      for (const fn of [...listeners]) fn();
    },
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
  useLayoutEffect(() => {
    if (!active || shellRef.current === null || typeof window === "undefined") return;
    keyboardStore.set(syncDetailShellViewport(shellRef.current, window).keyboardOpen);
  });
  return { shellRef, isKeyboardOpen: active && rawKeyboardOpen };
}

export function useDetailVisualViewport(active: boolean): RefObject<HTMLDivElement | null> {
  return useDetailShellViewport(active).shellRef;
}
