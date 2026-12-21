import type { ConversationEvent, ConversationSessionId, AgentId } from "@orca-board/contract";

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

export async function* drainTailSubscriber(params: {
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
