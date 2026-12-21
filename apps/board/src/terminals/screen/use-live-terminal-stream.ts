import type { TerminalId } from "@orca-board/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_TERMINAL_INPUT_MODES,
  type TerminalInputModes,
} from "../input/terminal-key-encoding.ts";
import { measureTerminalContainerGrid } from "../viewport/terminal-viewport-size.ts";
import {
  startTerminalScreenStream,
  type TerminalScreenStreamAdapter,
  type TerminalScreenStreamHandle,
} from "./terminal-screen-stream.ts";
import { createXtermDomRenderer, type XtermDomRenderer } from "./xterm-dom-renderer.ts";

interface ScreenDimensions {
  readonly cols: number;
  readonly rows: number;
}

export interface LiveTerminalState {
  readonly initialized: boolean;
  readonly dimensions: ScreenDimensions | null;
  readonly reconnecting: boolean;
  readonly ended: boolean;
  readonly sendInput: (data: string) => void;
  readonly getModes: () => TerminalInputModes;
}

interface LiveTerminalViewStatus {
  readonly initialized: boolean;
  readonly dimensions: ScreenDimensions | null;
  readonly reconnecting: boolean;
  readonly ended: boolean;
}

const INITIAL_LIVE_STATUS: LiveTerminalViewStatus = {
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
  pageHidden: boolean;
  activeHandle: TerminalScreenStreamHandle | null;
  resizeTimer: ReturnType<typeof globalThis.setTimeout> | null;
  lastBox: ContainerOuterBox | null;
  lastMeasuredGrid: ScreenDimensions | null;
}

function readContainerOuterBox(bodyEl: HTMLDivElement): ContainerOuterBox {
  const offsetWidth = Math.round(bodyEl.offsetWidth);
  const offsetHeight = Math.round(bodyEl.offsetHeight);
  if (offsetWidth === 0 && offsetHeight === 0) {
    return { width: Math.round(bodyEl.clientWidth), height: Math.round(bodyEl.clientHeight) };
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
  ctrl: StreamSessionController, bodyEl: HTMLDivElement, containerEl: HTMLDivElement,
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
  readonly setStatus: React.Dispatch<React.SetStateAction<LiveTerminalViewStatus>>;
  readonly callbacksRef: React.RefObject<{ readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void }>;
}): void {
  const { ctrl, doc, bodyEl, containerEl, renderer, terminalId, adapter, setStatus, callbacksRef } = params;
  if (ctrl.disposed || ctrl.ended || ctrl.pageHidden || ctrl.activeHandle !== null || doc.visibilityState === "hidden") return;
  ctrl.lastBox = null;
  ctrl.lastMeasuredGrid = null;
  ctrl.activeHandle = startTerminalScreenStream({
    terminalId, adapter,
    getDimensions: () => measureAndRecordSessionGrid(ctrl, bodyEl, containerEl),
    onInit: (cols, rows) => {
      renderer.resetAndResize(cols, rows);
      setStatus({ initialized: true, dimensions: { cols, rows }, reconnecting: false, ended: false });
    },
    onOutput: (base64Data) => { renderer.writeBase64(base64Data); },
    onResize: (cols, rows) => {
      renderer.resize(cols, rows);
      setStatus((prev) => ({ ...prev, dimensions: { cols, rows } }));
    },
    onEnded: () => {
      clearSessionResizeTimer(ctrl);
      ctrl.ended = true;
      ctrl.activeHandle = null;
      setStatus((prev) => ({ ...prev, reconnecting: false, ended: true }));
    },
    onReconnecting: () => { setStatus((prev) => ({ ...prev, reconnecting: true })); },
    onUnauthorized: () => { callbacksRef.current.onUnauthorized(); },
    onVersionMismatch: () => { callbacksRef.current.onVersionMismatch(); },
  });
}

function scheduleSessionResize(ctrl: StreamSessionController, bodyEl: HTMLDivElement, containerEl: HTMLDivElement): void {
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

function bindLiveStreamListeners(params: {
  readonly doc: Document;
  readonly bodyEl: HTMLDivElement;
  readonly open: () => void;
  readonly stop: () => void;
  readonly onPageHide: () => void;
  readonly onPageShow: () => void;
  readonly onResizeTrigger: () => void;
}): () => void {
  const { doc, bodyEl, open, stop, onPageHide, onPageShow, onResizeTrigger } = params;
  const win = doc.defaultView;
  const onVisibilityChange = (): void => { if (doc.visibilityState === "hidden") stop(); else open(); };
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(onResizeTrigger) : null;
  open();
  observer?.observe(bodyEl);
  doc.addEventListener("visibilitychange", onVisibilityChange);
  win?.addEventListener("pagehide", onPageHide);
  win?.addEventListener("pageshow", onPageShow);
  win?.addEventListener("resize", onResizeTrigger);
  return (): void => {
    observer?.disconnect();
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    win?.removeEventListener("pagehide", onPageHide);
    win?.removeEventListener("pageshow", onPageShow);
    win?.removeEventListener("resize", onResizeTrigger);
  };
}

export function useLiveTerminalStream(params: {
  readonly bodyRef: React.RefObject<HTMLDivElement | null>;
  readonly containerRef: React.RefObject<HTMLDivElement | null>;
  readonly terminalId: TerminalId;
  readonly adapter: TerminalScreenStreamAdapter;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}): LiveTerminalState {
  const [status, setStatus] = useState<LiveTerminalViewStatus>(INITIAL_LIVE_STATUS);
  const { bodyRef, containerRef, terminalId, adapter, onUnauthorized, onVersionMismatch } = params;
  const callbacksRef = useRef({ onUnauthorized, onVersionMismatch });
  const ctrlRef = useRef<StreamSessionController | null>(null);
  const rendererRef = useRef<XtermDomRenderer | null>(null);

  useEffect(() => {
    callbacksRef.current = { onUnauthorized, onVersionMismatch };
  }, [onUnauthorized, onVersionMismatch]);

  const sendInput = useCallback((data: string): void => {
    const ctrl = ctrlRef.current;
    if (ctrl !== null && !ctrl.disposed && !ctrl.ended && ctrl.activeHandle !== null) {
      ctrl.activeHandle.sendInput(data);
    }
  }, []);

  const getModes = useCallback((): TerminalInputModes => {
    return rendererRef.current?.getModes() ?? DEFAULT_TERMINAL_INPUT_MODES;
  }, []);

  useEffect(() => {
    const bodyEl = bodyRef.current;
    const containerEl = containerRef.current;
    if (bodyEl === null || containerEl === null) return undefined;
    setStatus(INITIAL_LIVE_STATUS);
    const doc = bodyEl.ownerDocument;
    const renderer = createXtermDomRenderer(containerEl);
    rendererRef.current = renderer;
    const ctrl: StreamSessionController = {
      disposed: false, ended: false, pageHidden: false, activeHandle: null, resizeTimer: null, lastBox: null, lastMeasuredGrid: null,
    };
    ctrlRef.current = ctrl;
    const open = (): void => { openSessionStream({ ctrl, doc, bodyEl, containerEl, renderer, terminalId, adapter, setStatus, callbacksRef }); };
    const unbind = bindLiveStreamListeners({
      doc, bodyEl, open,
      stop: () => { stopSessionStream(ctrl); },
      onPageHide: () => { ctrl.pageHidden = true; stopSessionStream(ctrl); },
      onPageShow: () => { ctrl.pageHidden = false; open(); },
      onResizeTrigger: () => { scheduleSessionResize(ctrl, bodyEl, containerEl); },
    });
    return (): void => {
      ctrl.disposed = true;
      if (ctrlRef.current === ctrl) ctrlRef.current = null;
      if (rendererRef.current === renderer) rendererRef.current = null;
      stopSessionStream(ctrl);
      unbind();
      renderer.dispose();
    };
  }, [bodyRef, containerRef, terminalId, adapter]);

  return { ...status, sendInput, getModes };
}
