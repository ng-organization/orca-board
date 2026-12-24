import {
  postToBoardServiceWorker, subscribeServiceWorkerControllerChange, subscribeServiceWorkerMessages,
} from "../../alerts/service-worker-bridge.ts";
import { SwDraftReplyMessageSchema, type DraftHandoffSnapshot } from "./sw-draft-handoff.ts";

const SW_DRAFT_RESTORE_TIMEOUT_MS = 400;

function openReplyChannel(onData: (raw: unknown) => void): MessageChannel | null {
  if (typeof MessageChannel !== "function") return null;
  const channel = new MessageChannel();
  channel.port1.addEventListener("message", (ev: MessageEvent<unknown>) => { onData(ev.data); });
  channel.port1.start();
  return channel;
}

function closeChannel(channel: MessageChannel | null): void {
  if (channel === null) return;
  channel.port1.close();
  channel.port2.close();
}

export function runSwTakeQuery(params: {
  readonly onReply: (handoffId: string | null, snapshot: DraftHandoffSnapshot | null) => void;
  readonly onTimeout: () => void;
}): () => void {
  let settled = false;
  let disposed = false;
  let attemptId = 0;
  let timerId: ReturnType<typeof globalThis.setTimeout> | null = null;
  let channel: MessageChannel | null = null;

  const stopTimer = (): void => { if (timerId !== null) { globalThis.clearTimeout(timerId); timerId = null; } };
  const handleRawReply = (raw: unknown): void => {
    if (settled || disposed) return;
    const parsed = SwDraftReplyMessageSchema.safeParse(raw);
    if (!parsed.success) return;
    settled = true; cleanup();
    params.onReply(parsed.data.handoffId, parsed.data.snapshot);
  };
  const sendTake = (): void => {
    if (settled || disposed) return;
    attemptId += 1;
    const currentAttempt = attemptId;
    stopTimer(); closeChannel(channel);
    channel = openReplyChannel((data) => { if (currentAttempt === attemptId) handleRawReply(data); });
    timerId = globalThis.setTimeout(() => {
      if (currentAttempt !== attemptId || settled || disposed) return;
      settled = true; cleanup(); params.onTimeout();
    }, SW_DRAFT_RESTORE_TIMEOUT_MS);
    postToBoardServiceWorker(
      { type: "orca:take-unsent-drafts" },
      channel !== null ? [channel.port2] : undefined,
      () => settled || disposed || currentAttempt !== attemptId,
    );
  };

  const unsubMessages = subscribeServiceWorkerMessages(handleRawReply);
  const unsubController = subscribeServiceWorkerControllerChange(sendTake);
  const cleanup = (): void => { stopTimer(); closeChannel(channel); channel = null; unsubMessages(); unsubController(); };

  sendTake();
  return () => { disposed = true; cleanup(); };
}
