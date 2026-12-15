import type { AgentId, AgentSummary, TerminalId } from "@orca-board/contract";
import { QueryClient, useMutation } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import {
  classifyApiError, createBoardApiClient, type BoardApiClientBundle, type BoardApiErrorCode,
} from "./shared/api-client.ts";
import {
  consumeOneTimeCodeFromLocation, createBrowserCredentialStore, type CredentialStore, type LocationHistoryLike,
} from "./pairing/auth.ts";
import { createBoardStore, type BoardStore } from "./agents/board-store.ts";
import { createQuestionStore, type QuestionStore } from "./questions/question-store.ts";
import {
  createOrpcConversationStreamAdapter, type ConversationStreamAdapter,
} from "./conversation/session/conversation-stream.ts";
import { createOrpcEventStreamAdapter, type EventStreamAdapter } from "./agents/event-stream.ts";
import {
  createOrpcTerminalScreenStreamAdapter, type TerminalScreenStreamAdapter,
} from "./terminals/terminal-screen-stream.ts";
import { createOwnerSendClient, type OwnerSendClient } from "./conversation/composer/owner-send-client.ts";
import {
  appendComposerQuote, removeComposerQuoteAt, removeSentComposerQuotes, updateQuoteListForKey,
  type ComposerQuote, type QuoteDraftsController,
} from "./conversation/composer/composer-quote-format.ts";

export interface BoardSessionOptions {
  readonly baseUrl?: string;
  readonly apiBundle?: BoardApiClientBundle;
  readonly ownerSendClient?: OwnerSendClient;
  readonly eventStreamAdapter?: EventStreamAdapter;
  readonly conversationStreamAdapter?: ConversationStreamAdapter;
  readonly terminalScreenStreamAdapter?: TerminalScreenStreamAdapter;
  readonly credentialStore?: CredentialStore;
  readonly boardStore?: BoardStore;
  readonly questionStore?: QuestionStore;
  readonly queryClient?: QueryClient;
  readonly locationHistory?: LocationHistoryLike;
}

interface TokenHolder {
  get(): string | null;
  set(next: string | null): void;
}

export interface PendingCodeAttempt {
  readonly code: string;
  readonly attemptId: number;
}

export interface BoardSessionSetup {
  readonly credentialStore: CredentialStore;
  readonly boardStore: BoardStore;
  readonly questionStore: QuestionStore;
  readonly queryClient: QueryClient;
  readonly apiBundle: BoardApiClientBundle;
  readonly ownerSendClient: OwnerSendClient;
  readonly eventStreamAdapter: EventStreamAdapter;
  readonly conversationStreamAdapter: ConversationStreamAdapter;
  readonly terminalScreenStreamAdapter: TerminalScreenStreamAdapter;
  readonly tokenHolder: TokenHolder;
  readonly locationTarget: LocationHistoryLike | undefined;
  readonly initialAttempt: PendingCodeAttempt | null;
  readonly initialToken: string | null;
}

function createTokenHolder(initial: string | null): TokenHolder {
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
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

function createSessionClients(options: BoardSessionOptions, tokenHolder: TokenHolder) {
  const apiBaseUrl = options.baseUrl ?? getDefaultBaseUrl();
  const clientOpts = { baseUrl: apiBaseUrl, getToken: () => tokenHolder.get() };
  const apiBundle = options.apiBundle ?? createBoardApiClient(clientOpts);
  const ownerSendClient = options.ownerSendClient ?? createOwnerSendClient(clientOpts);
  const eventStreamAdapter = options.eventStreamAdapter ?? createOrpcEventStreamAdapter(apiBundle.client);
  const conversationStreamAdapter =
    options.conversationStreamAdapter ?? createOrpcConversationStreamAdapter(apiBundle.client);
  const terminalScreenStreamAdapter =
    options.terminalScreenStreamAdapter ?? createOrpcTerminalScreenStreamAdapter(apiBundle.client);
  return { apiBundle, ownerSendClient, eventStreamAdapter, conversationStreamAdapter, terminalScreenStreamAdapter };
}

export function initBoardSession(options: BoardSessionOptions): BoardSessionSetup {
  const credentialStore = options.credentialStore ?? createBrowserCredentialStore();
  const boardStore = options.boardStore ?? createBoardStore();
  const questionStore = options.questionStore ?? createQuestionStore();
  const queryClient = options.queryClient ?? createDefaultQueryClient();
  const locationTarget = options.locationHistory ?? (typeof window !== "undefined" ? window : undefined);
  const initialCode = locationTarget !== undefined ? consumeOneTimeCodeFromLocation(locationTarget) : null;
  const initialToken = initialCode === null ? credentialStore.read() : null;
  const tokenHolder = createTokenHolder(initialToken);
  const clients = createSessionClients(options, tokenHolder);

  return {
    credentialStore, boardStore, questionStore, queryClient, ...clients, tokenHolder, locationTarget,
    initialAttempt: initialCode !== null ? { code: initialCode, attemptId: 1 } : null,
    initialToken,
  };
}

export interface UseBoardActionsParams {
  readonly session: BoardSessionSetup;
  readonly onTokenIssued: (token: string) => void;
  readonly onCodeSettled: () => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly onError: (code: BoardApiErrorCode | null) => void;
}

export function useExchangeCodeAction(params: UseBoardActionsParams): (code: string) => void {
  const { mutate } = useMutation(
    params.session.apiBundle.orpc.pairing.exchange.mutationOptions({
      onSuccess: (data) => {
        params.session.tokenHolder.set(data.token);
        params.session.credentialStore.write(data.token);
        params.onTokenIssued(data.token);
        params.onCodeSettled();
        params.onError(null);
      },
      onError: (err: unknown) => {
        const code = classifyApiError(err);
        params.onCodeSettled();
        if (code === "CONTRACT_VERSION_MISMATCH") {
          params.onVersionMismatch();
          return;
        }
        const restoreExisting = (existingToken: string | null): void => {
          if (existingToken !== null && params.session.tokenHolder.get() === null) {
            params.session.tokenHolder.set(existingToken);
            params.onTokenIssued(existingToken);
          }
        };
        const existingToken = params.session.credentialStore.read();
        if (existingToken !== null) {
          restoreExisting(existingToken);
        } else if (params.session.credentialStore.hydrate !== undefined) {
          params.session.credentialStore
            .hydrate()
            .then(restoreExisting)
            .catch((hydrateErr: unknown) => {
              params.session.boardStore.setError(classifyApiError(hydrateErr));
            });
        }
        params.onError(code);
      },
    }),
  );

  return (code: string): void => { mutate({ kind: "one_time_code", code }); };
}

function handleBoardActionError(params: UseBoardActionsParams, err: unknown): void {
  const code = classifyApiError(err);
  if (code === "UNAUTHORIZED") params.onUnauthorized();
  else if (code === "CONTRACT_VERSION_MISMATCH") params.onVersionMismatch();
  else params.onError(code);
}

function runInFlightByKey<K>(
  inFlightSet: Set<K>,
  key: K,
  task: () => Promise<unknown>,
  params: UseBoardActionsParams,
): void {
  if (inFlightSet.has(key)) return;
  inFlightSet.add(key);
  void task()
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
    params.onError(null);
    // The new name arrives through the board's own `agent_upserted` event, not this response.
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
    params.onError(null);
    runInFlightByKey(inFlightIdsRef.current, terminalId, () => mutateAsync({ terminalId, pinned }), params);
  };
}

const EMPTY_QUOTES: readonly ComposerQuote[] = [];

export function useQuoteDrafts(): QuoteDraftsController {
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
  }, []);
  const getQuotes = useCallback(
    (agentId: AgentId): readonly ComposerQuote[] => byAgent.get(agentId) ?? EMPTY_QUOTES,
    [byAgent],
  );
  return useMemo(
    () => ({ getQuotes, addQuote, removeQuote, markQuotesSent, clearAll }),
    [getQuotes, addQuote, removeQuote, markQuotesSent, clearAll],
  );
}
