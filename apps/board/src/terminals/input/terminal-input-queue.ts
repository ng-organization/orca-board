import {
  MAX_TERMINAL_SCREEN_INPUT_BYTES,
  type SendTerminalScreenInput,
  type SendTerminalScreenOutput,
  type TerminalId,
} from "@orca-board/contract";
import { classifyApiError, type BoardApiErrorCode } from "../../shared/api/api-client.ts";

export interface TerminalInputSenderOptions {
  readonly terminalId: TerminalId;
  readonly sendScreenInput?:
    | ((
        input: SendTerminalScreenInput,
        options?: { readonly signal?: AbortSignal },
      ) => Promise<SendTerminalScreenOutput>)
    | undefined;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly onFatalStop: () => void;
}

export interface TerminalAttemptInputQueue {
  readonly bindStreamId: (streamId: string | null) => void;
  readonly enqueue: (data: string) => void;
  readonly close: () => void;
}

type SendCallOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly aborted: boolean; readonly code: BoardApiErrorCode | null };

export const MAX_PENDING_TERMINAL_INPUT_BYTES = 256 * 1024;

const textEncoder = new TextEncoder();

interface QueuedInputChunk {
  readonly text: string;
  readonly bytes: number;
}

function splitUtf8Chunks(text: string, maxBytes: number, totalBytes: number): QueuedInputChunk[] {
  if (text.length === 0) return [];
  if (totalBytes <= maxBytes) return [{ text, bytes: totalBytes }];
  const chunks: QueuedInputChunk[] = [];
  let current = "";
  let currentBytes = 0;
  for (const codePoint of text) {
    const cpBytes = textEncoder.encode(codePoint).byteLength;
    if (currentBytes + cpBytes > maxBytes && current.length > 0) {
      chunks.push({ text: current, bytes: currentBytes });
      current = codePoint;
      currentBytes = cpBytes;
    } else {
      current += codePoint;
      currentBytes += cpBytes;
    }
  }
  if (current.length > 0) chunks.push({ text: current, bytes: currentBytes });
  return chunks;
}

function takeNextBatch(state: QueueRuntimeState, maxBytes: number): string | null {
  const first = state.queue.shift();
  if (first === undefined) return null;
  state.queuedBytes -= first.bytes;
  let combined = first.text;
  let combinedBytes = first.bytes;
  while (state.queue.length > 0) {
    const peek = state.queue[0];
    if (peek === undefined) break;
    if (combinedBytes + peek.bytes > maxBytes) break;
    state.queue.shift();
    state.queuedBytes -= peek.bytes;
    combined += peek.text;
    combinedBytes += peek.bytes;
  }
  return combined;
}

async function callSendInputSafe(
  options: TerminalInputSenderOptions,
  streamId: string,
  batch: string,
  signal: AbortSignal,
): Promise<SendCallOutcome> {
  if (options.sendScreenInput === undefined) return { ok: false, aborted: true, code: null };
  try {
    await options.sendScreenInput({ terminalId: options.terminalId, streamId, data: batch }, { signal });
    return { ok: true };
  } catch (err: unknown) {
    const aborted = signal.aborted;
    return { ok: false, aborted, code: aborted ? null : classifyApiError(err) };
  }
}

interface QueueRuntimeState {
  readonly signal: AbortSignal;
  readonly options: TerminalInputSenderOptions;
  readonly queue: QueuedInputChunk[];
  queuedBytes: number;
  activeStreamId: string | null;
  draining: boolean;
  closed: boolean;
}

function clearQueue(state: QueueRuntimeState): void {
  state.queue.length = 0;
  state.queuedBytes = 0;
}

function handleSendFailure(state: QueueRuntimeState, res: SendCallOutcome): boolean {
  if (res.ok) return true;
  if (state.closed || res.aborted || state.signal.aborted) return false;
  if (res.code === "UNAUTHORIZED") {
    state.closed = true;
    clearQueue(state);
    state.options.onFatalStop();
    state.options.onUnauthorized();
    return false;
  }
  if (res.code === "CONTRACT_VERSION_MISMATCH") {
    state.closed = true;
    clearQueue(state);
    state.options.onFatalStop();
    state.options.onVersionMismatch();
    return false;
  }
  return true;
}

async function drainInputQueue(state: QueueRuntimeState): Promise<void> {
  try {
    while (!state.closed && !state.signal.aborted && state.activeStreamId !== null) {
      const batch = takeNextBatch(state, MAX_TERMINAL_SCREEN_INPUT_BYTES);
      if (batch === null) return;
      const res = await callSendInputSafe(state.options, state.activeStreamId, batch, state.signal);
      if (!handleSendFailure(state, res)) return;
    }
  } finally {
    state.draining = false;
  }
}

function triggerInputDrain(state: QueueRuntimeState): void {
  if (
    state.draining ||
    state.closed ||
    state.signal.aborted ||
    state.activeStreamId === null ||
    state.queue.length === 0
  ) {
    return;
  }
  state.draining = true;
  drainInputQueue(state).catch((err: unknown) => {
    const aborted = state.signal.aborted;
    handleSendFailure(state, { ok: false, aborted, code: aborted ? null : classifyApiError(err) });
  });
}

export function createTerminalAttemptInputQueue(
  signal: AbortSignal,
  options: TerminalInputSenderOptions,
): TerminalAttemptInputQueue {
  const state: QueueRuntimeState = {
    signal,
    options,
    queue: [],
    queuedBytes: 0,
    activeStreamId: null,
    draining: false,
    closed: false,
  };
  return {
    bindStreamId(streamId: string | null): void {
      if (state.closed) return;
      state.activeStreamId = streamId;
      triggerInputDrain(state);
    },
    enqueue(data: string): void {
      if (state.closed || signal.aborted || options.sendScreenInput === undefined || data.length === 0) {
        return;
      }
      const incomingBytes = textEncoder.encode(data).byteLength;
      if (state.activeStreamId === null && state.queuedBytes + incomingBytes > MAX_PENDING_TERMINAL_INPUT_BYTES) {
        return;
      }
      for (const chunk of splitUtf8Chunks(data, MAX_TERMINAL_SCREEN_INPUT_BYTES, incomingBytes)) {
        state.queue.push(chunk);
        state.queuedBytes += chunk.bytes;
      }
      triggerInputDrain(state);
    },
    close(): void {
      state.closed = true;
      clearQueue(state);
    },
  };
}
