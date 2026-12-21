import { useEffect } from "react";

export const SCROLLBAR_ACTIVITY_ATTR = "data-scrolling";
export const SCROLLBAR_ACTIVITY_IDLE_MS = 900;

function resolveScrollTarget(target: EventTarget | null, doc: Document): HTMLElement | null {
  if (target === doc) {
    return doc.scrollingElement instanceof HTMLElement ? doc.scrollingElement : null;
  }
  return target instanceof HTMLElement ? target : null;
}

/**
 * Binds a single capture/passive scroll listener on `doc` that marks active scroll containers
 * with `data-scrolling="true"` and removes the attribute after `idleMs` of inactivity.
 */
function bindScrollbarActivity(doc: Document, idleMs = SCROLLBAR_ACTIVITY_IDLE_MS): () => void {
  const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

  const handleScroll = (event: Event): void => {
    const element = resolveScrollTarget(event.target, doc);
    if (element === null) return;
    const existing = timers.get(element);
    if (existing !== undefined) clearTimeout(existing);
    element.setAttribute(SCROLLBAR_ACTIVITY_ATTR, "true");
    const timer = setTimeout(() => {
      timers.delete(element);
      element.removeAttribute(SCROLLBAR_ACTIVITY_ATTR);
    }, idleMs);
    timers.set(element, timer);
  };

  doc.addEventListener("scroll", handleScroll, { capture: true, passive: true });
  return () => {
    doc.removeEventListener("scroll", handleScroll, true);
    for (const [element, timer] of timers) {
      clearTimeout(timer);
      element.removeAttribute(SCROLLBAR_ACTIVITY_ATTR);
    }
    timers.clear();
  };
}

/** React hook wrapper around `bindScrollbarActivity` for the document root. */
export function useScrollbarActivity(idleMs = SCROLLBAR_ACTIVITY_IDLE_MS): void {
  useEffect(() => {
    if (typeof document === "undefined") return;
    return bindScrollbarActivity(document, idleMs);
  }, [idleMs]);
}
