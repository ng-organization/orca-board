import type {
  AgentId,
  ConversationCursor,
  ConversationSessionId,
  ConversationSessionSummary,
  GetConversationOutput,
  SendAgentMessageOutput,
} from "@orca-board/contract";
import { useMutation } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  classifyApiError,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../../shared/api/api-client.ts";
import {
  createConversationStore,
  type ConversationStore,
  type ConversationStoreSnapshot,
} from "./conversation-store.ts";
import {
  startConversationEventStream,
  type ConversationStreamAdapter,
  type ConversationSyncReason,
} from "./conversation-stream.ts";

export interface UseConversationParams {
  readonly agentId: AgentId;
  readonly apiBundle: BoardApiClientBundle;
  readonly conversationStreamAdapter: ConversationStreamAdapter;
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
  readonly toggleSessions: () => void;
  readonly selectSession: (sessionId: ConversationSessionId | null) => void;
  readonly loadOlder: (callbacks?: LoadOlderCallbacks) => void;
  readonly recordSentMessage: (
    output: SendAgentMessageOutput,
    sentText: string,
  ) => void;
}

const DEFAULT_PAGE_LIMIT = 50;

type FetchPageResult =
  | { readonly ok: true; readonly page: GetConversationOutput }
  | { readonly ok: false; readonly aborted: boolean; readonly code: BoardApiErrorCode | null };

async function fetchPageSafe(
  apiBundle: BoardApiClientBundle,
  agentId: AgentId,
  sessionId: ConversationSessionId | null,
  signal: AbortSignal,
): Promise<FetchPageResult> {
  try {
    const page = await apiBundle.client.conversations.get(
      {
        agentId,
        limit: DEFAULT_PAGE_LIMIT,
        ...(sessionId !== null ? { sessionId } : {}),
      },
      { signal },
    );
    return { ok: true, page };
  } catch (err: unknown) {
    if (signal.aborted) return { ok: false, aborted: true, code: null };
    return { ok: false, aborted: false, code: classifyApiError(err) };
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
      if (syncReason === "reconnect" || syncReason === "resync") {
        store.applyResyncedPage(res.page);
      } else {
        store.applyInitialPage(res.page);
      }
    }
    return !signal.aborted;
  }
  if (res.aborted || res.code === null) return false;
  if (res.code === "UNAUTHORIZED") auth.onUnauthorized();
  else if (res.code === "CONTRACT_VERSION_MISMATCH") auth.onVersionMismatch();
  else store.setError(res.code);
  return false;
}

function useSessionsDrawer(
  agentId: AgentId,
  apiBundle: BoardApiClientBundle,
  handleApiError: (err: unknown) => BoardApiErrorCode | null,
) {
  const [viewingSessionId, setViewingSessionId] =
    useState<ConversationSessionId | null>(null);
  const [sessionsOpen, setSessionsOpen] = useState<boolean>(false);
  const [sessions, setSessions] = useState<readonly ConversationSessionSummary[]>([]);
  const [sessionsError, setSessionsError] = useState<BoardApiErrorCode | null>(null);

  const listMutation = useMutation({
    mutationFn: () => apiBundle.client.conversations.listSessions({ agentId }),
    onSuccess: (res) => {
      setSessions(res.sessions);
      setSessionsError(null);
    },
    onError: (err: unknown) => {
      const code = handleApiError(err);
      if (code !== null) setSessionsError(code);
    },
  });

  const toggleSessions = useCallback((): void => {
    setSessionsOpen((prev) => {
      const next = !prev;
      if (next) {
        setSessionsError(null);
        listMutation.mutate();
      }
      return next;
    });
  }, [listMutation]);

  const selectSession = useCallback((sessionId: ConversationSessionId | null): void => {
    setViewingSessionId(sessionId);
    setSessionsOpen(false);
  }, []);

  return {
    viewingSessionId,
    sessionsOpen,
    sessions,
    sessionsLoading: listMutation.isPending,
    sessionsError,
    toggleSessions,
    selectSession,
  };
}

function useConversationLifecycle(params: {
  readonly agentId: AgentId;
  readonly viewingSessionId: ConversationSessionId | null;
  readonly apiBundle: BoardApiClientBundle;
  readonly adapter: ConversationStreamAdapter;
  readonly store: ConversationStore;
  readonly authRef: React.RefObject<{
    readonly onUnauthorized: () => void;
    readonly onVersionMismatch: () => void;
  }>;
}): void {
  const { agentId, viewingSessionId, apiBundle, adapter, store, authRef } = params;
  useEffect(() => {
    store.reset();
    const controller = new AbortController();
    if (viewingSessionId !== null) {
      const loadPrevious = async (): Promise<void> => {
        const res = await fetchPageSafe(apiBundle, agentId, viewingSessionId, controller.signal);
        applyFetchPageResult(res, controller.signal, store, authRef.current, "initial");
      };
      loadPrevious().catch((err: unknown) => {
        if (!controller.signal.aborted) store.setError(classifyApiError(err));
      });
      return () => {
        controller.abort();
      };
    }
    const streamHandle = startConversationEventStream({
      agentId,
      adapter,
      store,
      onReloadRequired: async (reason) => {
        const page = await apiBundle.client.conversations.get(
          { agentId, limit: DEFAULT_PAGE_LIMIT },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        if (reason === "reconnect" || reason === "resync") {
          store.applyResyncedPage(page);
        } else {
          store.applyInitialPage(page);
        }
      },
      onUnauthorized: () => {
        authRef.current.onUnauthorized();
      },
      onVersionMismatch: () => {
        authRef.current.onVersionMismatch();
      },
    });
    return () => {
      controller.abort();
      streamHandle.stop();
    };
  }, [agentId, viewingSessionId, apiBundle, adapter, store, authRef]);
}

function useLoadOlderAction(params: {
  readonly agentId: AgentId;
  readonly apiBundle: BoardApiClientBundle;
  readonly store: ConversationStore;
  readonly viewingSessionId: ConversationSessionId | null;
  readonly handleApiError: (err: unknown) => BoardApiErrorCode | null;
}): (callbacks?: LoadOlderCallbacks) => void {
  const { agentId, apiBundle, store, viewingSessionId, handleApiError } = params;
  const olderMutation = useMutation({
    mutationFn: (req: {
      readonly cursor: ConversationCursor;
      readonly sessionId: ConversationSessionId | null;
      readonly callbacks: LoadOlderCallbacks | undefined;
    }) =>
      apiBundle.client.conversations.get({
        agentId,
        limit: DEFAULT_PAGE_LIMIT,
        beforeCursor: req.cursor,
        ...(req.sessionId !== null ? { sessionId: req.sessionId } : {}),
      }),
    onSuccess: (page, req) => {
      req.callbacks?.onBeforePrepend?.();
      store.prependOlderPage(page);
      req.callbacks?.onSettled?.(true);
    },
    onError: (err: unknown, req) => {
      store.setLoadingOlder(false);
      const code = handleApiError(err);
      if (code !== null) store.setError(code);
      req.callbacks?.onSettled?.(false);
    },
  });

  return useCallback(
    (callbacks?: LoadOlderCallbacks): void => {
      const cur = store.getSnapshot();
      if (cur.loadingOlder || !cur.hasMoreOlder || cur.olderCursor === null) {
        callbacks?.onSettled?.(false);
        return;
      }
      store.setLoadingOlder(true);
      olderMutation.mutate({
        cursor: cur.olderCursor,
        sessionId: viewingSessionId,
        callbacks,
      });
    },
    [olderMutation, store, viewingSessionId],
  );
}

export function useConversation(
  params: UseConversationParams,
): UseConversationResult {
  const { agentId, apiBundle, conversationStreamAdapter } = params;
  const [store] = useState<ConversationStore>(() => createConversationStore());
  const authRef = useRef({
    onUnauthorized: params.onUnauthorized,
    onVersionMismatch: params.onVersionMismatch,
  });
  useEffect(() => {
    authRef.current = {
      onUnauthorized: params.onUnauthorized,
      onVersionMismatch: params.onVersionMismatch,
    };
  });

  const handleApiError = useCallback((err: unknown): BoardApiErrorCode | null => {
    const code = classifyApiError(err);
    if (code === "UNAUTHORIZED") { authRef.current.onUnauthorized(); return null; }
    if (code === "CONTRACT_VERSION_MISMATCH") { authRef.current.onVersionMismatch(); return null; }
    return code;
  }, []);

  const sessionState = useSessionsDrawer(agentId, apiBundle, handleApiError);
  useConversationLifecycle({
    agentId, viewingSessionId: sessionState.viewingSessionId, apiBundle,
    adapter: conversationStreamAdapter, store, authRef,
  });
  const snapshot = useSyncExternalStore(
    (listener) => store.subscribe(listener),
    () => store.getSnapshot(),
  );
  const loadOlder = useLoadOlderAction({
    agentId, apiBundle, store, viewingSessionId: sessionState.viewingSessionId, handleApiError,
  });
  const recordSentMessage = useCallback(
    (output: SendAgentMessageOutput, sentText: string): void => {
      store.recordOutboundMessage({
        messageId: output.messageId, text: sentText, imageCount: output.imageCount,
        sentAt: output.sentAt, deliveryState: output.deliveryState,
      });
    },
    [store],
  );
  return { snapshot, ...sessionState, loadOlder, recordSentMessage };
}
