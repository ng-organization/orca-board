import {
  TerminalScreenStreamEventSchema,
  type ResizeTerminalScreenInput,
  type ResizeTerminalScreenOutput,
  type SendTerminalScreenInput,
  type SendTerminalScreenOutput,
  type TerminalId,
  type TerminalScreenStreamEvent,
  type WatchTerminalScreenInput,
} from "@orca-board/contract";
import { classifyApiError, type BoardApiErrorCode, type BoardContractClient } from "../../shared/api/api-client.ts";
import { startAbortableReconnectLoop, type ReconnectLoopOutcome } from "../../shared/api/reconnect-stream.ts";
import { createTerminalAttemptInputQueue, type TerminalAttemptInputQueue } from "../input/terminal-input-queue.ts";
import {
  createTerminalAttemptResizeQueue,
  isValidTerminalDimension,
  type TerminalAttemptResizeQueue,
  type TerminalScreenStreamDimensions,
} from "./terminal-resize-queue.ts";

export type { TerminalScreenStreamDimensions };

export interface TerminalScreenStreamAdapter {
  readonly watchScreen: (
    input: WatchTerminalScreenInput,
    options: { readonly signal: AbortSignal },
  ) => Promise<AsyncIterable<TerminalScreenStreamEvent>>;
  readonly resizeScreen?: (
    input: ResizeTerminalScreenInput,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<ResizeTerminalScreenOutput>;
  readonly sendScreenInput?: (
    input: SendTerminalScreenInput,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<SendTerminalScreenOutput>;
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
  readonly sendInput: (data: string) => void;
}

const DEFAULT_INITIAL_BACKOFF_MS = 200;
const DEFAULT_MAX_BACKOFF_MS = 2_000;
const DISCONNECTED_END_REASON = "disconnected";

interface AttemptState {
  readonly inputQueue: TerminalAttemptInputQueue;
  readonly resizeQueue: TerminalAttemptResizeQueue;
  closed: boolean;
}

interface StreamControllerState {
  currentAttempt: AttemptState | null;
  pendingDims: TerminalScreenStreamDimensions | null;
  stopped: boolean;
  stopLoop: (() => void) | null;
}

const isAborted = (signal: AbortSignal): boolean => signal.aborted;

export function createOrpcTerminalScreenStreamAdapter(
  client: BoardContractClient,
): TerminalScreenStreamAdapter {
  const signalOpts = (options?: { readonly signal?: AbortSignal }) =>
    options?.signal !== undefined ? { signal: options.signal } : undefined;
  return {
    watchScreen: (input, options) => client.terminals.watchScreen(input, { signal: options.signal }),
    resizeScreen: (input, options) => client.terminals.resizeScreen(input, signalOpts(options)),
    sendScreenInput: (input, options) => client.terminals.sendScreenInput(input, signalOpts(options)),
  };
}

function closeAttempt(attempt: AttemptState): void {
  attempt.closed = true;
  attempt.resizeQueue.close();
  attempt.inputQueue.close();
}

function stopOnFatalStreamError(ctrl: StreamControllerState, attempt: AttemptState): void {
  ctrl.stopped = true;
  ctrl.pendingDims = null;
  closeAttempt(attempt);
  ctrl.stopLoop?.();
}

function dispatchScreenEvent(
  ev: TerminalScreenStreamEvent,
  options: TerminalScreenStreamOptions,
  attempt: AttemptState,
  isReconnect: boolean,
  receivedInit: boolean,
): ReconnectLoopOutcome | null {
  switch (ev.kind) {
    case "init": {
      const streamId = ev.streamId !== undefined && ev.streamId.length > 0 ? ev.streamId : null;
      attempt.inputQueue.bindStreamId(streamId);
      options.onInit(ev.cols, ev.rows, isReconnect, ev.streamId);
      attempt.resizeQueue.onInit(ev.cols, ev.rows, streamId);
      return null;
    }
    case "output":
      options.onOutput(ev.data);
      return null;
    case "resize":
      options.onResize(ev.cols, ev.rows);
      return null;
    case "end":
      closeAttempt(attempt);
      if (ev.reason === DISCONNECTED_END_REASON) {
        return { action: "retry", resetBackoff: receivedInit };
      }
      options.onEnded(ev.reason);
      return { action: "stop" };
  }
}

function buildWatchInput(options: TerminalScreenStreamOptions): {
  readonly input: WatchTerminalScreenInput;
  readonly dims: TerminalScreenStreamDimensions | null;
} {
  const raw = options.getDimensions?.() ?? null;
  if (raw !== null && isValidTerminalDimension(raw.cols) && isValidTerminalDimension(raw.rows)) {
    const dims = { cols: raw.cols, rows: raw.rows };
    return { input: { terminalId: options.terminalId, ...dims }, dims };
  }
  return { input: { terminalId: options.terminalId }, dims: null };
}

function createAttemptState(
  options: TerminalScreenStreamOptions,
  ctrl: StreamControllerState,
  signal: AbortSignal,
  dims: TerminalScreenStreamDimensions | null,
  queued: TerminalScreenStreamDimensions | null,
): AttemptState {
  const { sendScreenInput, resizeScreen } = options.adapter;
  const commonOpts = {
    terminalId: options.terminalId,
    onUnauthorized: options.onUnauthorized,
    onVersionMismatch: options.onVersionMismatch,
  };
  const attempt: AttemptState = {
    inputQueue: createTerminalAttemptInputQueue(signal, {
      ...commonOpts,
      ...(sendScreenInput !== undefined ? { sendScreenInput } : {}),
      onFatalStop: () => { stopOnFatalStreamError(ctrl, attempt); },
    }),
    resizeQueue: createTerminalAttemptResizeQueue(
      signal,
      {
        ...commonOpts,
        ...(resizeScreen !== undefined ? { resizeScreen } : {}),
        onFatalStop: () => { stopOnFatalStreamError(ctrl, attempt); },
      },
      dims,
      queued,
    ),
    closed: false,
  };
  return attempt;
}

async function consumeScreenStreamOnce(
  options: TerminalScreenStreamOptions,
  ctrl: StreamControllerState,
  outerSignal: AbortSignal,
  isReconnect: boolean,
  progress: { receivedInit: boolean },
): Promise<ReconnectLoopOutcome> {
  const attemptController = new AbortController();
  const forwardAbort = (): void => { attemptController.abort(); };
  outerSignal.addEventListener("abort", forwardAbort, { once: true });
  const { input, dims } = buildWatchInput(options);
  const queued = ctrl.pendingDims;
  ctrl.pendingDims = null;
  const attempt = createAttemptState(options, ctrl, attemptController.signal, dims, queued);
  ctrl.currentAttempt = attempt;
  try {
    const stream = await options.adapter.watchScreen(input, { signal: attemptController.signal });
    if (isAborted(outerSignal)) return { action: "stop" };
    for await (const rawEvent of stream) {
      if (isAborted(outerSignal)) return { action: "stop" };
      const ev = TerminalScreenStreamEventSchema.parse(rawEvent);
      if (ev.kind === "init") progress.receivedInit = true;
      const done = dispatchScreenEvent(ev, options, attempt, isReconnect, progress.receivedInit);
      if (done !== null) return done;
    }
    return { action: "retry", resetBackoff: progress.receivedInit };
  } finally {
    closeAttempt(attempt);
    if (ctrl.currentAttempt === attempt) ctrl.currentAttempt = null;
    attemptController.abort();
    outerSignal.removeEventListener("abort", forwardAbort);
  }
}

async function runScreenAttempt(
  options: TerminalScreenStreamOptions,
  ctrl: StreamControllerState,
  signal: AbortSignal,
  isReconnect: boolean,
): Promise<ReconnectLoopOutcome> {
  const progress = { receivedInit: false };
  try {
    const outcome = await consumeScreenStreamOnce(options, ctrl, signal, isReconnect, progress);
    return isAborted(signal) ? { action: "stop" } : outcome;
  } catch (err: unknown) {
    if (isAborted(signal)) return { action: "stop" };
    const code: BoardApiErrorCode = classifyApiError(err);
    if (code === "UNAUTHORIZED") {
      options.onUnauthorized();
      return { action: "stop" };
    }
    if (code === "CONTRACT_VERSION_MISMATCH") {
      options.onVersionMismatch();
      return { action: "stop" };
    }
    if (code === "TERMINAL_NOT_FOUND") {
      options.onEnded("not_found");
      return { action: "stop" };
    }
    return { action: "retry", resetBackoff: progress.receivedInit };
  }
}

export function startTerminalScreenStream(
  options: TerminalScreenStreamOptions,
): TerminalScreenStreamHandle {
  const ctrl: StreamControllerState = {
    currentAttempt: null,
    pendingDims: null,
    stopped: false,
    stopLoop: null,
  };
  const loop = startAbortableReconnectLoop({
    runAttempt: (signal, isReconnect) => runScreenAttempt(options, ctrl, signal, isReconnect),
    onBeforeRetry: options.onReconnecting,
    initialBackoffMs: options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS,
    maxBackoffMs: options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
    ...(options.waitForReconnect !== undefined ? { waitForReconnect: options.waitForReconnect } : {}),
  });
  ctrl.stopLoop = loop.stop;
  return {
    stop(): void {
      ctrl.stopped = true;
      ctrl.pendingDims = null;
      if (ctrl.currentAttempt !== null) {
        closeAttempt(ctrl.currentAttempt);
        ctrl.currentAttempt = null;
      }
      loop.stop();
    },
    done: loop.done,
    requestResize(cols: number, rows: number): void {
      if (ctrl.stopped || options.adapter.resizeScreen === undefined) return;
      if (!isValidTerminalDimension(cols) || !isValidTerminalDimension(rows)) return;
      if (ctrl.currentAttempt === null || ctrl.currentAttempt.closed) {
        ctrl.pendingDims = { cols, rows };
        return;
      }
      ctrl.currentAttempt.resizeQueue.requestResize(cols, rows);
    },
    sendInput(data: string): void {
      if (!ctrl.stopped && data.length > 0 && ctrl.currentAttempt !== null && !ctrl.currentAttempt.closed) {
        ctrl.currentAttempt.inputQueue.enqueue(data);
      }
    },
  };
}
