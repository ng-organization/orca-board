import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  postToBoardServiceWorker, subscribeServiceWorkerControllerChange, subscribeServiceWorkerMessages, warmBoardServiceWorkerTarget,
} from "../../alerts/service-worker-bridge.ts";
import type { PairingDeviceEnvironment } from "../../pairing/exchange/device-environment.ts";
import type { PairingTokenHolder } from "../../pairing/exchange/use-pairing-exchange.ts";
import type { CredentialStore } from "../../pairing/shell/auth.ts";
import type { AskDraftStore } from "../../questions/ask-user-draft.ts";
import type { QuestionStore } from "../../questions/question-store.ts";
import { ObservableState } from "../../shared/store/observable-store.ts";
import {
  appendComposerQuote, removeComposerQuoteAt, removeSentComposerQuotes, updateQuoteListForKey,
  type ComposerQuote, type QuoteDraftsController,
} from "../composer/composer-quote-format.ts";
import type { ComposerDraftStore } from "./composer-draft-store.ts";
import { SwDraftReplyMessageSchema, isDraftHandoffSnapshotEmpty, type DraftHandoffSnapshot } from "./sw-draft-handoff.ts";
import type { UnsentDrafts } from "./unsent-drafts.ts";

const SW_DRAFT_RESTORE_TIMEOUT_MS = 400;
const EMPTY_QUOTES: readonly ComposerQuote[] = [];

/** Per-agent unsent quote strips. Memory only. */
class QuoteDraftStore extends ObservableState<ReadonlyMap<string, readonly ComposerQuote[]>> {
  private readonly touchedKeys = new Set<string>();
  private mutationSeq = 0;

  constructor() { super(new Map()); }

  add(agentId: string, quote: ComposerQuote): void {
    this.touchedKeys.add(agentId);
    this.mutationSeq += 1;
    this.setSnapshot(updateQuoteListForKey(this.snapshot, agentId, (list) => appendComposerQuote(list, quote)));
  }

  removeAt(agentId: string, index: number): void {
    this.touchedKeys.add(agentId);
    this.mutationSeq += 1;
    this.setSnapshot(updateQuoteListForKey(this.snapshot, agentId, (list) => removeComposerQuoteAt(list, index)));
  }

  markSent(agentId: string, sentQuotes: readonly ComposerQuote[]): void {
    this.touchedKeys.add(agentId);
    this.mutationSeq += 1;
    this.setSnapshot(updateQuoteListForKey(this.snapshot, agentId, (list) => removeSentComposerQuotes(list, sentQuotes)));
  }

  ownerMutationSeq(): number { return this.mutationSeq; }

  exportForHandoff(): Record<string, ComposerQuote[]> {
    const out: Record<string, ComposerQuote[]> = {};
    for (const [key, quotes] of this.snapshot) {
      if (quotes.length > 0) out[key] = quotes.map((q) => ({ text: q.text, fromCode: q.fromCode }));
    }
    return out;
  }

  restoreFromHandoff(entries: Readonly<Record<string, readonly ComposerQuote[]>>): void {
    const nextMap = new Map(this.snapshot);
    let changed = false;
    for (const [key, list] of Object.entries(entries)) {
      if (this.touchedKeys.has(key) || this.snapshot.has(key) || list.length === 0) continue;
      nextMap.set(key, list.map((q) => ({ text: q.text, fromCode: q.fromCode })));
      changed = true;
    }
    if (changed) this.setSnapshot(nextMap);
  }

  clearAll(): void {
    this.touchedKeys.clear();
    this.mutationSeq = 0;
    if (this.snapshot.size > 0) this.setSnapshot(new Map());
  }
}

interface DraftHandoffStores {
  readonly composer: ComposerDraftStore;
  readonly quotes: QuoteDraftStore;
  readonly ask: AskDraftStore;
}

export interface DraftHandoffSessionContext {
  readonly questionStore: QuestionStore;
  readonly initialAttempt?: unknown;
  readonly initialToken?: string | null | undefined;
  readonly credentialStore?: CredentialStore | undefined;
  readonly tokenHolder?: PairingTokenHolder | undefined;
  readonly deviceEnvironment?: PairingDeviceEnvironment | undefined;
}

interface DraftReloadHandoffController {
  discardRemoteHandoff(): void;
  handoffOnLeave(reason: "visibilitychange" | "pagehide"): void;
  markPageShown(): void;
  markMounted(): void;
  markDisposed(): void;
  syncEmptyTransition(): void;
  startInitialRestore(questionStore: QuestionStore, discardImmediately: boolean): () => void;
}

function buildHandoffSnapshot(stores: DraftHandoffStores): DraftHandoffSnapshot {
  return {
    composers: { ...stores.composer.exportForHandoff() },
    quotes: stores.quotes.exportForHandoff(),
    asks: { ...stores.ask.exportForHandoff() },
  };
}

function totalOwnerMutationSeq(stores: DraftHandoffStores): number {
  return stores.composer.ownerMutationSeq() + stores.quotes.ownerMutationSeq() + stores.ask.ownerMutationSeq();
}

function isForegroundDocument(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function applyRestoredSnapshot(stores: DraftHandoffStores, questionStore: QuestionStore, snapshot: DraftHandoffSnapshot): void {
  stores.composer.restoreFromHandoff(snapshot.composers);
  stores.quotes.restoreFromHandoff(snapshot.quotes);
  stores.ask.restoreFromHandoff(snapshot.asks);
  const qSnap = questionStore.getSnapshot();
  if (qSnap.hasLoaded === true) stores.ask.keepOnlyPending(qSnap.questions);
}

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

function runSwTakeQuery(params: {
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

function createDraftReloadHandoffController(stores: DraftHandoffStores): DraftReloadHandoffController {
  let clearGeneration = 0;
  let restoreSettled = false;
  let handedOffNonEmpty = false;
  let invalidatedByAuth = false;
  let pageLeft = false;
  let disposed = false;
  let lastSyncedOwnerSeq = 0;

  return {
    discardRemoteHandoff() {
      if (disposed) return;
      clearGeneration += 1; restoreSettled = true; handedOffNonEmpty = false;
      invalidatedByAuth = true; lastSyncedOwnerSeq = totalOwnerMutationSeq(stores);
      postToBoardServiceWorker({ type: "orca:clear-unsent-drafts" });
    },
    handoffOnLeave(reason) {
      if (disposed) return;
      if (reason === "pagehide") pageLeft = true;
      const ownerSeq = totalOwnerMutationSeq(stores);
      const mutated = ownerSeq > 0;
      if (mutated) invalidatedByAuth = false;
      if (invalidatedByAuth || (!restoreSettled && !mutated)) return;
      const snapshot = buildHandoffSnapshot(stores);
      postToBoardServiceWorker({ type: "orca:handoff-unsent-drafts", snapshot });
      handedOffNonEmpty = !isDraftHandoffSnapshotEmpty(snapshot);
      lastSyncedOwnerSeq = ownerSeq;
    },
    markPageShown() { pageLeft = false; },
    markMounted() { disposed = false; },
    markDisposed() { disposed = true; },
    syncEmptyTransition() {
      if (disposed || pageLeft || !isForegroundDocument()) return;
      const ownerSeq = totalOwnerMutationSeq(stores);
      if (ownerSeq === lastSyncedOwnerSeq) return;
      lastSyncedOwnerSeq = ownerSeq;
      if (ownerSeq > 0) invalidatedByAuth = false;
      if (handedOffNonEmpty && isDraftHandoffSnapshotEmpty(buildHandoffSnapshot(stores))) {
        handedOffNonEmpty = false;
        postToBoardServiceWorker({ type: "orca:clear-unsent-drafts" });
      }
    },
    startInitialRestore(questionStore, discardImmediately) {
      warmBoardServiceWorkerTarget();
      if (discardImmediately) { this.discardRemoteHandoff(); return () => undefined; }
      const genAtStart = clearGeneration;
      return runSwTakeQuery({
        onReply: (handoffId, snapshot) => {
          if (disposed) return;
          restoreSettled = true;
          if (handoffId !== null) postToBoardServiceWorker({ type: "orca:ack-unsent-drafts", handoffId });
          if (clearGeneration === genAtStart && snapshot !== null) applyRestoredSnapshot(stores, questionStore, snapshot);
        },
        onTimeout: () => { if (!disposed) restoreSettled = true; },
      });
    },
  };
}

function shouldDiscardOnMount(ctx: DraftHandoffSessionContext): boolean {
  if (ctx.initialAttempt !== undefined && ctx.initialAttempt !== null) return true;
  if (ctx.deviceEnvironment?.requiresHomeScreenGuide === true) return true;
  if (ctx.initialToken === null && ctx.credentialStore !== undefined && ctx.credentialStore.hydrate === undefined) {
    return ctx.credentialStore.read() === null;
  }
  return false;
}

function useDraftReloadHandoff(
  controller: DraftReloadHandoffController, stores: DraftHandoffStores, ctx: DraftHandoffSessionContext,
): void {
  const { questionStore, initialAttempt, initialToken, credentialStore, tokenHolder, deviceEnvironment } = ctx;
  const discardOnMount = shouldDiscardOnMount({
    questionStore, initialAttempt, initialToken, credentialStore, tokenHolder, deviceEnvironment,
  });

  useLayoutEffect(() => {
    controller.markMounted();
    return () => { controller.markDisposed(); };
  }, [controller]);

  useEffect(() => controller.startInitialRestore(questionStore, discardOnMount), [controller, discardOnMount, questionStore]);

  useEffect(() => {
    if (discardOnMount || initialToken !== null || credentialStore?.hydrate === undefined) return undefined;
    let cancelled = false;
    credentialStore.hydrate()
      .then((hydrated) => {
        if (cancelled || hydrated !== null || (tokenHolder !== undefined && tokenHolder.get() !== null)) return;
        stores.composer.clearAll(); stores.quotes.clearAll(); stores.ask.clearAll();
        controller.discardRemoteHandoff();
      })
      .catch((err: unknown) => ({ ok: false as const, reason: err instanceof Error ? err.message : String(err) }));
    return () => { cancelled = true; };
  }, [controller, credentialStore, discardOnMount, initialToken, stores, tokenHolder]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return undefined;
    const onPageHide = (): void => { controller.handoffOnLeave("pagehide"); };
    const onPageShow = (): void => { controller.markPageShown(); };
    const onVisibilityChange = (): void => {
      if (document.visibilityState === "hidden") controller.handoffOnLeave("visibilitychange");
      else controller.markPageShown();
    };
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [controller]);
}

export function useQuoteDraftsWithReloadHandoff(
  unsent: UnsentDrafts, session: DraftHandoffSessionContext, onQuoteChange: () => void,
): QuoteDraftsController {
  const [bundle] = useState(() => {
    const quotes = new QuoteDraftStore();
    const stores = { composer: unsent.composer, quotes, ask: unsent.ask };
    return { quotes, stores, handoff: createDraftReloadHandoffController(stores) };
  });
  useDraftReloadHandoff(bundle.handoff, bundle.stores, session);
  useEffect(() => {
    const unsubs = [
      unsent.composer.subscribe(() => { bundle.handoff.syncEmptyTransition(); }),
      unsent.ask.subscribe(() => { bundle.handoff.syncEmptyTransition(); }),
      bundle.quotes.subscribe(() => { bundle.handoff.syncEmptyTransition(); onQuoteChange(); }),
    ];
    return () => { for (const unsub of unsubs) unsub(); };
  }, [bundle, onQuoteChange, unsent]);
  const byAgent = useSyncExternalStore((l) => bundle.quotes.subscribe(l), () => bundle.quotes.getSnapshot());
  const addQuote = useCallback((id: string, q: ComposerQuote): void => { bundle.quotes.add(id, q); }, [bundle]);
  const removeQuote = useCallback((id: string, idx: number): void => { bundle.quotes.removeAt(id, idx); }, [bundle]);
  const markQuotesSent = useCallback((id: string, sent: readonly ComposerQuote[]): void => { bundle.quotes.markSent(id, sent); }, [bundle]);
  const clearAll = useCallback((): void => {
    bundle.quotes.clearAll(); unsent.clearAll(); bundle.handoff.discardRemoteHandoff();
  }, [bundle, unsent]);
  const getQuotes = useCallback((id: string): readonly ComposerQuote[] => byAgent.get(id) ?? EMPTY_QUOTES, [byAgent]);
  const hasAnyQuotes = useCallback((): boolean => byAgent.size > 0 || unsent.hasUnsent(), [byAgent, unsent]);
  return useMemo(
    () => ({ getQuotes, addQuote, removeQuote, markQuotesSent, clearAll, hasAnyQuotes, unsent }),
    [getQuotes, addQuote, removeQuote, markQuotesSent, clearAll, hasAnyQuotes, unsent],
  );
}
