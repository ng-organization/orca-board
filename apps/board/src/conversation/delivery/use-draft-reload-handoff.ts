import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { postToBoardServiceWorker, warmBoardServiceWorkerTarget } from "../../alerts/service-worker-bridge.ts";
import type { PairingDeviceEnvironment } from "../../pairing/exchange/device-environment.ts";
import type { PairingTokenHolder } from "../../pairing/exchange/use-pairing-exchange.ts";
import type { CredentialStore } from "../../pairing/shell/auth.ts";
import type { AskDraftStore } from "../../questions/ask-user-draft.ts";
import type { QuestionStore } from "../../questions/question-store.ts";
import { reportBackgroundFailure } from "../../shared/errors/report-background-failure.ts";
import type { ComposerQuote, QuoteDraftsController } from "../composer/composer-quote-format.ts";
import type { ComposerDraftStore } from "./composer-draft-store.ts";
import { runSwTakeQuery } from "./draft-reload-take-query.ts";
import type { OutboundSendStore } from "./outbound-send-store.ts";
import { EMPTY_QUOTES, QuoteDraftStore } from "./quote-draft-store.ts";
import { isDraftHandoffSnapshotEmpty, type DraftHandoffSnapshot } from "./sw-draft-handoff.ts";
import type { UnsentDrafts } from "./unsent-drafts.ts";

let globalDraftMutationSeq = 0;

interface DraftHandoffStores {
  readonly composer: ComposerDraftStore;
  readonly quotes: QuoteDraftStore;
  readonly ask: AskDraftStore;
  readonly outbound: OutboundSendStore;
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
  const outbox = stores.outbound.exportForHandoff();
  return {
    composers: { ...stores.composer.exportForHandoff() },
    quotes: stores.quotes.exportForHandoff(),
    asks: { ...stores.ask.exportForHandoff() },
    ...(Object.keys(outbox).length > 0 ? { outbox } : {}),
  };
}

function totalOwnerMutationSeq(stores: DraftHandoffStores): number {
  return (
    stores.composer.ownerMutationSeq() +
    stores.quotes.ownerMutationSeq() +
    stores.ask.ownerMutationSeq() +
    stores.outbound.ownerMutationSeq()
  );
}

function isForegroundDocument(): boolean {
  return typeof document === "undefined" || document.visibilityState === "visible";
}

function postOrderedDraftMutation(
  message:
    | { readonly type: "orca:handoff-unsent-drafts"; readonly snapshot: DraftHandoffSnapshot }
    | { readonly type: "orca:clear-unsent-drafts" },
): void {
  globalDraftMutationSeq += 1;
  const seq = globalDraftMutationSeq;
  postToBoardServiceWorker(message, undefined, () => globalDraftMutationSeq !== seq);
}

function applyRestoredSnapshot(stores: DraftHandoffStores, questionStore: QuestionStore, snapshot: DraftHandoffSnapshot): void {
  stores.quotes.restoreFromHandoff(snapshot.quotes);
  stores.composer.restoreFromHandoff(snapshot.composers);
  stores.ask.restoreFromHandoff(snapshot.asks);
  if (snapshot.outbox !== undefined) stores.outbound.restoreFromHandoff(snapshot.outbox);
  const qSnap = questionStore.getSnapshot();
  if (qSnap.hasLoaded === true) stores.ask.keepOnlyPending(qSnap.questions);
}

interface DraftHandoffControllerState {
  clearGeneration: number;
  restoreSettled: boolean;
  handedOffNonEmpty: boolean;
  invalidatedByAuth: boolean;
  pageLeft: boolean;
  disposed: boolean;
  lastSyncedOwnerSeq: number;
  lastFlushedEmptyOwnerSeq: number;
}

function flushHandoffOnLeave(
  state: DraftHandoffControllerState,
  stores: DraftHandoffStores,
  reason: "visibilitychange" | "pagehide",
): void {
  if (state.disposed) return;
  if (reason === "pagehide") state.pageLeft = true;
  const ownerSeq = totalOwnerMutationSeq(stores);
  if (ownerSeq > 0) state.invalidatedByAuth = false;
  if (state.invalidatedByAuth || (!state.restoreSettled && ownerSeq === 0)) return;
  const snapshot = buildHandoffSnapshot(stores);
  const isEmpty = isDraftHandoffSnapshotEmpty(snapshot);
  if (isEmpty && !state.handedOffNonEmpty && ownerSeq === state.lastFlushedEmptyOwnerSeq) return;
  postOrderedDraftMutation({ type: "orca:handoff-unsent-drafts", snapshot });
  state.handedOffNonEmpty = !isEmpty;
  state.lastSyncedOwnerSeq = ownerSeq;
  if (isEmpty) state.lastFlushedEmptyOwnerSeq = ownerSeq;
}

function syncDraftMutation(state: DraftHandoffControllerState, stores: DraftHandoffStores): void {
  if (state.disposed || state.pageLeft) return;
  const ownerSeq = totalOwnerMutationSeq(stores);
  if (ownerSeq === state.lastSyncedOwnerSeq) return;
  state.lastSyncedOwnerSeq = ownerSeq;
  if (ownerSeq > 0) state.invalidatedByAuth = false;
  const snapshot = buildHandoffSnapshot(stores);
  if (isDraftHandoffSnapshotEmpty(snapshot)) {
    if (!state.handedOffNonEmpty) return;
    state.handedOffNonEmpty = false;
    state.lastFlushedEmptyOwnerSeq = ownerSeq;
    postOrderedDraftMutation({ type: "orca:clear-unsent-drafts" });
    return;
  }
  if (!isForegroundDocument() || state.handedOffNonEmpty) {
    state.handedOffNonEmpty = true;
    postOrderedDraftMutation({ type: "orca:handoff-unsent-drafts", snapshot });
  }
}

function createDraftReloadHandoffController(stores: DraftHandoffStores): DraftReloadHandoffController {
  const state: DraftHandoffControllerState = {
    clearGeneration: 0,
    restoreSettled: false,
    handedOffNonEmpty: false,
    invalidatedByAuth: false,
    pageLeft: false,
    disposed: false,
    lastSyncedOwnerSeq: 0,
    lastFlushedEmptyOwnerSeq: 0,
  };

  return {
    discardRemoteHandoff() {
      if (state.disposed) return;
      const ownerSeq = totalOwnerMutationSeq(stores);
      state.clearGeneration += 1;
      state.restoreSettled = true;
      state.handedOffNonEmpty = false;
      state.invalidatedByAuth = true;
      state.lastSyncedOwnerSeq = ownerSeq;
      state.lastFlushedEmptyOwnerSeq = ownerSeq;
      postOrderedDraftMutation({ type: "orca:clear-unsent-drafts" });
    },
    handoffOnLeave(reason) {
      flushHandoffOnLeave(state, stores, reason);
    },
    markPageShown() { state.pageLeft = false; },
    markMounted() { state.disposed = false; },
    markDisposed() { state.disposed = true; },
    syncEmptyTransition() {
      syncDraftMutation(state, stores);
    },
    startInitialRestore(questionStore, discardImmediately) {
      warmBoardServiceWorkerTarget();
      if (discardImmediately) { this.discardRemoteHandoff(); return () => undefined; }
      const genAtStart = state.clearGeneration;
      return runSwTakeQuery({
        onReply: (handoffId, snapshot) => {
          if (state.disposed || state.pageLeft) return;
          state.restoreSettled = true;
          if (handoffId !== null) postToBoardServiceWorker({ type: "orca:ack-unsent-drafts", handoffId });
          if (state.clearGeneration !== genAtStart) return;
          if (snapshot !== null) applyRestoredSnapshot(stores, questionStore, snapshot);
          if (!isForegroundDocument()) flushHandoffOnLeave(state, stores, "visibilitychange");
        },
        onTimeout: () => { if (!state.disposed && !state.pageLeft) state.restoreSettled = true; },
      });
    },
  };
}

function shouldDiscardOnMount(ctx: DraftHandoffSessionContext, hasInitialAttempt: boolean): boolean {
  if (ctx.deviceEnvironment?.requiresHomeScreenGuide === true) return true;
  if (!hasInitialAttempt && ctx.initialToken === null && ctx.credentialStore !== undefined && ctx.credentialStore.hydrate === undefined) {
    return ctx.credentialStore.read() === null;
  }
  return false;
}

function useDraftReloadHandoff(
  controller: DraftReloadHandoffController, stores: DraftHandoffStores, ctx: DraftHandoffSessionContext,
): void {
  const { questionStore, initialAttempt, initialToken, credentialStore, tokenHolder, deviceEnvironment } = ctx;
  const hasInitialAttempt = initialAttempt !== undefined && initialAttempt !== null;
  const discardOnMount = shouldDiscardOnMount({
    questionStore, initialAttempt, initialToken, credentialStore, tokenHolder, deviceEnvironment,
  }, hasInitialAttempt);

  useLayoutEffect(() => {
    controller.markMounted();
    return () => { controller.markDisposed(); };
  }, [controller]);

  useEffect(() => controller.startInitialRestore(questionStore, discardOnMount), [controller, discardOnMount, questionStore]);

  useEffect(() => {
    if (discardOnMount || hasInitialAttempt || initialToken !== null || credentialStore?.hydrate === undefined) return undefined;
    let cancelled = false;
    credentialStore.hydrate()
      .then((hydrated) => {
        if (cancelled || hydrated !== null || (tokenHolder !== undefined && tokenHolder.get() !== null)) return;
        if (credentialStore.read() !== null) return;
        stores.composer.clearAll(); stores.quotes.clearAll(); stores.ask.clearAll(); stores.outbound.clearAll();
        controller.discardRemoteHandoff();
      })
      .catch((err: unknown) => {
        reportBackgroundFailure("credential_hydrate", err);
      });
    return () => { cancelled = true; };
  }, [controller, credentialStore, discardOnMount, hasInitialAttempt, initialToken, stores, tokenHolder]);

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
    const stores = { composer: unsent.composer, quotes, ask: unsent.ask, outbound: unsent.outbound };
    return { quotes, stores, handoff: createDraftReloadHandoffController(stores) };
  });
  useLayoutEffect(
    () => unsent.composer.bindHasQuotesLookup((key) => bundle.quotes.hasQuotes(key)),
    [bundle, unsent],
  );
  useDraftReloadHandoff(bundle.handoff, bundle.stores, session);
  useEffect(() => {
    const unsubs = [
      unsent.composer.subscribe(() => { bundle.handoff.syncEmptyTransition(); }),
      unsent.ask.subscribe(() => { bundle.handoff.syncEmptyTransition(); }),
      unsent.outbound.subscribe(() => { bundle.handoff.syncEmptyTransition(); }),
      bundle.quotes.subscribe(() => { bundle.handoff.syncEmptyTransition(); onQuoteChange(); }),
    ];
    return () => { for (const unsub of unsubs) unsub(); };
  }, [bundle, onQuoteChange, unsent]);
  const byAgent = useSyncExternalStore((l) => bundle.quotes.subscribe(l), () => bundle.quotes.getSnapshot());
  const addQuote = useCallback((id: string, q: ComposerQuote): void => { bundle.quotes.add(id, q); }, [bundle]);
  const removeQuote = useCallback((id: string, idx: number): void => {
    bundle.quotes.removeAt(id, idx);
    unsent.composer.dropPendingSendIfEmpty(id);
  }, [bundle, unsent]);
  const markQuotesSent = useCallback((id: string, sent: readonly ComposerQuote[]): void => {
    bundle.quotes.markSent(id, sent);
    unsent.composer.dropPendingSendIfEmpty(id);
  }, [bundle, unsent]);
  const clearAll = useCallback((): void => {
    bundle.quotes.clearAll(); unsent.clearAll(); bundle.handoff.discardRemoteHandoff();
  }, [bundle, unsent]);
  const getQuotes = useCallback((id: string): readonly ComposerQuote[] => byAgent.get(id) ?? EMPTY_QUOTES, [byAgent]);
  const hasAnyQuotes = useCallback((): boolean => bundle.quotes.getSnapshot().size > 0 || unsent.hasUnsent(), [bundle, unsent]);
  return useMemo(
    () => ({ getQuotes, addQuote, removeQuote, markQuotesSent, clearAll, hasAnyQuotes, unsent }),
    [getQuotes, addQuote, removeQuote, markQuotesSent, clearAll, hasAnyQuotes, unsent],
  );
}
