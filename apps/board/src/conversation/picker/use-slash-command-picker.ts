import type {
  AgentId,
  AgentProvider,
  AgentSummary,
  ListAgentSlashCommandsOutput,
  SlashCommand,
} from "@orca-board/contract";
import { skipToken, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  classifyApiError,
  extractSlashCommandsUnavailableReason,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../../shared/api/api-client.ts";
import {
  handlePickerKeyNavigation,
  usePickerHighlight,
  type ComposerComboboxBinding,
} from "./composer-picker-shared.ts";
import {
  buildSlashOptionIds,
  extractSlashQuery,
  filterSlashCommands,
  formatSelectedSlashCommand,
  indexSlashCommands,
} from "./slash-command-match.ts";

export type SlashCommandsError =
  | { readonly kind: "unavailable"; readonly reason: string }
  | { readonly kind: "api"; readonly code: BoardApiErrorCode };

export interface SlashCommandPickerState extends ComposerComboboxBinding {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly refreshing: boolean;
  readonly commands: readonly SlashCommand[];
  readonly optionIds: readonly string[];
  readonly activeIndex: number;
  readonly error: SlashCommandsError | null;
  readonly selectCommand: (command: SlashCommand) => void;
  readonly refresh: () => void;
  readonly retry: () => void;
}

export interface UseSlashCommandPickerParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly agent: AgentSummary | null;
  readonly isLocked: boolean;
  readonly sending: boolean;
  readonly text: string;
  readonly isComposingRef: React.RefObject<boolean>;
  readonly onSelectText: (nextText: string) => void;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

interface SlashStoreView {
  readonly status: "idle" | "loading" | "ready" | "error";
  readonly supported: boolean;
  readonly commands: readonly SlashCommand[];
  readonly refreshing: boolean;
  readonly error: SlashCommandsError | null;
}

interface AuthCallbacks {
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

const EMPTY_COMMANDS: readonly SlashCommand[] = [];
const SLASH_COMMANDS_GC_MS = 10 * 60 * 1000;

function supportsSlashCommandsProvider(provider: AgentProvider): boolean {
  return provider === "claude_code" || provider === "agy";
}

function classifySlashError(err: unknown): SlashCommandsError {
  const code = classifyApiError(err);
  if (code === "SLASH_COMMANDS_UNAVAILABLE") {
    const reason = extractSlashCommandsUnavailableReason(err);
    if (reason !== null) return { kind: "unavailable", reason };
  }
  return { kind: "api", code };
}

async function fetchSlashCommandsOrThrow(
  apiBundle: BoardApiClientBundle,
  agentId: AgentId,
  refresh: boolean,
  callbacks: AuthCallbacks,
): Promise<ListAgentSlashCommandsOutput> {
  try {
    return await apiBundle.client.agents.listSlashCommands(
      refresh ? { agentId, refresh: true } : { agentId },
    );
  } catch (err: unknown) {
    const code = classifyApiError(err);
    if (code === "UNAUTHORIZED") callbacks.onUnauthorized();
    else if (code === "CONTRACT_VERSION_MISMATCH") callbacks.onVersionMismatch();
    throw err;
  }
}

function deriveSlashStoreView(params: {
  readonly slashAgentId: AgentId | null;
  readonly queryPending: boolean;
  readonly queryError: unknown;
  readonly queryData: ListAgentSlashCommandsOutput | undefined;
  readonly refreshPending: boolean;
  readonly refreshShowLoading: boolean;
  readonly refreshError: unknown;
}): SlashStoreView {
  if (params.slashAgentId === null) {
    return { status: "idle", supported: false, commands: EMPTY_COMMANDS, refreshing: false, error: null };
  }
  if (params.refreshPending && params.refreshShowLoading) {
    return { status: "loading", supported: true, commands: EMPTY_COMMANDS, refreshing: true, error: null };
  }
  if (params.refreshError !== null && params.refreshError !== undefined) {
    return { status: "error", supported: true, commands: EMPTY_COMMANDS, refreshing: false, error: classifySlashError(params.refreshError) };
  }
  if (params.queryData !== undefined) {
    return {
      status: "ready",
      supported: params.queryData.supported,
      commands: params.queryData.supported ? params.queryData.commands : EMPTY_COMMANDS,
      refreshing: params.refreshPending,
      error: null,
    };
  }
  if (params.queryError !== null && params.queryError !== undefined) {
    return { status: "error", supported: true, commands: EMPTY_COMMANDS, refreshing: false, error: classifySlashError(params.queryError) };
  }
  return { status: params.queryPending ? "loading" : "idle", supported: true, commands: EMPTY_COMMANDS, refreshing: params.refreshPending, error: null };
}

function useSlashCommandsStore(params: {
  readonly apiBundle: BoardApiClientBundle;
  readonly slashAgentId: AgentId | null;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}): {
  readonly state: SlashStoreView;
  readonly refresh: () => void;
  readonly retry: () => void;
} {
  const { apiBundle, slashAgentId, onUnauthorized, onVersionMismatch } = params;
  const queryClient = useQueryClient();
  const callbacksRef = useRef<AuthCallbacks>({ onUnauthorized, onVersionMismatch });
  const [refreshShowLoading, setRefreshShowLoading] = useState<boolean>(false);

  useEffect(() => {
    callbacksRef.current = { onUnauthorized, onVersionMismatch };
  }, [onUnauthorized, onVersionMismatch]);

  const query = useQuery({
    queryKey: ["slash-commands", slashAgentId],
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: SLASH_COMMANDS_GC_MS,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchOnMount: false,
    queryFn:
      slashAgentId === null
        ? skipToken
        : () => fetchSlashCommandsOrThrow(apiBundle, slashAgentId, false, callbacksRef.current),
  });

  const refreshMutation = useMutation({
    mutationFn: (targetAgentId: AgentId) =>
      fetchSlashCommandsOrThrow(apiBundle, targetAgentId, true, callbacksRef.current),
    onSuccess: (output, targetAgentId) => {
      queryClient.setQueryData(["slash-commands", targetAgentId], output);
    },
  });

  const triggerReload = useCallback((showLoading: boolean): void => {
    if (slashAgentId === null) return;
    setRefreshShowLoading(showLoading);
    refreshMutation.mutate(slashAgentId);
  }, [slashAgentId, refreshMutation]);

  const refresh = useCallback((): void => { triggerReload(false); }, [triggerReload]);
  const retry = useCallback((): void => { triggerReload(true); }, [triggerReload]);
  const sameAgentMutation = refreshMutation.variables === slashAgentId;

  const state = deriveSlashStoreView({
    slashAgentId,
    queryPending: query.isPending,
    queryError: query.error,
    queryData: query.data,
    refreshPending: sameAgentMutation && refreshMutation.isPending,
    refreshShowLoading,
    refreshError: sameAgentMutation ? refreshMutation.error : null,
  });

  return { state, refresh, retry };
}

export function useSlashCommandPicker(
  params: UseSlashCommandPickerParams,
): SlashCommandPickerState {
  const { apiBundle, agent, isLocked, sending, text, isComposingRef, onSelectText } = params;
  const listboxId = `${useId()}-slash-listbox`;
  const slashAgentId: AgentId | null =
    agent !== null && supportsSlashCommandsProvider(agent.provider) ? agent.id : null;
  const { state, refresh, retry } = useSlashCommandsStore({
    apiBundle, slashAgentId,
    onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch,
  });

  const isSupported = slashAgentId !== null && state.supported;
  const query = isSupported && !isLocked && !sending ? extractSlashQuery(text) : null;
  const [dismissedForAgentId, setDismissedForAgentId] = useState<AgentId | null>(null);
  if (dismissedForAgentId !== null && (query === null || dismissedForAgentId !== slashAgentId)) {
    setDismissedForAgentId(null);
  }
  const isDismissed = dismissedForAgentId !== null && dismissedForAgentId === slashAgentId;
  const isOpen = query !== null && !isDismissed;

  const indexedCommands = useMemo(() => indexSlashCommands(state.commands), [state.commands]);
  const filteredCommands = useMemo(
    () => (query === null ? EMPTY_COMMANDS : filterSlashCommands(indexedCommands, query)),
    [indexedCommands, query],
  );
  const optionIds = useMemo(
    () => buildSlashOptionIds(listboxId, filteredCommands),
    [listboxId, filteredCommands],
  );
  const filterKey = `${query ?? ""}\0${String(filteredCommands.length)}\0${filteredCommands[0]?.name ?? ""}`;
  const { activeIndex, setHighlightedIndex } = usePickerHighlight(
    filterKey, filteredCommands.length, isOpen, state.status === "ready",
  );
  const activeOptionId = activeIndex >= 0 ? (optionIds[activeIndex] ?? null) : null;

  const selectCommand = useCallback((command: SlashCommand): void => {
    onSelectText(formatSelectedSlashCommand(command.name));
  }, [onSelectText]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (event.nativeEvent.isComposing || isComposingRef.current) return false;
    return handlePickerKeyNavigation({
      event, isOpen, activeIndex, items: filteredCommands,
      onDismiss: () => { setDismissedForAgentId(slashAgentId); },
      onMoveHighlight: setHighlightedIndex, onSelect: selectCommand,
    });
  }, [isComposingRef, isOpen, activeIndex, filteredCommands, slashAgentId, setHighlightedIndex, selectCommand]);

  return {
    isSupported, isOpen, status: state.status, refreshing: state.refreshing,
    commands: filteredCommands, optionIds, activeIndex, listboxId, activeOptionId,
    error: state.error, handleKeyDown, selectCommand, refresh, retry,
  };
}
