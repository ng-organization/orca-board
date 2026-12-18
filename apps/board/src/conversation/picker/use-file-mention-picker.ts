import type {
  AgentFileEntry,
  AgentFilesUnavailableReason,
  AgentId,
  AgentSummary,
  ListAgentFilesOutput,
} from "@orca-board/contract";
import {
  useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent,
} from "react";
import {
  classifyApiError,
  extractAgentFilesUnavailableReason,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../../shared/api/api-client.ts";
import {
  handlePickerKeyNavigation,
  usePickerHighlight,
  type ComposerComboboxBinding,
  type ComposerPickerStatus,
} from "./composer-picker-shared.ts";
import {
  applyFileMentionSelection,
  buildFileOptionIds,
  extractFileMentionTrigger,
  type FileMentionTrigger,
} from "./file-mention-match.ts";

export type FileMentionError =
  | { readonly kind: "not_in_git_repo" }
  | { readonly kind: "unavailable"; readonly reason: Exclude<AgentFilesUnavailableReason, "not_in_git_repo"> }
  | { readonly kind: "api"; readonly code: BoardApiErrorCode };

export interface FileMentionPickerState extends ComposerComboboxBinding {
  readonly status: ComposerPickerStatus; readonly root: string | null; readonly files: readonly AgentFileEntry[];
  readonly optionIds: readonly string[]; readonly activeIndex: number; readonly error: FileMentionError | null;
  readonly selectFile: (entry: AgentFileEntry) => void; readonly retry: () => void;
}

export interface UseFileMentionPickerParams {
  readonly apiBundle: BoardApiClientBundle; readonly agent: AgentSummary | null;
  readonly isLocked: boolean; readonly sending: boolean; readonly text: string;
  readonly selectionStart: number; readonly selectionEnd: number;
  readonly isComposingRef: React.RefObject<boolean>;
  readonly onApplySelection: (nextText: string, nextCursor: number) => void;
  readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void;
}

interface AuthCallbacks {
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

interface FileMentionSession {
  readonly id: number;
  readonly initialQuery: string;
  readonly refresh: boolean;
}

interface FileFetchResult {
  readonly sessionId: number; readonly agentId: AgentId; readonly query: string;
  readonly status: "ready" | "notice" | "error"; readonly root: string | null;
  readonly files: readonly AgentFileEntry[]; readonly error: FileMentionError | null;
}

interface FilePickerView {
  readonly status: ComposerPickerStatus; readonly root: string | null;
  readonly files: readonly AgentFileEntry[]; readonly error: FileMentionError | null;
  readonly isStale: boolean;
}

const EMPTY_FILES: readonly AgentFileEntry[] = [];
const FILE_QUERY_DEBOUNCE_MS = 80;
const IDLE_VIEW: FilePickerView = { status: "idle", root: null, files: EMPTY_FILES, error: null, isStale: false };
const LOADING_VIEW: FilePickerView = { status: "loading", root: null, files: EMPTY_FILES, error: null, isStale: false };

function classifyFilesError(err: unknown): FileMentionError {
  const code = classifyApiError(err);
  if (code === "AGENT_FILES_UNAVAILABLE") {
    const reason = extractAgentFilesUnavailableReason(err);
    if (reason === "not_in_git_repo") return { kind: "not_in_git_repo" };
    if (reason !== null) return { kind: "unavailable", reason };
  }
  return { kind: "api", code };
}

function buildErrorResult(
  sessionId: number, agentId: AgentId, query: string, err: unknown, callbacks: AuthCallbacks,
): FileFetchResult {
  const code = classifyApiError(err);
  if (code === "UNAUTHORIZED") callbacks.onUnauthorized();
  else if (code === "CONTRACT_VERSION_MISMATCH") callbacks.onVersionMismatch();
  const classified = classifyFilesError(err);
  return {
    sessionId, agentId, query, root: null, files: EMPTY_FILES, error: classified,
    status: classified.kind === "not_in_git_repo" ? "notice" : "error",
  };
}

function buildReadyResult(
  sessionId: number, agentId: AgentId, query: string, output: ListAgentFilesOutput,
): FileFetchResult {
  return { sessionId, agentId, query, status: "ready", root: output.root, files: output.files, error: null };
}

function startAgentFilesRequest(params: {
  readonly apiBundle: BoardApiClientBundle; readonly agentId: AgentId; readonly query: string;
  readonly refresh: boolean; readonly sessionId: number; readonly seq: number;
  readonly requestSeqRef: React.RefObject<number>; readonly settledSessionRef: React.RefObject<number>;
  readonly signal: AbortSignal; readonly callbacksRef: React.RefObject<AuthCallbacks>;
  readonly setResult: React.Dispatch<React.SetStateAction<FileFetchResult | null>>;
}): void {
  const { apiBundle, agentId, query, refresh, sessionId, seq, requestSeqRef, signal } = params;
  const input = { agentId, ...(query.length > 0 ? { query } : {}), ...(refresh ? { refresh: true } : {}) };
  apiBundle.client.agents.listFiles(input, { signal }).then(
    (output) => {
      if (!signal.aborted && seq === requestSeqRef.current) {
        params.settledSessionRef.current = sessionId;
        params.setResult(buildReadyResult(sessionId, agentId, query, output));
      }
    },
    (err: unknown) => {
      if (!signal.aborted && seq === requestSeqRef.current) {
        params.settledSessionRef.current = sessionId;
        params.setResult(buildErrorResult(sessionId, agentId, query, err, params.callbacksRef.current));
      }
    },
  );
}

function useFileMentionFetch(params: {
  readonly apiBundle: BoardApiClientBundle; readonly agentId: AgentId | null;
  readonly isOpen: boolean; readonly query: string | null; readonly session: FileMentionSession;
  readonly onUnauthorized: () => void; readonly onVersionMismatch: () => void;
}): FileFetchResult | null {
  const { apiBundle, agentId, isOpen, query, session } = params;
  const [result, setResult] = useState<FileFetchResult | null>(null);
  const callbacksRef = useRef<AuthCallbacks>({
    onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch,
  });
  const requestSeqRef = useRef<number>(0);
  const settledSessionRef = useRef<number>(-1);

  useEffect(() => {
    callbacksRef.current = { onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch };
  }, [params.onUnauthorized, params.onVersionMismatch]);

  useEffect(() => {
    if (!isOpen || agentId === null || query === null) {
      requestSeqRef.current += 1;
      return;
    }
    const isInitialQuery = query === session.initialQuery;
    const isUnsettledSession = settledSessionRef.current !== session.id;
    const shouldRefresh = session.refresh && isInitialQuery && isUnsettledSession;
    const immediate = (isInitialQuery && isUnsettledSession) || shouldRefresh;
    const controller = new AbortController();

    const runFetch = (): void => {
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      startAgentFilesRequest({
        apiBundle, agentId, query, refresh: shouldRefresh, sessionId: session.id, seq,
        requestSeqRef, settledSessionRef, signal: controller.signal, callbacksRef, setResult,
      });
    };

    if (immediate) {
      runFetch();
      return () => { controller.abort(); };
    }
    const timerId = setTimeout(runFetch, FILE_QUERY_DEBOUNCE_MS);
    return () => { clearTimeout(timerId); controller.abort(); };
  }, [apiBundle, agentId, isOpen, query, session]);

  return result;
}

function useFileMentionOpenState(agentId: AgentId | null, trigger: FileMentionTrigger | null) {
  const [dismissed, setDismissed] = useState<{ readonly agentId: AgentId; readonly start: number } | null>(null);
  if (dismissed !== null && (trigger === null || dismissed.agentId !== agentId || dismissed.start !== trigger.start)) {
    setDismissed(null);
  }
  const isDismissed =
    dismissed !== null && trigger !== null && dismissed.agentId === agentId && dismissed.start === trigger.start;
  const isOpen = trigger !== null && !isDismissed;

  const [wasOpen, setWasOpen] = useState<boolean>(false);
  const [session, setSession] = useState<FileMentionSession>({ id: 0, initialQuery: "", refresh: false });
  if (isOpen && !wasOpen) {
    setWasOpen(true);
    setSession((prev) => ({ id: prev.id + 1, initialQuery: trigger.query, refresh: false }));
  } else if (!isOpen && wasOpen) {
    setWasOpen(false);
  }

  const dismiss = useCallback((): void => {
    if (agentId !== null && trigger !== null) setDismissed({ agentId, start: trigger.start });
  }, [agentId, trigger]);
  const triggerRetry = useCallback((): void => {
    if (agentId !== null && trigger !== null) {
      setSession((prev) => ({ id: prev.id + 1, initialQuery: trigger.query, refresh: true }));
    }
  }, [agentId, trigger]);
  return { isOpen, session, dismiss, triggerRetry };
}

function deriveFilePickerView(
  isOpen: boolean, agentId: AgentId | null, query: string | null, sessionId: number, result: FileFetchResult | null,
): FilePickerView {
  if (!isOpen || agentId === null || query === null) return IDLE_VIEW;
  if (result === null || result.sessionId !== sessionId || result.agentId !== agentId) return LOADING_VIEW;
  const isStale = result.query !== query;
  if (isStale && result.status !== "ready") return LOADING_VIEW;
  return { status: result.status, root: result.root, files: result.files, error: result.error, isStale };
}

function consumeStalePickerKey(event: KeyboardEvent<HTMLTextAreaElement>, onDismiss: () => void): boolean {
  if (event.key === "Escape") {
    event.preventDefault();
    onDismiss();
    return true;
  }
  if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
    event.preventDefault();
    return true;
  }
  return false;
}

export function useFileMentionPicker(params: UseFileMentionPickerParams): FileMentionPickerState {
  const { apiBundle, agent, isLocked, sending, text, selectionStart, selectionEnd, isComposingRef, onApplySelection } = params;
  const listboxId = `${useId()}-file-listbox`;
  const agentId: AgentId | null = agent !== null ? agent.id : null;
  const trigger =
    agentId !== null && !isLocked && !sending ? extractFileMentionTrigger(text, selectionStart, selectionEnd) : null;

  const { isOpen, session, dismiss, triggerRetry } = useFileMentionOpenState(agentId, trigger);
  const query = trigger !== null ? trigger.query : null;
  const fetchResult = useFileMentionFetch({
    apiBundle, agentId, isOpen, query, session,
    onUnauthorized: params.onUnauthorized, onVersionMismatch: params.onVersionMismatch,
  });
  const view = deriveFilePickerView(isOpen, agentId, query, session.id, fetchResult);

  const optionIds = useMemo(() => buildFileOptionIds(listboxId, view.files), [listboxId, view.files]);
  const filterKey = `${query ?? ""}\0${String(view.files.length)}\0${view.files[0]?.path ?? ""}`;
  const { activeIndex, setHighlightedIndex } = usePickerHighlight(
    filterKey, view.files.length, isOpen, view.status === "ready" && !view.isStale,
  );
  const activeOptionId = activeIndex >= 0 ? (optionIds[activeIndex] ?? null) : null;

  const selectFile = useCallback((entry: AgentFileEntry): void => {
    if (trigger === null || view.status !== "ready" || view.root === null) return;
    const applied = applyFileMentionSelection(text, trigger, view.root, entry.path);
    onApplySelection(applied.nextText, applied.nextCursor);
  }, [trigger, view.status, view.root, text, onApplySelection]);

  const handleKeyDown = useCallback((event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (event.nativeEvent.isComposing || isComposingRef.current) return false;
    if (isOpen && view.isStale && view.files.length > 0) return consumeStalePickerKey(event, dismiss);
    return handlePickerKeyNavigation({
      event, isOpen, activeIndex, items: view.files,
      onDismiss: dismiss, onMoveHighlight: setHighlightedIndex, onSelect: selectFile,
    });
  }, [isComposingRef, isOpen, view.isStale, view.files, activeIndex, dismiss, setHighlightedIndex, selectFile]);

  return {
    isSupported: agentId !== null, isOpen, status: view.status, root: view.root, files: view.files,
    optionIds, activeIndex, listboxId, activeOptionId, error: view.error,
    handleKeyDown, selectFile, retry: triggerRetry,
  };
}
