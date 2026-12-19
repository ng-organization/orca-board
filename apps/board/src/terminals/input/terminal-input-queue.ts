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

const textEncoder = new TextEncoder();

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  if (text.length === 0) return [];
  if (textEncoder.encode(text).byteLength <= maxBytes) return [text];
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const codePoint of text) {
    const cpBytes = textEncoder.encode(codePoint).byteLength;
    if (currentBytes + cpBytes > maxBytes && current.length > 0) {
      chunks.push(current);
      current = codePoint;
      currentBytes = cpBytes;
    } else {
      current += codePoint;
      currentBytes += cpBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function takeNextBatch(queue: string[], maxBytes: number): string | null {
  const first = queue.shift();
  if (first === undefined) return null;
  let combined = first;
  let combinedBytes = textEncoder.encode(first).byteLength;
  while (queue.length > 0) {
    const peek = queue[0];
    if (peek === undefined) break;
    const peekBytes = textEncoder.encode(peek).byteLength;
    if (combinedBytes + peekBytes > maxBytes) break;
    queue.shift();
    combined += peek;
    combinedBytes += peekBytes;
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
  readonly queue: string[];
  activeStreamId: string | null;
  draining: boolean;
  closed: boolean;
}

function handleSendFailure(state: QueueRuntimeState, res: SendCallOutcome): boolean {
  if (res.ok) return true;
  if (state.closed || res.aborted || state.signal.aborted) return false;
  if (res.code === "UNAUTHORIZED") {
    state.closed = true;
    state.queue.length = 0;
    state.options.onFatalStop();
    state.options.onUnauthorized();
    return false;
  }
  if (res.code === "CONTRACT_VERSION_MISMATCH") {
    state.closed = true;
    state.queue.length = 0;
    state.options.onFatalStop();
    state.options.onVersionMismatch();
    return false;
  }
  return true;
}

async function drainInputQueue(state: QueueRuntimeState): Promise<void> {
  try {
    while (!state.closed && !state.signal.aborted && state.activeStreamId !== null) {
      const batch = takeNextBatch(state.queue, MAX_TERMINAL_SCREEN_INPUT_BYTES);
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
      for (const chunk of splitUtf8Chunks(data, MAX_TERMINAL_SCREEN_INPUT_BYTES)) {
        state.queue.push(chunk);
      }
      triggerInputDrain(state);
    },
    close(): void {
      state.closed = true;
      state.queue.length = 0;
    },
  };
}
