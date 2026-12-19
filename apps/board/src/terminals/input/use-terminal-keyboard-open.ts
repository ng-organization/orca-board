import { useSyncExternalStore } from "react";
import {
  computeDetailViewportMetrics,
  type ViewportWindowLike,
  type VisualViewportLike,
} from "../../pairing/shell/visual-viewport.ts";

function resolveVisualViewport(win: ViewportWindowLike): VisualViewportLike | null {
  return win.visualViewport ?? null;
}

function readViewportKeyboardOpen(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") return false;
  const vv = resolveVisualViewport(window);
  if (vv === null) return false;
  const layoutHeight = Math.max(window.innerHeight, document.documentElement.clientHeight);
  return computeDetailViewportMetrics({
    layoutHeight,
    visualHeight: vv.height,
    offsetTop: vv.offsetTop,
    scale: vv.scale ?? 1,
  }).keyboardOpen;
}

function subscribeViewportKeyboardOpen(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const vv = resolveVisualViewport(window);
  window.addEventListener("resize", onStoreChange);
  window.addEventListener("orientationchange", onStoreChange);
  vv?.addEventListener("resize", onStoreChange);
  vv?.addEventListener("scroll", onStoreChange);
  return (): void => {
    window.removeEventListener("resize", onStoreChange);
    window.removeEventListener("orientationchange", onStoreChange);
    vv?.removeEventListener("resize", onStoreChange);
    vv?.removeEventListener("scroll", onStoreChange);
  };
}

export function useTerminalKeyboardOpen(): boolean {
  return useSyncExternalStore(
    subscribeViewportKeyboardOpen,
    readViewportKeyboardOpen,
    () => false,
  );
}
