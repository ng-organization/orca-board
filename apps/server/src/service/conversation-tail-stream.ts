import { DividerBlockSchema, type AgentId, type ConversationEvent, type ConversationSessionId } from "@orca-board/contract";
import { makeBlockId } from "../adapters/block-sanitizer.ts";

export interface TailSubscriber {
  readonly buffer: ConversationEvent[];
  notify: (() => void) | null;
  closed: boolean;
}

function waitForTailWake(sub: TailSubscriber, signal: AbortSignal | undefined): Promise<void> {
  if (sub.buffer.length > 0 || sub.closed || signal?.aborted === true) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = (): void => { sub.notify = null; resolve(); };
    sub.notify = (): void => { signal?.removeEventListener("abort", onAbort); sub.notify = null; resolve(); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function waitForPromiseOrAbort(pending: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return pending;
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onDone = (): void => {
      signal.removeEventListener("abort", onDone);
      resolve();
    };
    signal.addEventListener("abort", onDone, { once: true });
    pending.then(onDone, onDone);
  });
}

async function* drainTailSubscriberBody(params: {
  readonly sub: TailSubscriber;
  readonly replay: readonly ConversationEvent[];
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  readonly onFinish: () => void;
}): AsyncGenerator<ConversationEvent, void, void> {
  const { sub, replay, signal, onAbort, onFinish } = params;
  try {
    for (const frame of replay) { if (signal?.aborted === true) return; yield frame; }
    while (signal?.aborted !== true && (!sub.closed || sub.buffer.length > 0)) {
      if (sub.buffer.length === 0) { await waitForTailWake(sub, signal); continue; }
      const next = sub.buffer.shift();
      if (next !== undefined) yield next;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    onFinish();
  }
}

/**
 * Wraps the drain generator so cleanup runs once even when `return()`/`throw()`/dispose is called
 * before the first `next()` (a native async generator skips its `finally` in that state).
 */
export function drainTailSubscriber(params: {
  readonly sub: TailSubscriber;
  readonly replay: readonly ConversationEvent[];
  readonly signal: AbortSignal | undefined;
  readonly onAbort: () => void;
  readonly onFinish: () => void;
}): AsyncGenerator<ConversationEvent, void, void> {
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    params.signal?.removeEventListener("abort", params.onAbort);
    params.onFinish();
  };
  const inner = drainTailSubscriberBody({ ...params, onFinish: cleanup });
  const wrapper: AsyncGenerator<ConversationEvent, void, void> = {
    [Symbol.asyncIterator]: () => wrapper,
    next: (...args) => inner.next(...args),
    return: async (value) => { cleanup(); return inner.return(value); },
    throw: async (err?: unknown) => { cleanup(); return inner.throw(err); },
    [Symbol.asyncDispose]: async () => { cleanup(); await inner[Symbol.asyncDispose](); },
  };
  return wrapper;
}

export async function* emptyConversationStream(): AsyncGenerator<ConversationEvent, void, void> {
  // intentionally yields nothing
}

export function buildSessionSwitchedEvent(params: {
  readonly seq: number;
  readonly nowIso: string;
  readonly agentId: AgentId;
  readonly previous: ConversationSessionId | null;
  readonly next: ConversationSessionId;
}): ConversationEvent {
  const { seq, nowIso, agentId, previous, next } = params;
  const divider = DividerBlockSchema.parse({
    kind: "divider", id: makeBlockId("sw", seq, 0), sessionId: next,
    timestamp: nowIso, reason: "session_switched", summary: null, previousSessionId: previous,
  });
  return { kind: "conversation_session_switched", seq, serverTime: nowIso, agentId, previousSessionId: previous, sessionId: next, divider };
}

export function buildInitialReplayFrames(params: {
  readonly afterSeq: number | undefined;
  readonly currentSeq: number;
  readonly recentEvents: readonly ConversationEvent[];
  readonly agentId: AgentId;
  readonly currentSessionId: ConversationSessionId | null;
  readonly nowIso: string;
}): readonly ConversationEvent[] {
  if (params.afterSeq === undefined) return [];
  const oldest = params.recentEvents[0]?.seq ?? null;
  if (params.afterSeq > params.currentSeq || (oldest !== null && params.afterSeq < oldest - 1)) {
    return [{
      kind: "conversation_reset",
      seq: params.currentSeq,
      serverTime: params.nowIso,
      agentId: params.agentId,
      reason: "resync",
      sessionId: params.currentSessionId,
    }];
  }
  return params.recentEvents.filter((ev) => ev.seq > (params.afterSeq ?? 0));
}
