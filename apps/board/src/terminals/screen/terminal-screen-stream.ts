import {
  TerminalScreenStreamEventSchema, type ResizeTerminalScreenInput, type ResizeTerminalScreenOutput,
  type TerminalId, type TerminalScreenStreamEvent, type WatchTerminalScreenInput,
} from "@orca-board/contract";
import { classifyApiError, type BoardApiErrorCode, type BoardContractClient } from "../../shared/api-client.ts";
import { startAbortableReconnectLoop, type ReconnectLoopOutcome } from "../../shared/reconnect-stream.ts";

export interface TerminalScreenStreamDimensions { readonly cols: number; readonly rows: number }

export interface TerminalScreenStreamAdapter {
  watchScreen(input: WatchTerminalScreenInput, options: { readonly signal: AbortSignal }): Promise<AsyncIterable<TerminalScreenStreamEvent>>;
  resizeScreen?(input: ResizeTerminalScreenInput, options?: { readonly signal?: AbortSignal }): Promise<ResizeTerminalScreenOutput>;
}

export interface TerminalScreenStreamOptions {
  readonly terminalId: TerminalId;
  readonly adapter: TerminalScreenStreamAdapter;
  readonly getDimensions?: () => TerminalScreenStreamDimensions | null;
  readonly onInit: (cols: number, rows: number, isReconnect: boolean, streamId?: string) => void;
  readonly onOutput: (base64Data: string) => void;
  readonly onResize: (cols: number, rows: number) => void;
  readonly onEnded: (reason: string) => void;
  readonly onReconnecting: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly waitForReconnect?: (delayMs: number, signal: AbortSignal) => Promise<void>;
}

export interface TerminalScreenStreamHandle {
  readonly stop: () => void;
  readonly done: Promise<void>;
  readonly requestResize: (cols: number, rows: number) => void;
}

const DEFAULT_INITIAL_BACKOFF_MS = 200;
const DEFAULT_MAX_BACKOFF_MS = 2_000;
const DISCONNECTED_END_REASON = "disconnected";
const MAX_TERMINAL_DIMENSION = 65_535;

interface StreamResizeState {
  activeStreamId: string | null;
  attemptSignal: AbortSignal | null;
  lastDims: TerminalScreenStreamDimensions | null;
  desiredDims: TerminalScreenStreamDimensions | null;
  draining: boolean;
  stopped: boolean;
  stopLoop: (() => void) | null;
}

type ResizeCallOutcome =
  | { readonly ok: true; readonly output: ResizeTerminalScreenOutput }
  | { readonly ok: false; readonly aborted: boolean; readonly code: BoardApiErrorCode | null };

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

function isStopped(rs: StreamResizeState): boolean {
  return rs.stopped;
}

function isValidDim(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= MAX_TERMINAL_DIMENSION;
}

function sameDims(
  a: TerminalScreenStreamDimensions | null,
  b: TerminalScreenStreamDimensions | null,
): boolean {
  return a !== null && b !== null && a.cols === b.cols && a.rows === b.rows;
}

export function createOrpcTerminalScreenStreamAdapter(
  client: BoardContractClient,
): TerminalScreenStreamAdapter {
  return {
    watchScreen(input, options) {
      return client.terminals.watchScreen(input, { signal: options.signal });
    },
    resizeScreen(input, options) {
      return client.terminals.resizeScreen(
        input,
        options?.signal !== undefined ? { signal: options.signal } : undefined,
      );
    },
  };
}

function applyResizeFailure(
  rs: StreamResizeState,
  options: TerminalScreenStreamOptions,
  aborted: boolean,
  code: BoardApiErrorCode | null,
): void {
  rs.desiredDims = null;
  if (isStopped(rs) || aborted) return;
  if (code === "UNAUTHORIZED") {
    rs.stopped = true;
    rs.stopLoop?.();
    options.onUnauthorized();
    return;
  }
  if (code === "CONTRACT_VERSION_MISMATCH") {
    rs.stopped = true;
    rs.stopLoop?.();
    options.onVersionMismatch();
    return;
  }
  rs.lastDims = null;
}

async function callResizeSafe(
  options: TerminalScreenStreamOptions,
  streamId: string,
  target: TerminalScreenStreamDimensions,
  signal: AbortSignal | null,
): Promise<ResizeCallOutcome> {
  if (options.adapter.resizeScreen === undefined) {
    return { ok: false, aborted: true, code: null };
  }
  try {
    const output = await options.adapter.resizeScreen(
      { terminalId: options.terminalId, streamId, cols: target.cols, rows: target.rows },
      signal !== null ? { signal } : undefined,
    );
    return { ok: true, output };
  } catch (err: unknown) {
    const aborted = signal !== null && isAborted(signal);
    return { ok: false, aborted, code: aborted ? null : classifyApiError(err) };
  }
}

async function drainResizeQueue(
  rs: StreamResizeState,
  options: TerminalScreenStreamOptions,
): Promise<void> {
  try {
    while (!isStopped(rs) && rs.activeStreamId !== null && rs.desiredDims !== null) {
      const target = rs.desiredDims;
      rs.desiredDims = null;
      if (sameDims(rs.lastDims, target)) continue;
      const streamId = rs.activeStreamId;
      rs.lastDims = target;
      const res = await callResizeSafe(options, streamId, target, rs.attemptSignal);
      if (!res.ok) {
        applyResizeFailure(rs, options, res.aborted, res.code);
        return;
      }
      if (!isStopped(rs) && rs.activeStreamId === streamId && sameDims(rs.lastDims, target)) {
        rs.lastDims = { cols: res.output.cols, rows: res.output.rows };
      }
    }
  } finally {
    rs.draining = false;
  }
}

function triggerResizeDrain(rs: StreamResizeState, options: TerminalScreenStreamOptions): void {
  if (rs.draining || isStopped(rs)) return;
  rs.draining = true;
  drainResizeQueue(rs, options).catch((err: unknown) => {
    const aborted = rs.attemptSignal !== null && isAborted(rs.attemptSignal);
    applyResizeFailure(rs, options, aborted, aborted ? null : classifyApiError(err));
  });
}

function enqueueResizeRequest(
  rs: StreamResizeState,
  options: TerminalScreenStreamOptions,
  cols: number,
  rows: number,
): void {
  if (isStopped(rs) || options.adapter.resizeScreen === undefined || !isValidDim(cols) || !isValidDim(rows)) {
    return;
  }
  const next: TerminalScreenStreamDimensions = { cols, rows };
  if (rs.activeStreamId === null) {
    rs.desiredDims = next;
    return;
  }
  if (!rs.draining && sameDims(rs.lastDims, next)) {
    rs.desiredDims = null;
    return;
  }
  rs.desiredDims = next;
  triggerResizeDrain(rs, options);
}

function dispatchScreenEvent(
  ev: TerminalScreenStreamEvent,
  options: TerminalScreenStreamOptions,
  rs: StreamResizeState,
  isReconnect: boolean,
  receivedInit: boolean,
): ReconnectLoopOutcome | null {
  switch (ev.kind) {
    case "init":
      rs.lastDims = { cols: ev.cols, rows: ev.rows };
      rs.activeStreamId = ev.streamId !== undefined && ev.streamId.length > 0 ? ev.streamId : null;
      options.onInit(ev.cols, ev.rows, isReconnect, ev.streamId);
      if (rs.activeStreamId !== null && rs.desiredDims !== null) {
        if (sameDims(rs.desiredDims, rs.lastDims)) rs.desiredDims = null;
        else triggerResizeDrain(rs, options);
      }
      return null;
    case "output":
      options.onOutput(ev.data);
      return null;
    case "resize":
      rs.lastDims = { cols: ev.cols, rows: ev.rows };
      options.onResize(ev.cols, ev.rows);
      return null;
    case "end":
      if (ev.reason === DISCONNECTED_END_REASON) return { action: "retry", resetBackoff: receivedInit };
      options.onEnded(ev.reason);
      return { action: "stop" };
  }
}

function buildWatchInput(options: TerminalScreenStreamOptions): {
  readonly input: WatchTerminalScreenInput;
  readonly dims: TerminalScreenStreamDimensions | null;
} {
  const raw = options.getDimensions?.() ?? null;
  if (raw !== null && isValidDim(raw.cols) && isValidDim(raw.rows)) {
    return {
      input: { terminalId: options.terminalId, cols: raw.cols, rows: raw.rows },
      dims: { cols: raw.cols, rows: raw.rows },
    };
  }
  return { input: { terminalId: options.terminalId }, dims: null };
}

async function consumeScreenStreamOnce(
  options: TerminalScreenStreamOptions,
  rs: StreamResizeState,
  outerSignal: AbortSignal,
  isReconnect: boolean,
): Promise<ReconnectLoopOutcome> {
  const attemptController = new AbortController();
  const forwardAbort = (): void => { attemptController.abort(); };
  outerSignal.addEventListener("abort", forwardAbort, { once: true });
  let receivedInit = false;
  const { input, dims } = buildWatchInput(options);
  Object.assign(rs, {
    activeStreamId: null, attemptSignal: attemptController.signal, lastDims: dims, desiredDims: null,
  });
  try {
    const stream = await options.adapter.watchScreen(input, { signal: attemptController.signal });
    if (isAborted(outerSignal)) return { action: "stop" };
    for await (const rawEvent of stream) {
      if (isAborted(outerSignal)) return { action: "stop" };
      const ev = TerminalScreenStreamEventSchema.parse(rawEvent);
      if (ev.kind === "init") receivedInit = true;
      const done = dispatchScreenEvent(ev, options, rs, isReconnect, receivedInit);
      if (done !== null) return done;
    }
    return { action: "retry", resetBackoff: receivedInit };
  } finally {
    attemptController.abort();
    Object.assign(rs, { activeStreamId: null, attemptSignal: null, desiredDims: null });
    outerSignal.removeEventListener("abort", forwardAbort);
  }
}

async function runScreenAttempt(
  options: TerminalScreenStreamOptions,
  rs: StreamResizeState,
  signal: AbortSignal,
  isReconnect: boolean,
): Promise<ReconnectLoopOutcome> {
  try {
    const outcome = await consumeScreenStreamOnce(options, rs, signal, isReconnect);
    return isAborted(signal) ? { action: "stop" } : outcome;
  } catch (err: unknown) {
    if (isAborted(signal)) return { action: "stop" };
    const code: BoardApiErrorCode = classifyApiError(err);
    if (code === "UNAUTHORIZED") { options.onUnauthorized(); return { action: "stop" }; }
    if (code === "CONTRACT_VERSION_MISMATCH") { options.onVersionMismatch(); return { action: "stop" }; }
    if (code === "TERMINAL_NOT_FOUND") { options.onEnded("not_found"); return { action: "stop" }; }
    return { action: "retry", resetBackoff: false };
  }
}

export function startTerminalScreenStream(
  options: TerminalScreenStreamOptions,
): TerminalScreenStreamHandle {
  const rs: StreamResizeState = {
    activeStreamId: null, attemptSignal: null, lastDims: null, desiredDims: null,
    draining: false, stopped: false, stopLoop: null,
  };
  const loop = startAbortableReconnectLoop({
    runAttempt: (signal, isReconnect) => runScreenAttempt(options, rs, signal, isReconnect),
    onBeforeRetry: options.onReconnecting,
    initialBackoffMs: options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS,
    maxBackoffMs: options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
    ...(options.waitForReconnect !== undefined ? { waitForReconnect: options.waitForReconnect } : {}),
  });
  rs.stopLoop = loop.stop;
  return {
    stop(): void { rs.stopped = true; rs.desiredDims = null; loop.stop(); },
    done: loop.done,
    requestResize(cols: number, rows: number): void { enqueueResizeRequest(rs, options, cols, rows); },
  };
}
