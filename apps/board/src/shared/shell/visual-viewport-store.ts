import { isTypableActiveElement, subscribeForegroundResume } from "./foreground-resume.ts";
import {
  computeDetailViewportMetrics,
  isPinchZoomed,
  type DetailViewportStyleState,
  type ViewportWindowLike,
  type VisualViewportLike,
} from "./visual-viewport.ts";

const INACTIVE_WINDOW_VIEWPORT_STATE: DetailViewportStyleState = {
  active: false,
  keyboardOpen: false,
  heightPx: null,
  offsetTopPx: 0,
};

const staleAfterResumeViewports = new WeakSet<VisualViewportLike>();
let activeWindowSubscriberCount = 0;

function updateResumeStaleMark(win: ViewportWindowLike, doc: Document | null, markOnUntyped: boolean): void {
  const currentVv = win.visualViewport ?? null;
  if (currentVv === null) return;
  if (isPinchZoomed(win) || isTypableActiveElement(doc)) {
    staleAfterResumeViewports.delete(currentVv);
    return;
  }
  if (markOnUntyped) {
    staleAfterResumeViewports.add(currentVv);
  }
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
  if (!state.active) {
    staleAfterResumeViewports.delete(vv);
    return state;
  }
  if (staleAfterResumeViewports.has(vv)) {
    if (isTypableActiveElement(document)) {
      staleAfterResumeViewports.delete(vv);
      return state;
    }
    return INACTIVE_WINDOW_VIEWPORT_STATE;
  }
  return state;
}

export function subscribeWindowViewport(onStoreChange: () => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const win: ViewportWindowLike = window;
  const doc = typeof document !== "undefined" ? document : null;
  const vv = win.visualViewport ?? null;
  activeWindowSubscriberCount += 1;

  const handleForegroundResume = (): void => {
    updateResumeStaleMark(win, doc, true);
    onStoreChange();
  };
  const handleFocusIn = (): void => {
    updateResumeStaleMark(win, doc, false);
    onStoreChange();
  };
  const handleVvResize = (): void => {
    if (vv !== null) staleAfterResumeViewports.delete(vv);
    onStoreChange();
  };

  const unsubscribeForeground = subscribeForegroundResume(
    win,
    doc,
    handleForegroundResume,
    onStoreChange,
  );
  win.addEventListener("resize", onStoreChange);
  win.addEventListener("orientationchange", onStoreChange);
  doc?.addEventListener("focusin", handleFocusIn);
  doc?.addEventListener("focusout", onStoreChange);
  vv?.addEventListener("resize", handleVvResize);
  vv?.addEventListener("scroll", onStoreChange);

  let unsubscribed = false;
  return (): void => {
    if (unsubscribed) return;
    unsubscribed = true;
    activeWindowSubscriberCount = Math.max(0, activeWindowSubscriberCount - 1);
    if (activeWindowSubscriberCount === 0 && vv !== null) {
      staleAfterResumeViewports.delete(vv);
    }
    unsubscribeForeground();
    win.removeEventListener("resize", onStoreChange);
    win.removeEventListener("orientationchange", onStoreChange);
    doc?.removeEventListener("focusin", handleFocusIn);
    doc?.removeEventListener("focusout", onStoreChange);
    vv?.removeEventListener("resize", handleVvResize);
    vv?.removeEventListener("scroll", onStoreChange);
  };
}
