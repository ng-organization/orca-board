import type { TerminalId } from "@orca-board/contract";
import { useEffect, useRef, useState } from "react";
import { measureTerminalContainerGrid } from "../viewport/terminal-viewport-size.ts";
import {
  startTerminalScreenStream,
  type TerminalScreenStreamAdapter,
  type TerminalScreenStreamHandle,
} from "./terminal-screen-stream.ts";
import { createXtermDomRenderer, type XtermDomRenderer } from "./xterm-dom-renderer.ts";

export interface ScreenDimensions {
  readonly cols: number;
  readonly rows: number;
}

export interface LiveTerminalState {
  readonly initialized: boolean;
  readonly dimensions: ScreenDimensions | null;
  readonly reconnecting: boolean;
  readonly ended: boolean;
}

const INITIAL_LIVE_STATE: LiveTerminalState = {
  initialized: false,
  dimensions: null,
  reconnecting: false,
  ended: false,
};

const RESIZE_DEBOUNCE_MS = 80;

interface ContainerOuterBox {
  readonly width: number;
  readonly height: number;
}

interface StreamSessionController {
  disposed: boolean;
  ended: boolean;
  activeHandle: TerminalScreenStreamHandle | null;
  resizeTimer: ReturnType<typeof globalThis.setTimeout> | null;
  lastBox: ContainerOuterBox | null;
  lastMeasuredGrid: ScreenDimensions | null;
}

function readContainerOuterBox(bodyEl: HTMLDivElement): ContainerOuterBox {
  const offsetWidth = Math.round(bodyEl.offsetWidth);
  const offsetHeight = Math.round(bodyEl.offsetHeight);
  if (offsetWidth === 0 && offsetHeight === 0) {
    return {
      width: Math.round(bodyEl.clientWidth),
      height: Math.round(bodyEl.clientHeight),
    };
  }
  return { width: offsetWidth, height: offsetHeight };
}

function sameOuterBox(a: ContainerOuterBox | null, b: ContainerOuterBox): boolean {
  return a !== null && a.width === b.width && a.height === b.height;
}

function sameGridDimensions(a: ScreenDimensions | null, b: ScreenDimensions): boolean {
  return a !== null && a.cols === b.cols && a.rows === b.rows;
}

function measureAndRecordSessionGrid(
  ctrl: StreamSessionController,
  bodyEl: HTMLDivElement,
  containerEl: HTMLDivElement,
): ScreenDimensions | null {
  ctrl.lastBox = readContainerOuterBox(bodyEl);
  const dims = measureTerminalContainerGrid(bodyEl, containerEl);
  ctrl.lastMeasuredGrid = dims;
  return dims;
}

function clearSessionResizeTimer(ctrl: StreamSessionController): void {
  if (ctrl.resizeTimer !== null) {
    globalThis.clearTimeout(ctrl.resizeTimer);
    ctrl.resizeTimer = null;
  }
}

function stopSessionStream(ctrl: StreamSessionController): void {
  clearSessionResizeTimer(ctrl);
  ctrl.lastBox = null;
  ctrl.lastMeasuredGrid = null;
  if (ctrl.activeHandle !== null) {
    ctrl.activeHandle.stop();
    ctrl.activeHandle = null;
  }
}

function openSessionStream(params: {
  readonly ctrl: StreamSessionController;
  readonly doc: Document;
  readonly bodyEl: HTMLDivElement;
  readonly containerEl: HTMLDivElement;
  readonly renderer: XtermDomRenderer;
  readonly terminalId: TerminalId;
  readonly adapter: TerminalScreenStreamAdapter;
  readonly setState: React.Dispatch<React.SetStateAction<LiveTerminalState>>;
  readonly callbacksRef: React.RefObject<{
    readonly onUnauthorized: () => void;
    readonly onVersionMismatch: () => void;
  }>;
}): void {
  const { ctrl, doc, bodyEl, containerEl, renderer, terminalId, adapter, setState, callbacksRef } = params;
  if (ctrl.disposed || ctrl.ended || ctrl.activeHandle !== null || doc.visibilityState === "hidden") {
    return;
  }
  ctrl.lastBox = null;
  ctrl.lastMeasuredGrid = null;
  ctrl.activeHandle = startTerminalScreenStream({
    terminalId,
    adapter,
    getDimensions: () => measureAndRecordSessionGrid(ctrl, bodyEl, containerEl),
    onInit: (cols, rows) => {
      renderer.resetAndResize(cols, rows);
      setState({ initialized: true, dimensions: { cols, rows }, reconnecting: false, ended: false });
    },
    onOutput: (base64Data) => { renderer.writeBase64(base64Data); },
    onResize: (cols, rows) => {
      renderer.resize(cols, rows);
      setState((prev) => ({ ...prev, dimensions: { cols, rows } }));
    },
    onEnded: () => {
      clearSessionResizeTimer(ctrl);
      ctrl.ended = true;
      ctrl.activeHandle = null;
      setState((prev) => ({ ...prev, reconnecting: false, ended: true }));
    },
    onReconnecting: () => { setState((prev) => ({ ...prev, reconnecting: true })); },
    onUnauthorized: () => { callbacksRef.current.onUnauthorized(); },
    onVersionMismatch: () => { callbacksRef.current.onVersionMismatch(); },
  });
}

function scheduleSessionResize(
  ctrl: StreamSessionController,
  bodyEl: HTMLDivElement,
  containerEl: HTMLDivElement,
): void {
  if (ctrl.disposed || ctrl.ended || ctrl.activeHandle === null) return;
  const nextBox = readContainerOuterBox(bodyEl);
  if (sameOuterBox(ctrl.lastBox, nextBox)) return;
  ctrl.lastBox = nextBox;
  clearSessionResizeTimer(ctrl);
  ctrl.resizeTimer = globalThis.setTimeout(() => {
    ctrl.resizeTimer = null;
    if (ctrl.disposed || ctrl.ended || ctrl.activeHandle === null) return;
    ctrl.lastBox = readContainerOuterBox(bodyEl);
    const dims = measureTerminalContainerGrid(bodyEl, containerEl);
    if (dims === null || sameGridDimensions(ctrl.lastMeasuredGrid, dims)) return;
    ctrl.lastMeasuredGrid = dims;
    ctrl.activeHandle.requestResize(dims.cols, dims.rows);
  }, RESIZE_DEBOUNCE_MS);
}

export function useLiveTerminalStream(params: {
  readonly bodyRef: React.RefObject<HTMLDivElement | null>;
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly terminalId: TerminalId;
  readonly adapter: TerminalScreenStreamAdapter;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}): LiveTerminalState {
  const [state, setState] = useState<LiveTerminalState>(INITIAL_LIVE_STATE);
  const { bodyRef, containerRef, terminalId, adapter, onUnauthorized, onVersionMismatch } = params;
  const callbacksRef = useRef({ onUnauthorized, onVersionMismatch });

  useEffect(() => {
    callbacksRef.current = { onUnauthorized, onVersionMismatch };
  }, [onUnauthorized, onVersionMismatch]);

  useEffect(() => {
    const bodyEl = bodyRef.current;
    const containerEl = containerRef.current;
    if (bodyEl === null || containerEl === null) return undefined;
    setState(INITIAL_LIVE_STATE);
    const doc = bodyEl.ownerDocument;
    const win = doc.defaultView;
    const renderer = createXtermDomRenderer(containerEl);
    const ctrl: StreamSessionController = {
      disposed: false, ended: false, activeHandle: null, resizeTimer: null, lastBox: null, lastMeasuredGrid: null,
    };
    const open = (): void => {
      openSessionStream({
        ctrl, doc, bodyEl, containerEl, renderer, terminalId, adapter, setState, callbacksRef,
      });
    };
    const stop = (): void => { stopSessionStream(ctrl); };
    const onResizeTrigger = (): void => { scheduleSessionResize(ctrl, bodyEl, containerEl); };
    const onVisibilityChange = (): void => {
      if (doc.visibilityState === "hidden") stop();
      else open();
    };
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(onResizeTrigger) : null;
    open();
    observer?.observe(bodyEl);
    doc.addEventListener("visibilitychange", onVisibilityChange);
    win?.addEventListener("pagehide", stop);
    win?.addEventListener("pageshow", open);
    win?.addEventListener("resize", onResizeTrigger);
    return (): void => {
      ctrl.disposed = true;
      stop();
      observer?.disconnect();
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      win?.removeEventListener("pagehide", stop);
      win?.removeEventListener("pageshow", open);
      win?.removeEventListener("resize", onResizeTrigger);
      renderer.dispose();
    };
  }, [bodyRef, containerRef, terminalId, adapter]);

  return state;
}
