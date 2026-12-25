import type { AgentId, ConversationCursor, ConversationSessionId, ConversationSessionSummary, GetConversationOutput, OutboundMessageId, SendAgentMessageOutput } from "@orca-board/contract";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { classifyApiError, extractInternalErrorDetail, type BoardApiClientBundle, type BoardApiErrorCode, type InternalErrorDetail } from "../../shared/api/api-client.ts";
import { createHydratedConversationStore, hydrateOrResetCurrentConversation, reloadCurrentConversationPage, type ConversationPageCache } from "./conversation-page-cache.ts";
import type { ConversationStore, ConversationStoreSnapshot } from "./conversation-store.ts";
import { startConversationEventStream, type ConversationStreamAdapter, type ConversationSyncReason } from "./conversation-stream.ts";
import type { PendingRetryMessageInput } from "../delivery/outbound-send-retry.ts";
import type { OutboundSendStore } from "../delivery/outbound-send-store.ts";
import type { MessageContent } from "./conversation-store-state.ts";

export interface UseConversationParams {
  readonly agentId: AgentId;
  readonly outbound: OutboundSendStore;
  readonly apiBundle: BoardApiClientBundle;
  readonly conversationStreamAdapter: ConversationStreamAdapter;
  readonly conversationCache?: ConversationPageCache | undefined;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export interface LoadOlderCallbacks {
  readonly onBeforePrepend?: () => void;
  readonly onSettled?: (loaded: boolean) => void;
}

export interface UseConversationResult {
  readonly snapshot: ConversationStoreSnapshot;
  readonly viewingSessionId: ConversationSessionId | null;
  readonly sessionsOpen: boolean;
  readonly sessions: readonly ConversationSessionSummary[];
  readonly sessionsLoading: boolean;
  readonly sessionsError: BoardApiErrorCode | null;
  readonly sessionsErrorDetail: InternalErrorDetail | null;
  readonly toggleSessions: () => void;
  readonly openSessions: () => void;
  readonly closeSessions: () => void;
  readonly selectSession: (sessionId: ConversationSessionId | null) => void;
  readonly loadOlder: (callbacks?: LoadOlderCallbacks) => void;
  readonly recordSentMessage: (output: SendAgentMessageOutput, sentText: string) => void;
  readonly beginSend: (content: MessageContent) => ReturnType<OutboundSendStore["beginSend"]>;
  readonly enqueueRetryingMessage: (input: PendingRetryMessageInput) => void;
  readonly cancelRetryingMessage: (messageId: OutboundMessageId) => void;
}

const DEFAULT_PAGE_LIMIT = 50;

type FetchPageResult =
  | { readonly ok: true; readonly page: GetConversationOutput }
  | { readonly ok: false; readonly aborted: boolean; readonly code: BoardApiErrorCode | null; readonly detail: InternalErrorDetail | null };

async function fetchPageSafe(
  apiBundle: BoardApiClientBundle, agentId: AgentId, sessionId: ConversationSessionId | null, signal: AbortSignal,
): Promise<FetchPageResult> {
  try {
    const page = await apiBundle.client.conversations.get(
      { agentId, limit: DEFAULT_PAGE_LIMIT, ...(sessionId !== null ? { sessionId } : {}) },
      { signal },
    );
    return { ok: true, page };
  } catch (err: unknown) {
    if (signal.aborted) return { ok: false, aborted: true, code: null, detail: null };
    return { ok: false, aborted: false, code: classifyApiError(err), detail: extractInternalErrorDetail(err) };
  }
}

function applyFetchPageResult(
  res: FetchPageResult,
  signal: AbortSignal,
  store: ConversationStore,
  auth: { readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void },
  syncReason: ConversationSyncReason = "initial",
): boolean {
  if (res.ok) {
    if (!signal.aborted) {
      if (syncReason === "reconnect" || syncReason === "resync") store.applyResyncedPage(res.page);
      else store.applyInitialPage(res.page);
    }
    return !signal.aborted;
  }
  if (res.aborted || res.code === null) return false;
  if (res.code === "UNAUTHORIZED") auth.onUnauthorized();
  else if (res.code === "CONTRACT_VERSION_MISMATCH") auth.onVersionMismatch();
  else store.setError(res.code, res.detail);
  return false;
}

type FetchSessionsResult =
  | { readonly ok: true; readonly sessions: readonly ConversationSessionSummary[] }
  | { readonly ok: false; readonly aborted: boolean; readonly code: BoardApiErrorCode | null; readonly detail: InternalErrorDetail | null };

async function fetchSessionsSafe(
  apiBundle: BoardApiClientBundle,
  agentId: AgentId,
  signal: AbortSignal,
  handleApiError: (err: unknown) => BoardApiErrorCode | null,
): Promise<FetchSessionsResult> {
  try {
    const res = await apiBundle.client.conversations.listSessions({ agentId }, { signal });
    return { ok: true, sessions: res.sessions };
  } catch (err: unknown) {
    if (signal.aborted) return { ok: false, aborted: true, code: null, detail: null };
    return { ok: false, aborted: false, code: handleApiError(err), detail: extractInternalErrorDetail(err) };
  }
}

interface SessionsCacheState {
  readonly agentId: AgentId | null;
  readonly items: readonly ConversationSessionSummary[];
  readonly loading: boolean;
  readonly error: BoardApiErrorCode | null;
  readonly errorDetail: InternalErrorDetail | null;
}

const INITIAL_SESSIONS_CACHE: SessionsCacheState = { agentId: null, items: [], loading: false, error: null, errorDetail: null };

function useSessionsListLoader(
  agentId: AgentId, apiBundle: BoardApiClientBundle, handleApiError: (err: unknown) => BoardApiErrorCode | null,
) {
  const [cache, setCache] = useState<SessionsCacheState>(INITIAL_SESSIONS_CACHE);
  const cacheRef = useRef<{ agentId: AgentId | null; items: readonly ConversationSessionSummary[] }>({ agentId: null, items: [] });
  const activeAgentRef = useRef<AgentId>(agentId);
  const requestSeqRef = useRef<number>(0);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    activeAgentRef.current = agentId;
    return () => { requestSeqRef.current += 1; abortRef.current?.abort(); abortRef.current = null; };
  }, [agentId]);

  const fetchSessions = useCallback((): void => {
    const targetAgentId = agentId;
    activeAgentRef.current = targetAgentId;
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setCache((prev) => ({ agentId: targetAgentId, items: prev.agentId === targetAgentId ? prev.items : [], loading: true, error: null, errorDetail: null }));

    fetchSessionsSafe(apiBundle, targetAgentId, controller.signal, handleApiError)
      .then((res) => {
        if (controller.signal.aborted || requestSeqRef.current !== seq || activeAgentRef.current !== targetAgentId) return;
        if (res.ok) {
          cacheRef.current = { agentId: targetAgentId, items: res.sessions };
          setCache({ agentId: targetAgentId, items: res.sessions, loading: false, error: null, errorDetail: null });
        } else if (!res.aborted) {
          setCache((prev) => ({ agentId: targetAgentId, items: prev.agentId === targetAgentId ? prev.items : [], loading: false, error: res.code, errorDetail: res.detail }));
        }
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted && requestSeqRef.current === seq && activeAgentRef.current === targetAgentId) {
          const code = handleApiError(err);
          setCache((prev) => ({ agentId: targetAgentId, items: prev.agentId === targetAgentId ? prev.items : [], loading: false, error: code, errorDetail: extractInternalErrorDetail(err) }));
        }
      });
  }, [agentId, apiBundle, handleApiError]);

  const hasCachedSession = useCallback(
    (sessionId: ConversationSessionId): boolean =>
      cacheRef.current.agentId === agentId && cacheRef.current.items.some((s) => s.sessionId === sessionId),
    [agentId],
  );
  const match = cache.agentId === agentId;
  return {
    sessions: match ? cache.items : [], sessionsLoading: match && cache.loading,
    sessionsError: match ? cache.error : null, sessionsErrorDetail: match ? cache.errorDetail : null,
    fetchSessions, hasCachedSession,
  };
}

function useSessionsDrawer(
  agentId: AgentId, apiBundle: BoardApiClientBundle, handleApiError: (err: unknown) => BoardApiErrorCode | null,
) {
  const [drawerState, setDrawerState] = useState<{
    readonly agentId: AgentId; readonly viewingSessionId: ConversationSessionId | null; readonly sessionsOpen: boolean;
  }>(() => ({ agentId, viewingSessionId: null, sessionsOpen: false }));
  const viewingSessionId = drawerState.agentId === agentId ? drawerState.viewingSessionId : null;
  const sessionsOpen = drawerState.agentId === agentId && drawerState.sessionsOpen;
  const { sessions, sessionsLoading, sessionsError, sessionsErrorDetail, fetchSessions, hasCachedSession } = useSessionsListLoader(
    agentId, apiBundle, handleApiError,
  );

  const openSessions = useCallback((): void => {
    setDrawerState((p) => ({ agentId, viewingSessionId: p.agentId === agentId ? p.viewingSessionId : null, sessionsOpen: true }));
    fetchSessions();
  }, [agentId, fetchSessions]);
  const closeSessions = useCallback((): void => {
    setDrawerState((p) => ({ agentId, viewingSessionId: p.agentId === agentId ? p.viewingSessionId : null, sessionsOpen: false }));
  }, [agentId]);
  const toggleSessions = useCallback((): void => {
    if (sessionsOpen) closeSessions(); else openSessions();
  }, [closeSessions, openSessions, sessionsOpen]);
  const selectSession = useCallback((sessionId: ConversationSessionId | null): void => {
    setDrawerState({ agentId, viewingSessionId: sessionId, sessionsOpen: false });
    if (sessionId !== null && !hasCachedSession(sessionId)) fetchSessions();
  }, [agentId, fetchSessions, hasCachedSession]);

  return {
    viewingSessionId, sessionsOpen, sessions, sessionsLoading, sessionsError, sessionsErrorDetail,
    toggleSessions, openSessions, closeSessions, selectSession,
  };
}

function useConversationLifecycle(params: {
  readonly agentId: AgentId; readonly viewingSessionId: ConversationSessionId | null;
  readonly apiBundle: BoardApiClientBundle; readonly adapter: ConversationStreamAdapter;
  readonly store: ConversationStore; readonly conversationCache: ConversationPageCache | undefined; readonly outbound: OutboundSendStore;
  readonly authRef: React.RefObject<{ readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void }>;
}): void {
  const { agentId, viewingSessionId, apiBundle, adapter, store, conversationCache, outbound, authRef } = params;
  useEffect(() => {
    const controller = new AbortController();
    if (viewingSessionId !== null) {
      store.reset();
      fetchPageSafe(apiBundle, agentId, viewingSessionId, controller.signal)
        .then((res) => { applyFetchPageResult(res, controller.signal, store, authRef.current, "initial"); })
        .catch((err: unknown) => { if (!controller.signal.aborted) store.setError(classifyApiError(err), extractInternalErrorDetail(err)); });
      return () => { controller.abort(); };
    }
    const cacheGeneration = conversationCache?.getGeneration();
    hydrateOrResetCurrentConversation(agentId, store, conversationCache);
    const detachOutbound = outbound.attachView(agentId, store);
    const unsubCache = conversationCache !== undefined
      ? store.subscribe(() => {
          if (!controller.signal.aborted) {
            conversationCache.updateFromSnapshot(agentId, store.getSnapshot(), DEFAULT_PAGE_LIMIT, cacheGeneration);
          }
        })
      : undefined;
    const streamHandle = startConversationEventStream({
      agentId, adapter, store,
      onReloadRequired: (reason, attemptSignal) =>
        reloadCurrentConversationPage({
          agentId, limit: DEFAULT_PAGE_LIMIT, reason, apiBundle, store, conversationCache, cacheGeneration,
          outerSignal: controller.signal, reqSignal: attemptSignal ?? controller.signal,
        }),
      onUnauthorized: () => { authRef.current.onUnauthorized(); },
      onVersionMismatch: () => { authRef.current.onVersionMismatch(); },
    });
    return () => { detachOutbound(); unsubCache?.(); controller.abort(); streamHandle.stop(); };
  }, [agentId, viewingSessionId, apiBundle, adapter, store, conversationCache, outbound, authRef]);
}

function useLoadOlderAction(params: {
  readonly agentId: AgentId; readonly apiBundle: BoardApiClientBundle; readonly store: ConversationStore;
  readonly viewingSessionId: ConversationSessionId | null; readonly handleApiError: (err: unknown) => BoardApiErrorCode | null;
}): (callbacks?: LoadOlderCallbacks) => void {
  const { agentId, apiBundle, store, viewingSessionId, handleApiError } = params;
  const olderMutation = useMutation({
    mutationFn: (req: {
      readonly cursor: ConversationCursor; readonly sessionId: ConversationSessionId | null; readonly callbacks: LoadOlderCallbacks | undefined;
    }) =>
      apiBundle.client.conversations.get({
        agentId, limit: DEFAULT_PAGE_LIMIT, beforeCursor: req.cursor, ...(req.sessionId !== null ? { sessionId: req.sessionId } : {}),
      }),
    onSuccess: (page, req) => { req.callbacks?.onBeforePrepend?.(); store.prependOlderPage(page); req.callbacks?.onSettled?.(true); },
    onError: (err: unknown, req) => {
      store.setLoadingOlder(false);
      const code = handleApiError(err);
      if (code !== null) store.setError(code, extractInternalErrorDetail(err));
      req.callbacks?.onSettled?.(false);
    },
  });

  return useCallback((callbacks?: LoadOlderCallbacks): void => {
    const cur = store.getSnapshot();
    if (cur.loadingOlder || !cur.hasMoreOlder || cur.olderCursor === null) { callbacks?.onSettled?.(false); return; }
    store.setLoadingOlder(true);
    olderMutation.mutate({ cursor: cur.olderCursor, sessionId: viewingSessionId, callbacks });
  }, [olderMutation, store, viewingSessionId]);
}

export function useConversation(params: UseConversationParams): UseConversationResult {
  const { agentId, apiBundle, conversationStreamAdapter, conversationCache, outbound } = params;
  const [store] = useState<ConversationStore>(() => createHydratedConversationStore(agentId, conversationCache));
  const authRef = useRef({ onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch });
  useEffect(() => { authRef.current = { onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch }; });

  const handleApiError = useCallback((err: unknown): BoardApiErrorCode | null => {
    const code = classifyApiError(err);
    if (code === "UNAUTHORIZED") { authRef.current.onUnauthorized(); return null; }
    if (code === "CONTRACT_VERSION_MISMATCH") { authRef.current.onVersionMismatch(); return null; }
    return code;
  }, []);

  const sessionState = useSessionsDrawer(agentId, apiBundle, handleApiError);
  useEffect(() => outbound.openPage(agentId), [agentId, outbound]);
  useConversationLifecycle({
    agentId, viewingSessionId: sessionState.viewingSessionId, apiBundle,
    adapter: conversationStreamAdapter, store, conversationCache, outbound, authRef,
  });
  const enqueueRetryingMessage = useCallback((input: PendingRetryMessageInput): void => {
    outbound.enqueue(input, {
      apiBundle, onUnauthorized: () => { authRef.current.onUnauthorized(); }, onVersionMismatch: () => { authRef.current.onVersionMismatch(); },
    });
  }, [apiBundle, outbound]);
  const cancelRetryingMessage = useCallback((messageId: OutboundMessageId): void => { outbound.cancel(agentId, messageId); }, [agentId, outbound]);
  const snapshot = useSyncExternalStore((listener) => store.subscribe(listener), () => store.getSnapshot());
  useEffect(() => {
    if (sessionState.viewingSessionId !== null || snapshot.mode !== "conversation" || snapshot.refreshingCached) return undefined;
    const reconcile = (): void => {
      outbound.reconcileWithConversation(agentId, snapshot.blocks, snapshot.queuedMessages);
    };
    reconcile();
    return outbound.subscribe(reconcile);
  }, [agentId, outbound, sessionState.viewingSessionId, snapshot.blocks, snapshot.mode, snapshot.queuedMessages, snapshot.refreshingCached]);
  const loadOlder = useLoadOlderAction({ agentId, apiBundle, store, viewingSessionId: sessionState.viewingSessionId, handleApiError });
  const recordSentMessage = useCallback(
    (output: SendAgentMessageOutput, sentText: string): void => { outbound.recordSent(agentId, output, sentText); },
    [agentId, outbound],
  );
  const beginSend = useCallback(
    (content: MessageContent) => outbound.beginSend(agentId, content, store.listUnlanded()),
    [agentId, outbound, store],
  );
  return { snapshot, ...sessionState, loadOlder, beginSend, recordSentMessage, enqueueRetryingMessage, cancelRetryingMessage };
}
