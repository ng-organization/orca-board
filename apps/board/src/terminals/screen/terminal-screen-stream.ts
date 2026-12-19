import {
  TerminalScreenStreamEventSchema, type ResizeTerminalScreenInput, type ResizeTerminalScreenOutput,
  type SendTerminalScreenInput, type SendTerminalScreenOutput, type TerminalId,
  type TerminalScreenStreamEvent, type WatchTerminalScreenInput,
} from "@orca-board/contract";
import { classifyApiError, type BoardApiErrorCode, type BoardContractClient } from "../../shared/api/api-client.ts";
import { startAbortableReconnectLoop, type ReconnectLoopOutcome } from "../../shared/api/reconnect-stream.ts";
import { createTerminalAttemptInputQueue, type TerminalAttemptInputQueue } from "../input/terminal-input-queue.ts";

export interface TerminalScreenStreamDimensions { readonly cols: number; readonly rows: number }

export interface TerminalScreenStreamAdapter {
  readonly watchScreen: (input: WatchTerminalScreenInput, options: { readonly signal: AbortSignal }) => Promise<AsyncIterable<TerminalScreenStreamEvent>>;
  readonly resizeScreen?: (input: ResizeTerminalScreenInput, options?: { readonly signal?: AbortSignal }) => Promise<ResizeTerminalScreenOutput>;
  readonly sendScreenInput?: (input: SendTerminalScreenInput, options?: { readonly signal?: AbortSignal }) => Promise<SendTerminalScreenOutput>;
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
const MAX_TERMINAL_DIMENSION = 65_535;

interface AttemptResizeState {
  readonly signal: AbortSignal;
  readonly inputQueue: TerminalAttemptInputQueue;
  activeStreamId: string | null;
  lastSentDims: TerminalScreenStreamDimensions | null;
  desiredDims: TerminalScreenStreamDimensions | null;
  draining: boolean;
  closed: boolean;
}

interface StreamControllerState {
  currentAttempt: AttemptResizeState | null;
  pendingDims: TerminalScreenStreamDimensions | null;
  stopped: boolean;
  stopLoop: (() => void) | null;
}

type ResizeCallOutcome =
  | { readonly ok: true; readonly output: ResizeTerminalScreenOutput }
  | { readonly ok: false; readonly aborted: boolean; readonly code: BoardApiErrorCode | null };

const isAborted = (signal: AbortSignal): boolean => signal.aborted;
const isValidDim = (value: number): boolean => Number.isInteger(value) && value >= 1 && value <= MAX_TERMINAL_DIMENSION;

function isAttemptActive(attempt: AttemptResizeState, ctrl: StreamControllerState): boolean {
  return !ctrl.stopped && !attempt.closed && ctrl.currentAttempt === attempt;
}

function sameDims(a: TerminalScreenStreamDimensions | null, b: TerminalScreenStreamDimensions | null): boolean {
  return a !== null && b !== null && a.cols === b.cols && a.rows === b.rows;
}

export function createOrpcTerminalScreenStreamAdapter(client: BoardContractClient): TerminalScreenStreamAdapter {
  return {
    watchScreen: (input, options) => client.terminals.watchScreen(input, { signal: options.signal }),
    resizeScreen: (input, options) => client.terminals.resizeScreen(input, options?.signal !== undefined ? { signal: options.signal } : undefined),
    sendScreenInput: (input, options) => client.terminals.sendScreenInput(input, options?.signal !== undefined ? { signal: options.signal } : undefined),
  };
}

function stopOnFatalResizeError(ctrl: StreamControllerState, attempt: AttemptResizeState): void {
  ctrl.stopped = true;
  ctrl.pendingDims = null;
  attempt.desiredDims = null;
  attempt.inputQueue.close();
  ctrl.stopLoop?.();
}

function handleAttemptResizeFailure(
  attempt: AttemptResizeState, ctrl: StreamControllerState, options: TerminalScreenStreamOptions, aborted: boolean, code: BoardApiErrorCode | null,
): boolean {
  if (!isAttemptActive(attempt, ctrl) || aborted) return false;
  if (code === "UNAUTHORIZED") { stopOnFatalResizeError(ctrl, attempt); options.onUnauthorized(); return false; }
  if (code === "CONTRACT_VERSION_MISMATCH") { stopOnFatalResizeError(ctrl, attempt); options.onVersionMismatch(); return false; }
  attempt.lastSentDims = null;
  return attempt.desiredDims !== null;
}

async function callResizeSafe(
  options: TerminalScreenStreamOptions, streamId: string, target: TerminalScreenStreamDimensions, signal: AbortSignal,
): Promise<ResizeCallOutcome> {
  if (options.adapter.resizeScreen === undefined) return { ok: false, aborted: true, code: null };
  try {
    const output = await options.adapter.resizeScreen({ terminalId: options.terminalId, streamId, cols: target.cols, rows: target.rows }, { signal });
    return { ok: true, output };
  } catch (err: unknown) {
    const aborted = isAborted(signal);
    return { ok: false, aborted, code: aborted ? null : classifyApiError(err) };
  }
}

function applyResizeOutcome(
  attempt: AttemptResizeState, ctrl: StreamControllerState, options: TerminalScreenStreamOptions, streamId: string, target: TerminalScreenStreamDimensions, res: ResizeCallOutcome,
): boolean {
  if (!res.ok) return handleAttemptResizeFailure(attempt, ctrl, options, res.aborted, res.code);
  if (isAttemptActive(attempt, ctrl) && attempt.activeStreamId === streamId && sameDims(attempt.lastSentDims, target)) {
    attempt.lastSentDims = { cols: res.output.cols, rows: res.output.rows };
  }
  return true;
}

async function drainResizeQueue(attempt: AttemptResizeState, ctrl: StreamControllerState, options: TerminalScreenStreamOptions): Promise<void> {
  try {
    while (isAttemptActive(attempt, ctrl) && attempt.activeStreamId !== null && attempt.desiredDims !== null) {
      const target = attempt.desiredDims;
      attempt.desiredDims = null;
      if (sameDims(attempt.lastSentDims, target)) continue;
      const streamId = attempt.activeStreamId;
      attempt.lastSentDims = target;
      const res = await callResizeSafe(options, streamId, target, attempt.signal);
      if (!applyResizeOutcome(attempt, ctrl, options, streamId, target, res)) return;
    }
  } finally {
    attempt.draining = false;
  }
}

function triggerResizeDrain(attempt: AttemptResizeState, ctrl: StreamControllerState, options: TerminalScreenStreamOptions): void {
  if (attempt.draining || !isAttemptActive(attempt, ctrl)) return;
  attempt.draining = true;
  drainResizeQueue(attempt, ctrl, options).catch((err: unknown) => {
    const aborted = isAborted(attempt.signal);
    handleAttemptResizeFailure(attempt, ctrl, options, aborted, aborted ? null : classifyApiError(err));
  });
}

function enqueueResizeRequest(ctrl: StreamControllerState, options: TerminalScreenStreamOptions, cols: number, rows: number): void {
  if (ctrl.stopped || options.adapter.resizeScreen === undefined || !isValidDim(cols) || !isValidDim(rows)) return;
  const next: TerminalScreenStreamDimensions = { cols, rows };
  const attempt = ctrl.currentAttempt;
  if (attempt === null || attempt.closed) { ctrl.pendingDims = next; return; }
  if (attempt.activeStreamId === null) { attempt.desiredDims = next; return; }
  if (!attempt.draining && sameDims(attempt.lastSentDims, next)) { attempt.desiredDims = null; return; }
  attempt.desiredDims = next;
  triggerResizeDrain(attempt, ctrl, options);
}

function dispatchScreenEvent(
  ev: TerminalScreenStreamEvent, options: TerminalScreenStreamOptions, attempt: AttemptResizeState, ctrl: StreamControllerState, isReconnect: boolean, receivedInit: boolean,
): ReconnectLoopOutcome | null {
  switch (ev.kind) {
    case "init":
      attempt.lastSentDims = { cols: ev.cols, rows: ev.rows };
      attempt.activeStreamId = ev.streamId !== undefined && ev.streamId.length > 0 ? ev.streamId : null;
      attempt.inputQueue.bindStreamId(attempt.activeStreamId);
      options.onInit(ev.cols, ev.rows, isReconnect, ev.streamId);
      if (attempt.activeStreamId !== null && attempt.desiredDims !== null) {
        if (sameDims(attempt.desiredDims, attempt.lastSentDims)) attempt.desiredDims = null;
        else triggerResizeDrain(attempt, ctrl, options);
      }
      return null;
    case "output":
      options.onOutput(ev.data);
      return null;
    case "resize":
      options.onResize(ev.cols, ev.rows);
      return null;
    case "end":
      attempt.inputQueue.close();
      if (ev.reason === DISCONNECTED_END_REASON) return { action: "retry", resetBackoff: receivedInit };
      options.onEnded(ev.reason);
      return { action: "stop" };
  }
}

function buildWatchInput(options: TerminalScreenStreamOptions): { readonly input: WatchTerminalScreenInput; readonly dims: TerminalScreenStreamDimensions | null } {
  const raw = options.getDimensions?.() ?? null;
  if (raw !== null && isValidDim(raw.cols) && isValidDim(raw.rows)) {
    return { input: { terminalId: options.terminalId, cols: raw.cols, rows: raw.rows }, dims: { cols: raw.cols, rows: raw.rows } };
  }
  return { input: { terminalId: options.terminalId }, dims: null };
}

function createAttemptState(options: TerminalScreenStreamOptions, ctrl: StreamControllerState, signal: AbortSignal, dims: TerminalScreenStreamDimensions | null, queued: TerminalScreenStreamDimensions | null): AttemptResizeState {
  const hasSendInput = options.adapter.sendScreenInput !== undefined;
  const attempt: AttemptResizeState = {
    signal,
    inputQueue: createTerminalAttemptInputQueue(signal, {
      terminalId: options.terminalId,
      ...(hasSendInput
        ? {
            sendScreenInput: (inp, opts) =>
              options.adapter.sendScreenInput !== undefined
                ? options.adapter.sendScreenInput(inp, opts)
                : Promise.resolve({ bytes: 0 }),
          }
        : {}),
      onUnauthorized: options.onUnauthorized,
      onVersionMismatch: options.onVersionMismatch,
      onFatalStop: () => { stopOnFatalResizeError(ctrl, attempt); },
    }),
    activeStreamId: null, lastSentDims: dims, desiredDims: dims !== null ? null : queued, draining: false, closed: false,
  };
  return attempt;
}

async function consumeScreenStreamOnce(
  options: TerminalScreenStreamOptions, ctrl: StreamControllerState, outerSignal: AbortSignal, isReconnect: boolean, progress: { receivedInit: boolean },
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
      const done = dispatchScreenEvent(ev, options, attempt, ctrl, isReconnect, progress.receivedInit);
      if (done !== null) return done;
    }
    return { action: "retry", resetBackoff: progress.receivedInit };
  } finally {
    attempt.closed = true;
    attempt.desiredDims = null;
    attempt.inputQueue.close();
    if (ctrl.currentAttempt === attempt) ctrl.currentAttempt = null;
    attemptController.abort();
    outerSignal.removeEventListener("abort", forwardAbort);
  }
}

async function runScreenAttempt(
  options: TerminalScreenStreamOptions, ctrl: StreamControllerState, signal: AbortSignal, isReconnect: boolean,
): Promise<ReconnectLoopOutcome> {
  const progress = { receivedInit: false };
  try {
    const outcome = await consumeScreenStreamOnce(options, ctrl, signal, isReconnect, progress);
    return isAborted(signal) ? { action: "stop" } : outcome;
  } catch (err: unknown) {
    if (isAborted(signal)) return { action: "stop" };
    const code: BoardApiErrorCode = classifyApiError(err);
    if (code === "UNAUTHORIZED") { options.onUnauthorized(); return { action: "stop" }; }
    if (code === "CONTRACT_VERSION_MISMATCH") { options.onVersionMismatch(); return { action: "stop" }; }
    if (code === "TERMINAL_NOT_FOUND") { options.onEnded("not_found"); return { action: "stop" }; }
    return { action: "retry", resetBackoff: progress.receivedInit };
  }
}

export function startTerminalScreenStream(options: TerminalScreenStreamOptions): TerminalScreenStreamHandle {
  const ctrl: StreamControllerState = { currentAttempt: null, pendingDims: null, stopped: false, stopLoop: null };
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
        ctrl.currentAttempt.closed = true;
        ctrl.currentAttempt.desiredDims = null;
        ctrl.currentAttempt.inputQueue.close();
        ctrl.currentAttempt = null;
      }
      loop.stop();
    },
    done: loop.done,
    requestResize(cols: number, rows: number): void { enqueueResizeRequest(ctrl, options, cols, rows); },
    sendInput(data: string): void {
      if (!ctrl.stopped && data.length > 0 && ctrl.currentAttempt !== null && !ctrl.currentAttempt.closed) {
        ctrl.currentAttempt.inputQueue.enqueue(data);
      }
    },
  };
}
