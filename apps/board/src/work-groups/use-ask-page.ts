import type {
  ContractInputs,
  ContractOutputs,
  WorkGroupInboxEntry,
} from "@orca-board/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import { subscribeInboxChanged } from "../agents/state/event-stream.ts";
import {
  classifyApiError,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type BoardContractClient,
} from "../shared/api/api-client.ts";
import { subscribeForegroundReturn } from "../shared/api/foreground-wake.ts";
import { askItemKey, type AskAnswerInput, type AskEntryRef, type AskItemView } from "./ask-page-view.ts";

type ListAsksOutput = ContractOutputs["workGroups"]["listAsks"];
type AnswerWorkGroupInput = ContractInputs["workGroups"]["answer"];
export type AnswerWorkGroupOutput = ContractOutputs["workGroups"]["answer"];
type UndoAnswerInput = ContractInputs["workGroups"]["undoAnswer"];
export type UndoAnswerOutput = ContractOutputs["workGroups"]["undoAnswer"];
type CheckAnswerInput = ContractInputs["workGroups"]["checkAnswer"];
type CheckAnswerOutput = ContractOutputs["workGroups"]["checkAnswer"];

export interface AskPageApi {
  listAsks(): Promise<ListAsksOutput>;
  answer(input: AnswerWorkGroupInput): Promise<AnswerWorkGroupOutput>;
  undoAnswer(input: UndoAnswerInput): Promise<UndoAnswerOutput>;
  checkAnswer(input: CheckAnswerInput): Promise<CheckAnswerOutput>;
}

export interface UseAskPageParams {
  readonly api: AskPageApi;
  readonly subscribeInboxChanged?: (listener: () => void) => () => void;
  readonly onUnauthorized?: () => void;
  readonly onVersionMismatch?: () => void;
}

type AskPageLoadStatus = "loading" | "ready" | "error";

export interface AskPageController {
  readonly loadStatus: AskPageLoadStatus;
  readonly serverNow: string;
  readonly items: readonly AskItemView[];
  readonly unreadable: readonly string[];
  readonly loadError: BoardApiErrorCode | null;
  readonly actionError: BoardApiErrorCode | null;
  readonly isRefreshing: boolean;
  readonly refresh: () => void;
  readonly answer: (input: AskAnswerInput) => Promise<void>;
  readonly undo: (input: AskEntryRef) => Promise<void>;
  readonly check: (input: AskEntryRef) => Promise<void>;
}

const PENDING_DEADLINE_BUFFER_MS = 250;

function createAskPageApi(client: BoardContractClient): AskPageApi {
  return {
    listAsks: () => client.workGroups.listAsks(),
    answer: (input) => client.workGroups.answer(input),
    undoAnswer: (input) => client.workGroups.undoAnswer(input),
    checkAnswer: (input) => client.workGroups.checkAnswer(input),
  };
}

export function createAskPageApiFromBundle(apiBundle: BoardApiClientBundle): AskPageApi {
  return createAskPageApi(apiBundle.client);
}

function mapEntryToAskItemView(
  groupId: string,
  entry: WorkGroupInboxEntry,
  unsentOverride?: AskItemView["unsent"],
): AskItemView | null {
  const ask = entry.ask;
  if (ask === undefined) return null;
  const pending = entry.pending !== undefined
    ? { text: entry.pending.text, sendAt: entry.pending.sendAt, version: entry.pending.version }
    : undefined;
  const unsent = unsentOverride ?? (entry.unsent !== undefined
    ? { text: entry.unsent.text, reason: entry.unsent.reason }
    : undefined);
  const check = entry.check !== undefined
    ? { askedAt: entry.check.askedAt, notFoundAt: entry.check.notFoundAt }
    : undefined;
  return {
    groupId,
    entryId: entry.id,
    version: ask.version,
    from: entry.from,
    question: ask.question,
    options: ask.options,
    recommendation: ask.recommendation,
    ...(ask.ifUndecided !== undefined ? { ifUndecided: ask.ifUndecided } : {}),
    needs: ask.needs ?? "decide",
    ...(ask.steps !== undefined ? { steps: ask.steps } : {}),
    ...(ask.device !== undefined ? { device: ask.device } : {}),
    ...(ask.optionEffects !== undefined ? { optionEffects: ask.optionEffects } : {}),
    since: ask.since,
    ...(pending !== undefined ? { pending } : {}),
    ...(unsent !== undefined ? { unsent } : {}),
    ...(check !== undefined ? { check } : {}),
  };
}

function mapListAsksOutput(data: ListAsksOutput): {
  readonly serverNow: string;
  readonly items: readonly AskItemView[];
  readonly unreadable: readonly string[];
} {
  const items: AskItemView[] = [];
  for (const row of data.items) {
    const mapped = mapEntryToAskItemView(row.groupId, row.entry);
    if (mapped !== null) items.push(mapped);
  }
  const unreadable = data.unreadable.map((item) => item.groupId ?? item.doc);
  return { serverNow: data.now, items, unreadable };
}

function upsertItemView(
  items: readonly AskItemView[],
  groupId: string,
  entry: WorkGroupInboxEntry,
  unsentOverride?: AskItemView["unsent"],
): readonly AskItemView[] {
  const next = mapEntryToAskItemView(groupId, entry, unsentOverride);
  if (next === null) {
    return items.filter((item) => !(item.groupId === groupId && item.entryId === entry.id));
  }
  const index = items.findIndex((item) => item.groupId === groupId && item.entryId === entry.id);
  if (index === -1) return [...items, next];
  const copy = [...items];
  copy[index] = next;
  return copy;
}

function removeItemView(items: readonly AskItemView[], groupId: string, entryId: string): readonly AskItemView[] {
  return items.filter((item) => !(item.groupId === groupId && item.entryId === entryId));
}

function findNextPendingRefreshDelayMs(items: readonly AskItemView[], serverNow: string): number | null {
  const nowMs = Date.parse(serverNow);
  if (!Number.isFinite(nowMs)) return null;
  let earliestMs: number | null = null;
  for (const item of items) {
    if (item.pending === undefined) continue;
    const sendAtMs = Date.parse(item.pending.sendAt);
    if (!Number.isFinite(sendAtMs)) continue;
    if (earliestMs === null || sendAtMs < earliestMs) earliestMs = sendAtMs;
  }
  if (earliestMs === null) return null;
  return Math.max(PENDING_DEADLINE_BUFFER_MS, earliestMs - nowMs + PENDING_DEADLINE_BUFFER_MS);
}

type FetchOutcome =
  | { readonly ok: true; readonly data: ListAsksOutput }
  | { readonly ok: false; readonly code: BoardApiErrorCode };

async function fetchAsksSafe(api: AskPageApi): Promise<FetchOutcome> {
  try {
    const data = await api.listAsks();
    if (typeof data.now !== "string" || !Array.isArray(data.items) || !Array.isArray(data.unreadable)) {
      return { ok: false, code: "INTERNAL_ERROR" };
    }
    return { ok: true, data };
  } catch (error: unknown) {
    return { ok: false, code: classifyApiError(error) };
  }
}

interface AskPageState {
  readonly loadStatus: AskPageLoadStatus;
  readonly serverNow: string;
  readonly items: readonly AskItemView[];
  readonly unreadable: readonly string[];
  readonly loadError: BoardApiErrorCode | null;
  readonly actionError: BoardApiErrorCode | null;
  readonly isRefreshing: boolean;
}

const INITIAL_STATE: AskPageState = {
  loadStatus: "loading",
  serverNow: "",
  items: [],
  unreadable: [],
  loadError: null,
  actionError: null,
  isRefreshing: false,
};

function handleAuthOrVersionError(
  code: BoardApiErrorCode,
  callbacks: { readonly onUnauthorized?: (() => void) | undefined; readonly onVersionMismatch?: (() => void) | undefined },
): boolean {
  if (code === "UNAUTHORIZED") {
    callbacks.onUnauthorized?.();
    return true;
  }
  if (code === "CONTRACT_VERSION_MISMATCH") {
    callbacks.onVersionMismatch?.();
    return true;
  }
  return false;
}

/** 「等你定」页数据层：负责拉取 listAsks、订阅收件箱推送刷新，以及处理答复/撤回/核对动作与防连点。 */
export function useAskPage(params: UseAskPageParams): AskPageController {
  const { api } = params;
  const subscribeInbox = params.subscribeInboxChanged ?? subscribeInboxChanged;
  const [state, setState] = useState<AskPageState>(INITIAL_STATE);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const refreshInFlightRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const actionInFlightRef = useRef<Set<string>>(new Set());
  const callbacksRef = useRef({
    onUnauthorized: params.onUnauthorized,
    onVersionMismatch: params.onVersionMismatch,
  });

  useEffect(() => {
    callbacksRef.current = {
      onUnauthorized: params.onUnauthorized,
      onVersionMismatch: params.onVersionMismatch,
    };
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runRefreshOnce = useCallback(async (): Promise<void> => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    setState((prev) => ({
      ...prev,
      isRefreshing: true,
    }));

    const outcome = await fetchAsksSafe(api);
    if (!mountedRef.current || requestSeqRef.current !== seq) return;
    if (outcome.ok) {
      const mapped = mapListAsksOutput(outcome.data);
      setState((prev) => ({
        ...prev,
        loadStatus: "ready",
        serverNow: mapped.serverNow,
        items: mapped.items,
        unreadable: mapped.unreadable,
        loadError: null,
        isRefreshing: false,
      }));
      return;
    }
    if (handleAuthOrVersionError(outcome.code, callbacksRef.current)) {
      setState((prev) => ({ ...prev, isRefreshing: false }));
      return;
    }
    setState((prev) => ({
      ...prev,
      loadStatus: prev.loadStatus === "ready" ? "ready" : "error",
      loadError: outcome.code,
      isRefreshing: false,
    }));
  }, [api]);

  const refresh = useCallback((): void => {
    if (refreshInFlightRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    refreshInFlightRef.current = true;
    const drain = async (): Promise<void> => {
      try {
        let shouldContinue = true;
        while (shouldContinue) {
          refreshQueuedRef.current = false;
          await runRefreshOnce();
          shouldContinue = mountedRef.current && refreshQueuedRef.current;
        }
      } finally {
        refreshInFlightRef.current = false;
      }
    };
    drain().catch((error: unknown) => {
      console.warn("ask_page_refresh_failed", { error });
      if (mountedRef.current) {
        setState((prev) => ({
          ...prev,
          loadStatus: prev.loadStatus === "ready" ? "ready" : "error",
          loadError: classifyApiError(error),
          isRefreshing: false,
        }));
      }
    });
  }, [runRefreshOnce]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    return subscribeInbox(() => {
      refresh();
    });
  }, [subscribeInbox, refresh]);

  useEffect(() => {
    return subscribeForegroundReturn(() => {
      refresh();
    });
  }, [refresh]);

  const pendingDelayMs = state.loadStatus === "ready"
    ? findNextPendingRefreshDelayMs(state.items, state.serverNow)
    : null;

  useEffect(() => {
    if (pendingDelayMs === null) return;
    const timer = globalThis.setTimeout(() => {
      refresh();
    }, pendingDelayMs);
    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [pendingDelayMs, refresh]);

  const runCardAction = useCallback(
    async (
      key: string,
      task: () => Promise<void>,
    ): Promise<void> => {
      if (actionInFlightRef.current.has(key)) return;
      actionInFlightRef.current.add(key);
      setState((prev) => (prev.actionError === null ? prev : { ...prev, actionError: null }));
      try {
        await task();
      } catch (error: unknown) {
        const code = classifyApiError(error);
        if (!handleAuthOrVersionError(code, callbacksRef.current) && mountedRef.current) {
          setState((prev) => ({ ...prev, actionError: code }));
        }
        throw error;
      } finally {
        actionInFlightRef.current.delete(key);
      }
    },
    [],
  );

  const answer = useCallback(
    (input: AskAnswerInput): Promise<void> => {
      const key = askItemKey(input);
      return runCardAction(key, async () => {
        const payload: AnswerWorkGroupInput = {
          groupId: input.groupId,
          entryId: input.entryId,
          version: input.version,
          text: input.text,
          undoable: true,
          ...(input.toLiaison === true ? { toLiaison: true } : {}),
        };
        const result = await api.answer(payload);
        if (!mountedRef.current) return;
        if (result.status === "pending") {
          setState((prev) => ({
            ...prev,
            items: upsertItemView(prev.items, input.groupId, result.entry),
          }));
          return;
        }
        if (result.status === "superseded") {
          const unsentOverride: AskItemView["unsent"] = result.entry.unsent !== undefined
            ? { text: result.entry.unsent.text, reason: result.entry.unsent.reason }
            : { text: input.text, reason: "question_changed" };
          setState((prev) => ({
            ...prev,
            items: upsertItemView(prev.items, input.groupId, result.entry, unsentOverride),
          }));
          refresh();
          return;
        }
        setState((prev) => ({
          ...prev,
          items: removeItemView(prev.items, input.groupId, input.entryId),
        }));
        refresh();
      });
    },
    [api, refresh, runCardAction],
  );

  const undo = useCallback(
    (input: AskEntryRef): Promise<void> => {
      const key = askItemKey(input);
      return runCardAction(key, async () => {
        const result = await api.undoAnswer({ groupId: input.groupId, entryId: input.entryId });
        if (!mountedRef.current) return;
        if (result.status === "undone") {
          setState((prev) => ({
            ...prev,
            items: upsertItemView(prev.items, input.groupId, result.entry),
          }));
          return;
        }
        setState((prev) => ({
          ...prev,
          items: result.status === "already_answered"
            ? removeItemView(prev.items, input.groupId, input.entryId)
            : upsertItemView(prev.items, input.groupId, result.entry),
        }));
        refresh();
      });
    },
    [api, refresh, runCardAction],
  );

  const check = useCallback(
    (input: AskEntryRef): Promise<void> => {
      const key = askItemKey(input);
      return runCardAction(key, async () => {
        const result = await api.checkAnswer({ groupId: input.groupId, entryId: input.entryId });
        if (!mountedRef.current) return;
        setState((prev) => ({
          ...prev,
          items: upsertItemView(prev.items, input.groupId, result.entry),
        }));
      });
    },
    [api, runCardAction],
  );

  return {
    loadStatus: state.loadStatus,
    serverNow: state.serverNow,
    items: state.items,
    unreadable: state.unreadable,
    loadError: state.loadError,
    actionError: state.actionError,
    isRefreshing: state.isRefreshing,
    refresh,
    answer,
    undo,
    check,
  };
}
