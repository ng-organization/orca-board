import type {
  ResizeTerminalScreenInput,
  ResizeTerminalScreenOutput,
  TerminalId,
} from "@orca-board/contract";
import { classifyApiError, type BoardApiErrorCode } from "../../shared/api/api-client.ts";

export interface TerminalScreenStreamDimensions {
  readonly cols: number;
  readonly rows: number;
}

export interface TerminalResizeSenderOptions {
  readonly terminalId: TerminalId;
  readonly resizeScreen?:
    | ((
        input: ResizeTerminalScreenInput,
        options?: { readonly signal?: AbortSignal },
      ) => Promise<ResizeTerminalScreenOutput>)
    | undefined;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly onFatalStop: () => void;
}

export interface TerminalAttemptResizeQueue {
  readonly onInit: (cols: number, rows: number, streamId: string | null) => void;
  readonly requestResize: (cols: number, rows: number) => void;
  readonly close: () => void;
}

type ResizeCallOutcome =
  | { readonly ok: true; readonly output: ResizeTerminalScreenOutput }
  | { readonly ok: false; readonly aborted: boolean; readonly code: BoardApiErrorCode | null };

interface ResizeQueueState {
  readonly signal: AbortSignal;
  readonly options: TerminalResizeSenderOptions;
  activeStreamId: string | null;
  lastSentDims: TerminalScreenStreamDimensions | null;
  desiredDims: TerminalScreenStreamDimensions | null;
  draining: boolean;
  closed: boolean;
}

const MAX_TERMINAL_DIMENSION = 65_535;

export function isValidTerminalDimension(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= MAX_TERMINAL_DIMENSION;
}

function sameTerminalDimensions(
  a: TerminalScreenStreamDimensions | null,
  b: TerminalScreenStreamDimensions | null,
): boolean {
  return a !== null && b !== null && a.cols === b.cols && a.rows === b.rows;
}

function isQueueActive(state: ResizeQueueState): boolean {
  return !state.closed && !state.signal.aborted;
}

function handleResizeFailure(
  state: ResizeQueueState,
  aborted: boolean,
  code: BoardApiErrorCode | null,
): boolean {
  if (!isQueueActive(state) || aborted) return false;
  if (code === "UNAUTHORIZED") {
    state.closed = true;
    state.desiredDims = null;
    state.options.onFatalStop();
    state.options.onUnauthorized();
    return false;
  }
  if (code === "CONTRACT_VERSION_MISMATCH") {
    state.closed = true;
    state.desiredDims = null;
    state.options.onFatalStop();
    state.options.onVersionMismatch();
    return false;
  }
  state.lastSentDims = null;
  return state.desiredDims !== null;
}

async function callResizeSafe(
  options: TerminalResizeSenderOptions,
  streamId: string,
  target: TerminalScreenStreamDimensions,
  signal: AbortSignal,
): Promise<ResizeCallOutcome> {
  if (options.resizeScreen === undefined) {
    return { ok: false, aborted: true, code: null };
  }
  try {
    const output = await options.resizeScreen(
      {
        terminalId: options.terminalId,
        streamId,
        cols: target.cols,
        rows: target.rows,
      },
      { signal },
    );
    return { ok: true, output };
  } catch (err: unknown) {
    const aborted = signal.aborted;
    return { ok: false, aborted, code: aborted ? null : classifyApiError(err) };
  }
}

function applyResizeOutcome(
  state: ResizeQueueState,
  streamId: string,
  target: TerminalScreenStreamDimensions,
  res: ResizeCallOutcome,
): boolean {
  if (!res.ok) {
    return handleResizeFailure(state, res.aborted, res.code);
  }
  if (
    isQueueActive(state) &&
    state.activeStreamId === streamId &&
    sameTerminalDimensions(state.lastSentDims, target)
  ) {
    state.lastSentDims = { cols: res.output.cols, rows: res.output.rows };
  }
  return true;
}

async function drainResizeQueue(state: ResizeQueueState): Promise<void> {
  try {
    while (
      isQueueActive(state) &&
      state.activeStreamId !== null &&
      state.desiredDims !== null
    ) {
      const target = state.desiredDims;
      state.desiredDims = null;
      if (sameTerminalDimensions(state.lastSentDims, target)) continue;
      const streamId = state.activeStreamId;
      state.lastSentDims = target;
      const res = await callResizeSafe(state.options, streamId, target, state.signal);
      if (!applyResizeOutcome(state, streamId, target, res)) return;
    }
  } finally {
    state.draining = false;
  }
}

function triggerResizeDrain(state: ResizeQueueState): void {
  if (state.draining || !isQueueActive(state)) return;
  state.draining = true;
  drainResizeQueue(state).catch((err: unknown) => {
    const aborted = state.signal.aborted;
    handleResizeFailure(state, aborted, aborted ? null : classifyApiError(err));
  });
}

export function createTerminalAttemptResizeQueue(
  signal: AbortSignal,
  options: TerminalResizeSenderOptions,
  initialDims: TerminalScreenStreamDimensions | null,
  queuedDims: TerminalScreenStreamDimensions | null,
): TerminalAttemptResizeQueue {
  const state: ResizeQueueState = {
    signal,
    options,
    activeStreamId: null,
    lastSentDims: initialDims,
    desiredDims: initialDims !== null ? null : queuedDims,
    draining: false,
    closed: false,
  };
  return {
    onInit(cols: number, rows: number, streamId: string | null): void {
      state.lastSentDims = { cols, rows };
      state.activeStreamId = streamId;
      if (state.activeStreamId === null || state.desiredDims === null) return;
      if (sameTerminalDimensions(state.desiredDims, state.lastSentDims)) {
        state.desiredDims = null;
        return;
      }
      triggerResizeDrain(state);
    },
    requestResize(cols: number, rows: number): void {
      if (!isQueueActive(state) || options.resizeScreen === undefined) return;
      if (!isValidTerminalDimension(cols) || !isValidTerminalDimension(rows)) return;
      const next: TerminalScreenStreamDimensions = { cols, rows };
      if (state.activeStreamId === null) {
        state.desiredDims = next;
        return;
      }
      if (!state.draining && sameTerminalDimensions(state.lastSentDims, next)) {
        state.desiredDims = null;
        return;
      }
      state.desiredDims = next;
      triggerResizeDrain(state);
    },
    close(): void {
      state.closed = true;
      state.desiredDims = null;
    },
  };
}
