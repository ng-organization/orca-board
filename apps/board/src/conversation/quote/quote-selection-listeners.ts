import { getVisualViewport } from "../messages/quote-selection-dom.ts";

export interface SelectionHandlers {
  readonly onSelectionChange: () => void;
  readonly onMouseUp: (event: MouseEvent) => void;
  readonly onOutsideDown: (event: Event) => void;
  readonly onRelease: (event: Event) => void;
  readonly onKeyDown: (event: KeyboardEvent) => void;
  readonly onReposition: () => void;
}

export interface TouchHoldHandlers {
  readonly onTouchStart: (target: EventTarget | null, isFirstTouch: boolean) => void;
  readonly onTouchPointerDown: (target: EventTarget | null, pointerId: number, isPrimary: boolean) => void;
  readonly onTouchMove: () => void;
  readonly onTouchPointerEnd: (pointerId: number) => void;
  readonly onTouchAllReleased: () => void;
}

export function attachSelectionListeners(scroller: HTMLDivElement | null, handlers: SelectionHandlers): () => void {
  const vv = getVisualViewport();
  const apply = (on: boolean): void => {
    const doc = <K extends keyof DocumentEventMap>(type: K, listener: (ev: DocumentEventMap[K]) => void): void => {
      if (on) document.addEventListener(type, listener);
      else document.removeEventListener(type, listener);
    };
    const method = on ? "addEventListener" : "removeEventListener";
    const opts = on ? { passive: true } : undefined;
    doc("selectionchange", handlers.onSelectionChange);
    doc("mouseup", handlers.onMouseUp);
    doc("pointerdown", handlers.onOutsideDown);
    doc("mousedown", handlers.onOutsideDown);
    doc("pointerup", handlers.onRelease);
    doc("touchend", handlers.onRelease);
    doc("pointercancel", handlers.onRelease);
    doc("touchcancel", handlers.onRelease);
    doc("keydown", handlers.onKeyDown);
    window[method]("scroll", handlers.onReposition, opts);
    window[method]("resize", handlers.onReposition, opts);
    scroller?.[method]("scroll", handlers.onReposition, opts);
    vv?.[method]("resize", handlers.onReposition);
    vv?.[method]("scroll", handlers.onReposition);
  };
  apply(true);
  return () => { apply(false); };
}

export function attachTouchHoldListeners(handlers: TouchHoldHandlers): () => void {
  const onTouchStart = (event: TouchEvent): void => {
    handlers.onTouchStart(event.target, event.touches.length <= 1);
  };
  const onTouchEnd = (event: TouchEvent): void => { if (event.touches.length === 0) handlers.onTouchAllReleased(); };
  const onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === "touch") handlers.onTouchPointerDown(event.target, event.pointerId, event.isPrimary);
  };
  const onPointerMove = (event: PointerEvent): void => { if (event.pointerType === "touch") handlers.onTouchMove(); };
  const onPointerEnd = (event: PointerEvent): void => {
    if (event.pointerType === "touch") handlers.onTouchPointerEnd(event.pointerId);
  };
  const apply = (on: boolean): void => {
    const doc = <K extends keyof DocumentEventMap>(type: K, listener: (ev: DocumentEventMap[K]) => void): void => {
      if (on) document.addEventListener(type, listener, { passive: true });
      else document.removeEventListener(type, listener);
    };
    doc("touchstart", onTouchStart);
    doc("touchmove", handlers.onTouchMove);
    doc("touchend", onTouchEnd);
    doc("touchcancel", onTouchEnd);
    doc("pointerdown", onPointerDown);
    doc("pointermove", onPointerMove);
    doc("pointerup", onPointerEnd);
    doc("pointercancel", onPointerEnd);
    const winMethod = on ? "addEventListener" : "removeEventListener";
    window[winMethod]("blur", handlers.onTouchAllReleased);
    document[winMethod]("visibilitychange", handlers.onTouchAllReleased);
  };
  apply(true);
  return () => { apply(false); };
}
