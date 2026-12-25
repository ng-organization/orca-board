import { subscribeForegroundResume } from "./foreground-resume.ts";
import { computeDetailViewportMetrics, type DetailViewportStyleState, type ViewportWindowLike } from "./visual-viewport.ts";

/** Reads how much of the page the soft keyboard leaves visible right now. */
export function readWindowViewportState(): DetailViewportStyleState | null {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  const win: ViewportWindowLike = window;
  const vv = win.visualViewport ?? null;
  if (vv === null) return null;
  return computeDetailViewportMetrics({
    layoutHeight: Math.max(win.innerHeight, document.documentElement.clientHeight),
    visualHeight: vv.height,
    offsetTop: vv.offsetTop,
    scale: vv.scale ?? 1,
  });
}

export function subscribeWindowViewport(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const win: ViewportWindowLike = window;
  const doc = typeof document !== "undefined" ? document : null;
  const vv = win.visualViewport ?? null;
  const unsubscribeForeground = subscribeForegroundResume(win, doc, onStoreChange);
  win.addEventListener("resize", onStoreChange);
  win.addEventListener("orientationchange", onStoreChange);
  vv?.addEventListener("resize", onStoreChange);
  vv?.addEventListener("scroll", onStoreChange);
  return (): void => {
    unsubscribeForeground();
    win.removeEventListener("resize", onStoreChange);
    win.removeEventListener("orientationchange", onStoreChange);
    vv?.removeEventListener("resize", onStoreChange);
    vv?.removeEventListener("scroll", onStoreChange);
  };
}
