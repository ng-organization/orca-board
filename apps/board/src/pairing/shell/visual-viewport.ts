import { useLayoutEffect, useRef, type RefObject } from "react";

export const KEYBOARD_OPEN_CLASS = "board-shell--keyboard-open";
const KEYBOARD_OCCLUSION_THRESHOLD_PX = 80;
const HEIGHT_DIFF_EPSILON_PX = 1;
const OFFSET_TOP_EPSILON_PX = 0.5;
const PINCH_ZOOM_SCALE_THRESHOLD = 1.01;

export interface DetailViewportInput {
  readonly layoutHeight: number;
  readonly visualHeight: number;
  readonly offsetTop: number;
  readonly scale: number;
}

export interface DetailViewportStyleState {
  readonly active: boolean;
  readonly keyboardOpen: boolean;
  readonly heightPx: number | null;
  readonly offsetTopPx: number;
}

export interface VisualViewportLike {
  readonly height: number;
  readonly offsetTop: number;
  readonly scale?: number;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface ViewportWindowLike {
  readonly innerHeight: number;
  readonly scrollX?: number;
  readonly scrollY: number;
  readonly visualViewport?: VisualViewportLike | null;
  scrollTo(x: number, y: number): void;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

const INACTIVE_VIEWPORT_STATE: DetailViewportStyleState = {
  active: false,
  keyboardOpen: false,
  heightPx: null,
  offsetTopPx: 0,
};

function roundSubpixel(px: number): number {
  return Math.round(px * 100) / 100;
}

function isPinchZoomScale(scale: number | undefined): boolean {
  return scale !== undefined && Number.isFinite(scale) && scale > PINCH_ZOOM_SCALE_THRESHOLD;
}

export function isPinchZoomed(win: ViewportWindowLike): boolean {
  const vv = win.visualViewport ?? null;
  return vv !== null && isPinchZoomScale(vv.scale);
}

export function computeDetailViewportMetrics(
  input: DetailViewportInput,
): DetailViewportStyleState {
  const { layoutHeight, visualHeight, offsetTop, scale } = input;
  if (
    !Number.isFinite(layoutHeight) ||
    !Number.isFinite(visualHeight) ||
    layoutHeight <= 0 ||
    visualHeight <= 0 ||
    isPinchZoomScale(scale)
  ) {
    return INACTIVE_VIEWPORT_STATE;
  }

  const clampedHeight = roundSubpixel(Math.max(1, Math.min(layoutHeight, visualHeight)));
  const maxOffset = Math.max(0, layoutHeight - clampedHeight);
  const rawOffset = Number.isFinite(offsetTop) ? offsetTop : 0;
  const clampedOffset = roundSubpixel(Math.min(maxOffset, Math.max(0, rawOffset)));
  const heightShrink = layoutHeight - clampedHeight;
  const hasOffset = clampedOffset > OFFSET_TOP_EPSILON_PX;
  if (heightShrink <= HEIGHT_DIFF_EPSILON_PX && !hasOffset) {
    return INACTIVE_VIEWPORT_STATE;
  }

  const offsetTopPx = hasOffset ? clampedOffset : 0;
  return {
    active: true,
    keyboardOpen: heightShrink >= KEYBOARD_OCCLUSION_THRESHOLD_PX,
    heightPx: clampedHeight,
    offsetTopPx,
  };
}

export function clearDetailShellViewportStyle(shellEl: HTMLElement): void {
  shellEl.style.minHeight = "";
  shellEl.style.height = "";
  shellEl.style.maxHeight = "";
  shellEl.style.position = "";
  shellEl.style.top = "";
  shellEl.classList.remove(KEYBOARD_OPEN_CLASS);
}

function resetWindowScrollIfNeeded(win: ViewportWindowLike): void {
  if (win.scrollY !== 0 || (win.scrollX ?? 0) !== 0) {
    win.scrollTo(0, 0);
  }
}

export function syncDetailShellViewport(
  shellEl: HTMLElement,
  win: ViewportWindowLike,
): DetailViewportStyleState {
  if (isPinchZoomed(win)) {
    clearDetailShellViewportStyle(shellEl);
    return INACTIVE_VIEWPORT_STATE;
  }
  resetWindowScrollIfNeeded(win);
  const vv = win.visualViewport ?? null;
  if (vv === null) {
    clearDetailShellViewportStyle(shellEl);
    return INACTIVE_VIEWPORT_STATE;
  }

  const state = computeDetailViewportMetrics({
    layoutHeight: win.innerHeight,
    visualHeight: vv.height,
    offsetTop: vv.offsetTop,
    scale: vv.scale ?? 1,
  });
  if (!state.active || state.heightPx === null) {
    clearDetailShellViewportStyle(shellEl);
    return INACTIVE_VIEWPORT_STATE;
  }

  const heightCss = `${String(state.heightPx)}px`;
  shellEl.style.minHeight = "0";
  shellEl.style.height = heightCss;
  shellEl.style.maxHeight = heightCss;
  shellEl.style.position = state.offsetTopPx > 0 ? "relative" : "";
  shellEl.style.top = state.offsetTopPx > 0 ? `${String(state.offsetTopPx)}px` : "";
  shellEl.classList.toggle(KEYBOARD_OPEN_CLASS, state.keyboardOpen);
  return state;
}

export function bindDetailVisualViewport(
  shellEl: HTMLElement,
  win: ViewportWindowLike,
): () => void {
  let resettingScroll = false;
  const sync = (): void => {
    resettingScroll = true;
    try {
      syncDetailShellViewport(shellEl, win);
    } finally {
      resettingScroll = false;
    }
  };
  const onWindowScroll = (): void => {
    if (resettingScroll || isPinchZoomed(win)) return;
    resettingScroll = true;
    try {
      resetWindowScrollIfNeeded(win);
    } finally {
      resettingScroll = false;
    }
  };

  sync();
  const vv = win.visualViewport ?? null;
  vv?.addEventListener("resize", sync);
  vv?.addEventListener("scroll", sync);
  win.addEventListener("resize", sync);
  win.addEventListener("orientationchange", sync);
  win.addEventListener("scroll", onWindowScroll);

  return () => {
    vv?.removeEventListener("resize", sync);
    vv?.removeEventListener("scroll", sync);
    win.removeEventListener("resize", sync);
    win.removeEventListener("orientationchange", sync);
    win.removeEventListener("scroll", onWindowScroll);
    clearDetailShellViewportStyle(shellEl);
  };
}

export function isViewportLockedDetailOpen(params: {
  readonly isAuthenticated: boolean;
  readonly isWorkspaceReady: boolean;
  readonly isWideViewport: boolean;
  readonly hasSelection: boolean;
  readonly isDevicesOpen: boolean;
}): boolean {
  if (!params.isAuthenticated || !params.isWorkspaceReady) return false;
  return params.isWideViewport
    ? params.hasSelection || params.isDevicesOpen
    : params.hasSelection && !params.isDevicesOpen;
}

export function useDetailVisualViewport(
  active: boolean,
): RefObject<HTMLDivElement | null> {
  const shellRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const shellEl = shellRef.current;
    if (shellEl === null || typeof window === "undefined") return;
    if (!active) {
      clearDetailShellViewportStyle(shellEl);
      return;
    }
    return bindDetailVisualViewport(shellEl, window);
  }, [active]);
  return shellRef;
}
