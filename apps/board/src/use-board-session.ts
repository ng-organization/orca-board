import type { AgentId, AgentSummary, DeviceName, TerminalId } from "@orca-board/contract";
import type { Locale } from "@orca-board/i18n";
import { QueryClient, useMutation } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import { createBoardStore, type BoardStore } from "./agents/state/board-store.ts";
import { createOrpcEventStreamAdapter, type EventStreamAdapter } from "./agents/state/event-stream.ts";
import {
  appendComposerQuote, removeComposerQuoteAt, removeSentComposerQuotes, updateQuoteListForKey,
  type ComposerQuote, type QuoteDraftsController,
} from "./conversation/composer/composer-quote-format.ts";
import { useUnsentDrafts } from "./conversation/composer/unsent-drafts.ts";
import {
  createConversationPageCache, type ConversationPageCache,
} from "./conversation/session/conversation-page-cache.ts";
import {
  createOrpcConversationStreamAdapter, type ConversationStreamAdapter,
} from "./conversation/session/conversation-stream.ts";
import {
  deriveDefaultDeviceName, detectPairingDeviceEnvironment,
  type PairingDeviceEnvironment, type PairingEnvironmentInput,
} from "./pairing/exchange/device-environment.ts";
import type { PairingTokenHolder } from "./pairing/exchange/use-pairing-exchange.ts";
import {
  consumeOneTimeCodeFromLocation, createBrowserCredentialStore, type CredentialStore, type LocationHistoryLike,
} from "./pairing/shell/auth.ts";
import type { ServiceWorkerContainerLike } from "./pairing/shell/register-service-worker.ts";
import { createQuestionStore, type QuestionStore } from "./questions/question-store.ts";
import {
  classifyApiError, createBoardApiClient, extractInternalErrorDetail, extractRateLimitRetrySeconds,
  type BoardApiClientBundle, type BoardApiErrorCode, type InternalErrorDetail,
} from "./shared/api/api-client.ts";
import {
  createOrpcTerminalScreenStreamAdapter, type TerminalScreenStreamAdapter,
} from "./terminals/screen/terminal-screen-stream.ts";

export interface BoardSessionOptions {
  readonly baseUrl?: string;
  readonly apiBundle?: BoardApiClientBundle;
  readonly eventStreamAdapter?: EventStreamAdapter;
  readonly conversationStreamAdapter?: ConversationStreamAdapter;
  readonly terminalScreenStreamAdapter?: TerminalScreenStreamAdapter;
  readonly credentialStore?: CredentialStore;
  readonly boardStore?: BoardStore;
  readonly questionStore?: QuestionStore;
  readonly conversationCache?: ConversationPageCache;
  readonly queryClient?: QueryClient;
  readonly locationHistory?: LocationHistoryLike;
  readonly deviceEnvironment?: PairingEnvironmentInput;
  readonly serviceWorkerContainer?: ServiceWorkerContainerLike | null;
}

export interface PendingCodeAttempt {
  readonly code: string;
  readonly deviceName: DeviceName;
  readonly attemptId: number;
}

export interface BoardSessionSetup {
  readonly apiBaseUrl: string;
  readonly credentialStore: CredentialStore;
  readonly boardStore: BoardStore;
  readonly questionStore: QuestionStore;
  readonly conversationCache: ConversationPageCache;
  readonly queryClient: QueryClient;
  readonly apiBundle: BoardApiClientBundle;
  readonly eventStreamAdapter: EventStreamAdapter;
  readonly conversationStreamAdapter: ConversationStreamAdapter;
  readonly terminalScreenStreamAdapter: TerminalScreenStreamAdapter;
  readonly tokenHolder: PairingTokenHolder;
  readonly locationTarget: LocationHistoryLike | undefined;
  readonly deviceEnvironment: PairingDeviceEnvironment;
  readonly serviceWorkerContainer: ServiceWorkerContainerLike | null | undefined;
  readonly initialAttempt: PendingCodeAttempt | null;
  readonly initialToken: string | null;
}

function createTokenHolder(initial: string | null): PairingTokenHolder {
  let current = initial;
  return {
    get: (): string | null => current,
    set: (next: string | null): void => { current = next; },
  };
}

function getDefaultBaseUrl(): string {
  return typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:47130";
}

function createDefaultQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false, networkMode: "always" },
    },
  });
}

function createSessionClients(options: BoardSessionOptions, tokenHolder: PairingTokenHolder) {
  const apiBaseUrl = options.baseUrl ?? getDefaultBaseUrl();
  const clientOpts = { baseUrl: apiBaseUrl, getToken: () => tokenHolder.get() };
  const apiBundle = options.apiBundle ?? createBoardApiClient(clientOpts);
  const eventStreamAdapter = options.eventStreamAdapter ?? createOrpcEventStreamAdapter(apiBundle.client);
  const conversationStreamAdapter =
    options.conversationStreamAdapter ?? createOrpcConversationStreamAdapter(apiBundle.client);
  const terminalScreenStreamAdapter =
    options.terminalScreenStreamAdapter ?? createOrpcTerminalScreenStreamAdapter(apiBundle.client);
  return {
    apiBaseUrl, apiBundle, eventStreamAdapter,
    conversationStreamAdapter, terminalScreenStreamAdapter,
  };
}

export function initBoardSession(
  options: BoardSessionOptions,
  initialLocale: Locale = "zh-CN",
): BoardSessionSetup {
  const credentialStore = options.credentialStore ?? createBrowserCredentialStore();
  const boardStore = options.boardStore ?? createBoardStore();
  const questionStore = options.questionStore ?? createQuestionStore();
  const conversationCache = options.conversationCache ?? createConversationPageCache();
  const queryClient = options.queryClient ?? createDefaultQueryClient();
  const locationTarget = options.locationHistory ?? (typeof window !== "undefined" ? window : undefined);
  const deviceEnvironment = detectPairingDeviceEnvironment(options.deviceEnvironment);
  const defaultDeviceName = deriveDefaultDeviceName(initialLocale, deviceEnvironment);
  const canDirectPair = !deviceEnvironment.requiresHomeScreenGuide;
  const initialCode =
    canDirectPair && locationTarget !== undefined ? consumeOneTimeCodeFromLocation(locationTarget) : null;
  const initialToken = canDirectPair && initialCode === null ? credentialStore.read() : null;
  const tokenHolder = createTokenHolder(initialToken);
  const clients = createSessionClients(options, tokenHolder);

  return {
    credentialStore, boardStore, questionStore, conversationCache, queryClient, ...clients, tokenHolder, locationTarget,
    deviceEnvironment, serviceWorkerContainer: options.serviceWorkerContainer,
    initialAttempt: initialCode !== null ? { code: initialCode, deviceName: defaultDeviceName, attemptId: 1 } : null,
    initialToken,
  };
}

function wipeSessionOnUnauthorized(session: BoardSessionSetup, clearQuotes: () => void): void {
  session.tokenHolder.set(null);
  session.credentialStore.clear();
  session.boardStore.clearAll();
  session.questionStore.clearAll();
  session.conversationCache.clear();
  session.queryClient.clear();
  clearQuotes();
}

export interface UseBoardActionsParams {
  readonly session: BoardSessionSetup;
  readonly onTokenIssued: (token: string) => void;
  readonly onCodeSettled: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly onError: (
    code: BoardApiErrorCode | null,
    retryAfterSeconds?: number | null,
    internalDetail?: InternalErrorDetail | null,
  ) => void;
}

function handleBoardActionError(params: UseBoardActionsParams, err: unknown): void {
  const code = classifyApiError(err);
  if (code === "UNAUTHORIZED") params.onUnauthorized();
  else if (code === "CONTRACT_VERSION_MISMATCH") params.onVersionMismatch();
  else params.onError(code, extractRateLimitRetrySeconds(err), extractInternalErrorDetail(err));
}

function runInFlightByKey<K>(
  inFlightSet: Set<K>,
  key: K,
  task: () => Promise<unknown>,
  params: UseBoardActionsParams,
): void {
  if (inFlightSet.has(key)) return;
  inFlightSet.add(key);
  task()
    .catch((err: unknown) => { handleBoardActionError(params, err); })
    .finally(() => { inFlightSet.delete(key); });
}

export function useMarkReadAction(params: UseBoardActionsParams): (agent: AgentSummary) => void {
  const markingIdsRef = useRef<Set<AgentId>>(new Set());
  const { mutateAsync } = useMutation(params.session.apiBundle.orpc.agents.markRead.mutationOptions());

  return (agent: AgentSummary): void => {
    runInFlightByKey(
      markingIdsRef.current,
      agent.id,
      () => mutateAsync({ agentId: agent.id, ...(agent.turnSeq >= 1 ? { upToTurn: agent.turnSeq } : {}) }),
      params,
    );
  };
}

export function useRenameAgentAction(
  params: UseBoardActionsParams,
): (agentId: AgentId, name: string) => Promise<void> {
  const { mutateAsync } = useMutation(params.session.apiBundle.orpc.agents.rename.mutationOptions());

  return (agentId: AgentId, name: string): Promise<void> => {
    params.onError(null, null);
    return mutateAsync({ agentId, name })
      .then(() => undefined)
      .catch((err: unknown) => { handleBoardActionError(params, err); });
  };
}

export function usePinTerminalAction(
  params: UseBoardActionsParams,
): (terminalId: TerminalId, pinned: boolean) => void {
  const inFlightIdsRef = useRef<Set<TerminalId>>(new Set());
  const { mutateAsync } = useMutation(params.session.apiBundle.orpc.terminals.pin.mutationOptions());

  return (terminalId: TerminalId, pinned: boolean): void => {
    if (inFlightIdsRef.current.has(terminalId)) return;
    params.onError(null, null);
    runInFlightByKey(inFlightIdsRef.current, terminalId, () => mutateAsync({ terminalId, pinned }), params);
  };
}

const EMPTY_QUOTES: readonly ComposerQuote[] = [];

export function useQuoteDrafts(session: Pick<BoardSessionSetup, "boardStore" | "questionStore">): QuoteDraftsController {
  const unsent = useUnsentDrafts(session);
  const [byAgent, setByAgent] = useState<ReadonlyMap<AgentId, readonly ComposerQuote[]>>(() => new Map());
  const addQuote = useCallback((agentId: AgentId, quote: ComposerQuote): void => {
    setByAgent((prev) => updateQuoteListForKey(prev, agentId, (list) => appendComposerQuote(list, quote)));
  }, []);
  const removeQuote = useCallback((agentId: AgentId, index: number): void => {
    setByAgent((prev) => updateQuoteListForKey(prev, agentId, (list) => removeComposerQuoteAt(list, index)));
  }, []);
  const markQuotesSent = useCallback((agentId: AgentId, sentQuotes: readonly ComposerQuote[]): void => {
    setByAgent((prev) => updateQuoteListForKey(prev, agentId, (list) => removeSentComposerQuotes(list, sentQuotes)));
  }, []);
  const clearAll = useCallback((): void => {
    setByAgent((prev) => (prev.size === 0 ? prev : new Map()));
    unsent.clearAll();
  }, [unsent]);
  const getQuotes = useCallback(
    (agentId: AgentId): readonly ComposerQuote[] => byAgent.get(agentId) ?? EMPTY_QUOTES,
    [byAgent],
  );
  const hasAnyQuotes = useCallback((): boolean => byAgent.size > 0 || unsent.hasUnsent(), [byAgent, unsent]);
  return useMemo(
    () => ({ getQuotes, addQuote, removeQuote, markQuotesSent, clearAll, hasAnyQuotes, unsent }),
    [getQuotes, addQuote, removeQuote, markQuotesSent, clearAll, hasAnyQuotes, unsent],
  );
}

interface UseSessionAuthHandlersParams {
  readonly session: BoardSessionSetup;
  readonly clearQuotes: () => void;
  readonly onResetUiState: () => void;
  readonly setVersionMismatch: (next: boolean) => void;
  readonly setErrorState: (
    code: BoardApiErrorCode | null,
    retrySeconds?: number | null,
    internalDetail?: InternalErrorDetail | null,
  ) => void;
  readonly onReload: () => void;
}

export interface SessionAuthHandlers {
  readonly bindCancelTakeover: (fn: () => void) => void;
  readonly handleUnauthorized: () => void;
  readonly handleVersionMismatch: () => void;
}

export function useSessionAuthHandlers(params: UseSessionAuthHandlersParams): SessionAuthHandlers {
  const cancelTakeoverRef = useRef<() => void>(() => undefined);
  const bindCancelTakeover = useCallback((fn: () => void): void => {
    cancelTakeoverRef.current = fn;
  }, []);
  const handleUnauthorized = (): void => {
    if (params.session.tokenHolder.get() === null) return;
    cancelTakeoverRef.current();
    wipeSessionOnUnauthorized(params.session, params.clearQuotes);
    params.onResetUiState();
    params.setErrorState("UNAUTHORIZED", null);
  };
  const handleVersionMismatch = (): void => {
    params.setVersionMismatch(true);
    params.setErrorState("CONTRACT_VERSION_MISMATCH", null);
    params.onReload();
  };
  return { bindCancelTakeover, handleUnauthorized, handleVersionMismatch };
}

export interface AlertErrorStateController {
  readonly bannerError: BoardApiErrorCode | null;
  readonly bannerErrorDetail: InternalErrorDetail | null;
  readonly rateLimitRetrySeconds: number | null;
  readonly setErrorState: (
    code: BoardApiErrorCode | null,
    retrySeconds?: number | null,
    detail?: InternalErrorDetail | null,
  ) => void;
}

export function useAlertErrorState(): AlertErrorStateController {
  const [bannerError, setBannerError] = useState<BoardApiErrorCode | null>(null);
  const [bannerErrorDetail, setBannerErrorDetail] = useState<InternalErrorDetail | null>(null);
  const [rateLimitRetrySeconds, setRateLimitRetrySeconds] = useState<number | null>(null);
  const setErrorState = useCallback(
    (code: BoardApiErrorCode | null, retrySeconds?: number | null, detail?: InternalErrorDetail | null): void => {
      setBannerError(code);
      setBannerErrorDetail(code === "INTERNAL_ERROR" ? (detail ?? null) : null);
      setRateLimitRetrySeconds(code === "RATE_LIMITED" ? (retrySeconds ?? null) : null);
    },
    [],
  );
  return { bannerError, bannerErrorDetail, rateLimitRetrySeconds, setErrorState };
}
