import {
  parseJson,
  type ContractInputs,
  type ContractOutputs,
  type WorkGroupInboxEntry,
} from "@orca-board/contract";
import { ORPCError } from "@orpc/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import type { BoardConnectionState } from "../agents/state/board-store.ts";
import {
  classifyApiError,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type BoardContractClient,
} from "../shared/api/api-client.ts";
import { subscribeForegroundReturn } from "../shared/api/foreground-wake.ts";
import {
  readBrowserStorageItem,
  tryGetBrowserStorage,
  tryRemoveStorageItem,
  writeBrowserStorageItem,
  type StorageOpResult,
} from "../shared/shell/safe-storage.ts";
import { askItemKey, type AskAnswerInput, type AskEntryRef, type AskItemView, type AskUnsentReason } from "./ask-page-view.ts";

type ListAsksOutput = ContractOutputs["workGroups"]["listAsks"];
type AnswerWorkGroupInput = ContractInputs["workGroups"]["answer"];
type AnswerWorkGroupOutput = ContractOutputs["workGroups"]["answer"];
type UndoAnswerInput = ContractInputs["workGroups"]["undoAnswer"];
type UndoAnswerOutput = ContractOutputs["workGroups"]["undoAnswer"];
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
  readonly inboxSyncTrigger?: number | undefined;
  readonly connectionState?: BoardConnectionState | undefined;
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

interface LocalPendingRecord {
  readonly item: AskItemView;
  readonly text: string;
  readonly sendAt: string;
  readonly sawDisconnect?: boolean;
}

interface LocalUnsentRecord {
  readonly version: number | null;
  readonly unsent: NonNullable<AskItemView["unsent"]>;
}

interface PersistedPendingRecord {
  readonly groupId: string;
  readonly entryId: string;
  readonly sendAtMs: number;
}

interface DeliveredRecord {
  readonly item: AskItemView;
  readonly index: number;
}

const PENDING_DEADLINE_BUFFER_MS = 250;
const PENDING_STORAGE_KEY = "orca_board_ask_pending_v1";

const PersistedPendingRecordSchema = z.strictObject({
  groupId: z.string().min(1),
  entryId: z.string().min(1),
  sendAtMs: z.number(),
});

const PersistedPendingMapSchema = z.record(z.string(), PersistedPendingRecordSchema);

function removePersistedStorageKey(): void {
  const storageRes = tryGetBrowserStorage("local");
  if (storageRes.ok) {
    tryRemoveStorageItem(storageRes.value, PENDING_STORAGE_KEY);
  }
}

function parsePersistedPendingMap(
  raw: string,
): StorageOpResult<Record<string, PersistedPendingRecord>> {
  try {
    return { ok: true, value: parseJson(raw, PersistedPendingMapSchema) };
  } catch (err: unknown) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

function readPersistedPending(): Map<string, PersistedPendingRecord> {
  const map = new Map<string, PersistedPendingRecord>();
  const raw = readBrowserStorageItem("local", PENDING_STORAGE_KEY);
  if (raw === null) return map;
  const outcome = parsePersistedPendingMap(raw);
  if (!outcome.ok) {
    removePersistedStorageKey();
    return map;
  }
  for (const [key, record] of Object.entries(outcome.value)) {
    map.set(key, record);
  }
  return map;
}

function writePersistedPending(records: ReadonlyMap<string, PersistedPendingRecord>): void {
  if (records.size === 0) {
    removePersistedStorageKey();
    return;
  }
  const payload: Record<string, PersistedPendingRecord> = {};
  for (const [key, record] of records.entries()) {
    payload[key] = record;
  }
  writeBrowserStorageItem("local", PENDING_STORAGE_KEY, JSON.stringify(payload));
}

function recordPersistedPending(
  persistedRef: { current: Map<string, PersistedPendingRecord> | null },
  key: string,
  groupId: string,
  entryId: string,
  sendAt: string,
): void {
  const sendAtMs = Date.parse(sendAt);
  if (!Number.isFinite(sendAtMs) || persistedRef.current === null) return;
  persistedRef.current.set(key, { groupId, entryId, sendAtMs });
  writePersistedPending(persistedRef.current);
}

function removePersistedPendingKeys(
  persistedRef: { current: Map<string, PersistedPendingRecord> | null },
  keys: readonly string[],
): void {
  const store = persistedRef.current;
  if (store === null) return;
  let changed = false;
  for (const key of keys) {
    if (store.delete(key)) changed = true;
  }
  if (changed) writePersistedPending(store);
}

const UnavailableReasonParamsSchema = z.object({
  params: z.object({
    reason: z.enum(["nobody_left", "no_liaison", "send_failed", "machine_offline", "read_failed"]),
  }),
});

function extractBackendUnavailableReason(error: unknown): AskUnsentReason | null {
  if (!(error instanceof ORPCError)) return null;
  const parsed = UnavailableReasonParamsSchema.safeParse(error.data);
  return parsed.success ? parsed.data.params.reason : null;
}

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
): AskItemView {
  const ask = entry.ask;
  const pending = entry.pending !== undefined
    ? { text: entry.pending.text, sendAt: entry.pending.sendAt, version: entry.pending.version }
    : undefined;
  const unsent = unsentOverride ?? (entry.unsent !== undefined
    ? { text: entry.unsent.text, reason: entry.unsent.reason, acceptedAt: entry.unsent.acceptedAt }
    : undefined);
  const check = entry.check !== undefined
    ? {
        askedAt: entry.check.askedAt,
        notFoundAt: entry.check.notFoundAt,
        notFoundText: entry.check.notFoundText,
      }
    : undefined;
  const delivered = entry.answer !== undefined ? { text: entry.answer.text } : undefined;
  return {
    groupId,
    entryId: entry.id,
    version: ask?.version ?? 1,
    from: entry.from,
    question: ask?.question ?? entry.summary,
    options: ask?.options ?? [],
    recommendation: ask?.recommendation ?? "",
    ...(ask?.ifUndecided !== undefined ? { ifUndecided: ask.ifUndecided } : {}),
    needs: ask?.needs ?? "decide",
    ...(ask?.steps !== undefined ? { steps: ask.steps } : {}),
    ...(ask?.device !== undefined ? { device: ask.device } : {}),
    ...(ask?.optionEffects !== undefined ? { optionEffects: ask.optionEffects } : {}),
    since: ask?.since ?? entry.time,
    ...(pending !== undefined && delivered === undefined ? { pending } : {}),
    ...(delivered !== undefined ? { delivered } : {}),
    ...(unsent !== undefined ? { unsent } : {}),
    ...(check !== undefined ? { check } : {}),
  };
}

function mapListAsksOutput(
  data: ListAsksOutput,
  localUnsent: Map<string, LocalUnsentRecord>,
): {
  readonly serverNow: string;
  readonly items: readonly AskItemView[];
  readonly unreadable: readonly string[];
} {
  const items: AskItemView[] = [];
  const seenKeys = new Set<string>();
  for (const row of data.items) {
    const key = askItemKey({ groupId: row.groupId, entryId: row.entry.id });
    seenKeys.add(key);
    const localRecord = localUnsent.get(key);
    const version = row.entry.ask?.version ?? null;
    if (localRecord !== undefined) {
      if (row.entry.unsent !== undefined || localRecord.version !== version) {
        localUnsent.delete(key);
      }
    }
    const activeOverride = row.entry.unsent === undefined && localRecord !== undefined && localRecord.version === version
      ? localRecord.unsent
      : undefined;
    items.push(mapEntryToAskItemView(row.groupId, row.entry, activeOverride));
  }
  for (const key of [...localUnsent.keys()]) {
    if (!seenKeys.has(key)) localUnsent.delete(key);
  }
  const unreadable = data.unreadable.map((item) => item.groupId ?? item.doc);
  return { serverNow: data.now, items, unreadable };
}

function mergeDeliveredItems(
  serverItems: readonly AskItemView[],
  deliveredByKey: ReadonlyMap<string, DeliveredRecord>,
): readonly AskItemView[] {
  if (deliveredByKey.size === 0) return serverItems;
  const presentKeys = new Set(serverItems.map((item) => askItemKey(item)));
  const extras = [...deliveredByKey.entries()]
    .filter(([key]) => !presentKeys.has(key))
    .map(([, record]) => record)
    .toSorted((left, right) => left.index - right.index);
  if (extras.length === 0) return serverItems;
  const merged = [...serverItems];
  for (const extra of extras) {
    const targetIndex = Math.min(Math.max(0, extra.index), merged.length);
    merged.splice(targetIndex, 0, extra.item);
  }
  return merged;
}

function upsertItemView(
  items: readonly AskItemView[],
  groupId: string,
  entry: WorkGroupInboxEntry,
  unsentOverride?: AskItemView["unsent"],
  removeEntryId?: string,
): readonly AskItemView[] {
  const filtered = removeEntryId !== undefined && removeEntryId !== entry.id
    ? items.filter((item) => !(item.groupId === groupId && item.entryId === removeEntryId))
    : items;
  const next = mapEntryToAskItemView(groupId, entry, unsentOverride);
  const index = filtered.findIndex((item) => item.groupId === groupId && item.entryId === entry.id);
  if (index === -1) return [...filtered, next];
  const copy = [...filtered];
  copy[index] = next;
  return copy;
}

function removeItemView(items: readonly AskItemView[], groupId: string, entryId: string): readonly AskItemView[] {
  return items.filter((item) => !(item.groupId === groupId && item.entryId === entryId));
}

function toDeliveredItem(item: AskItemView, text: string | null): AskItemView {
  return {
    groupId: item.groupId,
    entryId: item.entryId,
    version: item.version,
    from: item.from,
    question: item.question,
    options: item.options,
    recommendation: item.recommendation,
    ...(item.ifUndecided !== undefined ? { ifUndecided: item.ifUndecided } : {}),
    needs: item.needs,
    ...(item.steps !== undefined ? { steps: item.steps } : {}),
    ...(item.device !== undefined ? { device: item.device } : {}),
    ...(item.optionEffects !== undefined ? { optionEffects: item.optionEffects } : {}),
    since: item.since,
    delivered: { text },
  };
}

function toUnknownDeliveredItem(record: PersistedPendingRecord): AskItemView {
  return {
    groupId: record.groupId,
    entryId: record.entryId,
    version: 1,
    from: "",
    question: "",
    options: [],
    recommendation: "",
    needs: "decide",
    since: "",
    delivered: { text: null },
  };
}

function markItemDelivered(
  items: readonly AskItemView[],
  groupId: string,
  entryId: string,
  text: string | null,
): { readonly items: readonly AskItemView[]; readonly deliveredItem: AskItemView | null; readonly index: number } {
  const index = items.findIndex((item) => item.groupId === groupId && item.entryId === entryId);
  if (index === -1) return { items, deliveredItem: null, index: 0 };
  const existing = items[index];
  if (existing === undefined) return { items, deliveredItem: null, index: 0 };
  const deliveredItem = toDeliveredItem(existing, text);
  const copy = [...items];
  copy[index] = deliveredItem;
  return { items: copy, deliveredItem, index };
}

function findNextPendingRefreshDelayMs(
  items: readonly AskItemView[],
  serverNow: string,
  serverOffsetMs: number | null,
): number | null {
  const nowMs = serverOffsetMs !== null && Number.isFinite(serverOffsetMs)
    ? Date.now() + serverOffsetMs
    : Date.parse(serverNow);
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
  readonly serverOffsetMs: number | null;
  readonly items: readonly AskItemView[];
  readonly unreadable: readonly string[];
  readonly loadError: BoardApiErrorCode | null;
  readonly actionError: BoardApiErrorCode | null;
  readonly isRefreshing: boolean;
}

const INITIAL_STATE: AskPageState = {
  loadStatus: "loading",
  serverNow: "",
  serverOffsetMs: null,
  items: [],
  unreadable: [],
  loadError: null,
  actionError: null,
  isRefreshing: false,
};

function computeOffsetMs(serverNowIso: string): number | null {
  const parsedMs = Date.parse(serverNowIso);
  return Number.isFinite(parsedMs) ? parsedMs - Date.now() : null;
}

function isReconnected(prev: BoardConnectionState | undefined, next: BoardConnectionState | undefined): boolean {
  return (prev === "reconnecting" || prev === "offline") && next === "connected";
}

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

function syncPendingFromServer(
  key: string,
  current: AskItemView,
  localPending: Map<string, LocalPendingRecord>,
  persistedPending: Map<string, PersistedPendingRecord>,
): boolean {
  if (current.pending === undefined) {
    localPending.delete(key);
    return persistedPending.delete(key);
  }
  const prevLocal = localPending.get(key);
  localPending.set(key, {
    item: current,
    text: current.pending.text,
    sendAt: current.pending.sendAt,
    ...(prevLocal?.sawDisconnect === true ? { sawDisconnect: true } : {}),
  });
  const nextSendAtMs = Date.parse(current.pending.sendAt);
  if (!Number.isFinite(nextSendAtMs)) return false;
  const prev = persistedPending.get(key);
  if (
    prev !== undefined
    && prev.groupId === current.groupId
    && prev.entryId === current.entryId
    && prev.sendAtMs === nextSendAtMs
  ) {
    return false;
  }
  persistedPending.set(key, {
    groupId: current.groupId,
    entryId: current.entryId,
    sendAtMs: nextSendAtMs,
  });
  return true;
}

function reconcilePersistedPendingAfterRefresh(
  mappedByKey: ReadonlyMap<string, AskItemView>,
  mappedLength: number,
  serverNowMs: number,
  localPending: Map<string, LocalPendingRecord>,
  persistedPending: Map<string, PersistedPendingRecord>,
  deliveredByKey: Map<string, DeliveredRecord>,
  lastIndexByKey: ReadonlyMap<string, number>,
): boolean {
  let changed = false;
  for (const [key, persisted] of [...persistedPending.entries()]) {
    const current = mappedByKey.get(key);
    if (current !== undefined) {
      if (syncPendingFromServer(key, current, localPending, persistedPending)) {
        changed = true;
      }
      continue;
    }
    const isDeliveredHere = Number.isFinite(serverNowMs) && Number.isFinite(persisted.sendAtMs) && serverNowMs >= persisted.sendAtMs;
    persistedPending.delete(key);
    changed = true;
    if (isDeliveredHere) {
      deliveredByKey.set(key, {
        item: toUnknownDeliveredItem(persisted),
        index: lastIndexByKey.get(key) ?? mappedLength,
      });
    }
  }
  return changed;
}

function reconcileSingleLocalPending(
  key: string,
  tracked: LocalPendingRecord,
  current: AskItemView | undefined,
  serverNowMs: number,
  mappedLength: number,
  localPending: Map<string, LocalPendingRecord>,
  persistedPending: Map<string, PersistedPendingRecord>,
  deliveredByKey: Map<string, DeliveredRecord>,
  lastIndexByKey: ReadonlyMap<string, number>,
): boolean {
  if (current !== undefined) {
    return syncPendingFromServer(key, current, localPending, persistedPending);
  }
  const sendAtMs = Date.parse(tracked.sendAt);
  const isDeliveredHere = Number.isFinite(serverNowMs) && Number.isFinite(sendAtMs) && serverNowMs >= sendAtMs;
  localPending.delete(key);
  const removed = persistedPending.delete(key);
  if (isDeliveredHere) {
    deliveredByKey.set(key, {
      item: toDeliveredItem(tracked.item, tracked.sawDisconnect === true ? null : tracked.text),
      index: lastIndexByKey.get(key) ?? mappedLength,
    });
  }
  return removed;
}

function reconcileLocalPendingAfterRefresh(
  mappedItems: readonly AskItemView[],
  serverNow: string,
  localPending: Map<string, LocalPendingRecord>,
  persistedPending: Map<string, PersistedPendingRecord>,
  deliveredByKey: Map<string, DeliveredRecord>,
  lastIndexByKey: ReadonlyMap<string, number>,
): readonly AskItemView[] {
  const serverNowMs = Date.parse(serverNow);
  const mappedByKey = new Map(mappedItems.map((item) => [askItemKey(item), item]));
  let persistedChanged = false;
  for (const [key, tracked] of [...localPending.entries()]) {
    const changed = reconcileSingleLocalPending(
      key,
      tracked,
      mappedByKey.get(key),
      serverNowMs,
      mappedItems.length,
      localPending,
      persistedPending,
      deliveredByKey,
      lastIndexByKey,
    );
    persistedChanged = persistedChanged || changed;
  }
  const staleChanged = reconcilePersistedPendingAfterRefresh(
    mappedByKey,
    mappedItems.length,
    serverNowMs,
    localPending,
    persistedPending,
    deliveredByKey,
    lastIndexByKey,
  );
  if (persistedChanged || staleChanged) {
    writePersistedPending(persistedPending);
  }
  for (const key of [...deliveredByKey.keys()]) {
    if (mappedByKey.has(key)) deliveredByKey.delete(key);
  }
  return mergeDeliveredItems(mappedItems, deliveredByKey);
}

export function useAskPage(params: UseAskPageParams): AskPageController {
  const { api, inboxSyncTrigger, connectionState, subscribeInboxChanged } = params;
  const [state, setState] = useState<AskPageState>(INITIAL_STATE);

  const mountedRef = useRef(true);
  const requestSeqRef = useRef(0);
  const refreshInFlightRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const actionInFlightRef = useRef<Set<string>>(new Set());
  const localPendingRef = useRef<Map<string, LocalPendingRecord>>(new Map());
  const persistedPendingRef = useRef<Map<string, PersistedPendingRecord> | null>(null);
  if (persistedPendingRef.current === null) {
    persistedPendingRef.current = readPersistedPending();
  }
  const localUnsentRef = useRef<Map<string, LocalUnsentRecord>>(new Map());
  const deliveredByKeyRef = useRef<Map<string, DeliveredRecord>>(new Map());
  const lastIndexByKeyRef = useRef<Map<string, number>>(new Map());
  const itemsRef = useRef<readonly AskItemView[]>(state.items);

  useEffect(() => {
    itemsRef.current = state.items;
  }, [state.items]);
  const prevInboxTriggerRef = useRef<number | undefined>(inboxSyncTrigger);
  const prevConnectionStateRef = useRef<BoardConnectionState | undefined>(connectionState);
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

  const recordPositions = useCallback((items: readonly AskItemView[]): void => {
    items.forEach((item, index) => {
      lastIndexByKeyRef.current.set(askItemKey(item), index);
    });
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
      const mapped = mapListAsksOutput(outcome.data, localUnsentRef.current);
      const mergedItems = reconcileLocalPendingAfterRefresh(
        mapped.items,
        mapped.serverNow,
        localPendingRef.current,
        persistedPendingRef.current ?? new Map<string, PersistedPendingRecord>(),
        deliveredByKeyRef.current,
        lastIndexByKeyRef.current,
      );
      recordPositions(mergedItems);
      itemsRef.current = mergedItems;
      setState((prev) => ({
        ...prev,
        loadStatus: "ready",
        serverNow: mapped.serverNow,
        serverOffsetMs: computeOffsetMs(mapped.serverNow),
        items: mergedItems,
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
  }, [api, recordPositions]);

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
    if (inboxSyncTrigger !== undefined && inboxSyncTrigger !== prevInboxTriggerRef.current) {
      prevInboxTriggerRef.current = inboxSyncTrigger;
      refresh();
      return;
    }
    prevInboxTriggerRef.current = inboxSyncTrigger;
  }, [inboxSyncTrigger, refresh]);

  useEffect(() => {
    if (connectionState !== undefined && connectionState !== "connected") {
      for (const [key, tracked] of localPendingRef.current.entries()) {
        if (tracked.sawDisconnect !== true) {
          localPendingRef.current.set(key, { ...tracked, sawDisconnect: true });
        }
      }
    }
    const reconnected = isReconnected(prevConnectionStateRef.current, connectionState);
    prevConnectionStateRef.current = connectionState;
    if (reconnected) refresh();
  }, [connectionState, refresh]);

  useEffect(() => {
    if (subscribeInboxChanged === undefined) return undefined;
    return subscribeInboxChanged(() => {
      refresh();
    });
  }, [subscribeInboxChanged, refresh]);

  useEffect(() => {
    return subscribeForegroundReturn(() => {
      refresh();
    });
  }, [refresh]);

  const pendingDelayMs = state.loadStatus === "ready"
    ? findNextPendingRefreshDelayMs(state.items, state.serverNow, state.serverOffsetMs)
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
      onError?: (code: BoardApiErrorCode, error: unknown) => void,
    ): Promise<void> => {
      if (actionInFlightRef.current.has(key)) return;
      actionInFlightRef.current.add(key);
      setState((prev) => (prev.actionError === null ? prev : { ...prev, actionError: null }));
      try {
        await task();
      } catch (error: unknown) {
        const code = classifyApiError(error);
        if (!handleAuthOrVersionError(code, callbacksRef.current) && mountedRef.current) {
          onError?.(code, error);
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
      return runCardAction(
        key,
        async () => {
          localUnsentRef.current.delete(key);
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
          requestSeqRef.current += 1;
          if (result.status === "pending") {
            const mapped = mapEntryToAskItemView(input.groupId, result.entry);
            if (mapped.pending !== undefined) {
              localPendingRef.current.set(key, {
                item: mapped,
                text: mapped.pending.text,
                sendAt: mapped.pending.sendAt,
              });
              recordPersistedPending(
                persistedPendingRef,
                key,
                input.groupId,
                input.entryId,
                mapped.pending.sendAt,
              );
            }
            const acceptedAt = result.entry.pending?.acceptedAt;
            setState((prev) => {
              const nextItems = upsertItemView(prev.items, input.groupId, result.entry);
              recordPositions(nextItems);
              const nextServerNow = acceptedAt !== undefined && Number.isFinite(Date.parse(acceptedAt))
                ? acceptedAt
                : prev.serverNow;
              return {
                ...prev,
                serverNow: nextServerNow,
                serverOffsetMs: nextServerNow === prev.serverNow ? prev.serverOffsetMs : computeOffsetMs(nextServerNow),
                items: nextItems,
              };
            });
            return;
          }
          if (result.status === "superseded") {
            localPendingRef.current.delete(key);
            const nextKey = askItemKey({ groupId: input.groupId, entryId: result.entry.id });
            localPendingRef.current.delete(nextKey);
            removePersistedPendingKeys(persistedPendingRef, [key, nextKey]);
            const unsentOverride: NonNullable<AskItemView["unsent"]> = result.entry.unsent !== undefined
              ? { text: result.entry.unsent.text, reason: result.entry.unsent.reason, acceptedAt: result.entry.unsent.acceptedAt }
              : { text: input.text, reason: "question_changed", acceptedAt: new Date(Date.now()).toISOString() };
            localUnsentRef.current.set(nextKey, { version: result.entry.ask?.version ?? null, unsent: unsentOverride });
            setState((prev) => {
              const nextItems = upsertItemView(prev.items, input.groupId, result.entry, unsentOverride, input.entryId);
              recordPositions(nextItems);
              return { ...prev, items: nextItems };
            });
            refresh();
            return;
          }
          const wasLocalPending = localPendingRef.current.has(key);
          localPendingRef.current.delete(key);
          removePersistedPendingKeys(persistedPendingRef, [key]);
          if (result.status === "answered" || wasLocalPending) {
            const deliveredText = result.status === "already_answered"
              ? (result.entry.answer?.text ?? null)
              : input.text;
            const markedNow = markItemDelivered(itemsRef.current, input.groupId, input.entryId, deliveredText);
            if (markedNow.deliveredItem !== null) {
              deliveredByKeyRef.current.set(key, { item: markedNow.deliveredItem, index: markedNow.index });
            }
            itemsRef.current = markedNow.items;
            setState((prev) => ({
              ...prev,
              items: markItemDelivered(prev.items, input.groupId, input.entryId, deliveredText).items,
            }));
          } else {
            setState((prev) => ({
              ...prev,
              items: removeItemView(prev.items, input.groupId, input.entryId),
            }));
          }
          refresh();
        },
        (code, error) => {
          if (code !== "BACKEND_UNAVAILABLE") return;
          const reason = extractBackendUnavailableReason(error) ?? "read_failed";
          const unsentOverride: NonNullable<AskItemView["unsent"]> = {
            text: input.text,
            reason,
            acceptedAt: new Date(Date.now()).toISOString(),
          };
          localUnsentRef.current.set(key, { version: input.version, unsent: unsentOverride });
          setState((prev) => ({
            ...prev,
            items: prev.items.map((item) => (askItemKey(item) === key ? { ...item, unsent: unsentOverride } : item)),
          }));
        },
      );
    },
    [api, recordPositions, refresh, runCardAction],
  );

  const undo = useCallback(
    (input: AskEntryRef): Promise<void> => {
      const key = askItemKey(input);
      return runCardAction(key, async () => {
        const result = await api.undoAnswer({ groupId: input.groupId, entryId: input.entryId });
        if (!mountedRef.current) return;
        requestSeqRef.current += 1;
        if (result.status === "undone") {
          localPendingRef.current.delete(key);
          removePersistedPendingKeys(persistedPendingRef, [key]);
          localUnsentRef.current.delete(key);
          setState((prev) => ({ ...prev, items: upsertItemView(prev.items, input.groupId, result.entry) }));
          return;
        }
        const wasLocalPending = localPendingRef.current.has(key);
        localPendingRef.current.delete(key);
        removePersistedPendingKeys(persistedPendingRef, [key]);
        if (result.status === "already_answered" && wasLocalPending) {
          const text = result.entry.answer?.text ?? null;
          const markedNow = markItemDelivered(itemsRef.current, input.groupId, input.entryId, text);
          if (markedNow.deliveredItem !== null) {
            deliveredByKeyRef.current.set(key, { item: markedNow.deliveredItem, index: markedNow.index });
          }
          itemsRef.current = markedNow.items;
          setState((prev) => ({
            ...prev,
            items: markItemDelivered(prev.items, input.groupId, input.entryId, text).items,
          }));
        } else {
          setState((prev) => ({
            ...prev,
            items: result.status === "already_answered"
              ? removeItemView(prev.items, input.groupId, input.entryId)
              : upsertItemView(prev.items, input.groupId, result.entry),
          }));
        }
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
        requestSeqRef.current += 1;
        setState((prev) => ({ ...prev, items: upsertItemView(prev.items, input.groupId, result.entry) }));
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
