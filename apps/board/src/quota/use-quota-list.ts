import { ListQuotaOutputSchema, type ListQuotaOutput } from "@orca-board/contract";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  classifyApiError,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
} from "../shared/api/api-client.ts";
import { subscribeForegroundReturn } from "../shared/api/foreground-wake.ts";

export interface UseQuotaListParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly serverTimeOffsetMs?: number;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export type QuotaListState =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly data: ListQuotaOutput;
      readonly isRefreshing: boolean;
      readonly refreshError: BoardApiErrorCode | null;
    }
  | {
      readonly status: "error";
      readonly errorCode: BoardApiErrorCode;
      readonly isRefreshing: boolean;
    };

export interface QuotaListController {
  readonly state: QuotaListState;
  readonly cooldownSeconds: number;
  readonly refresh: () => void;
  readonly retry: () => void;
}

type QuotaFetchOutcome =
  | { readonly ok: true; readonly data: ListQuotaOutput }
  | { readonly ok: false; readonly code: BoardApiErrorCode };

interface QuotaFetchCallbacks {
  onUnauthorized: () => void;
  onVersionMismatch: () => void;
}

async function fetchQuotaSafe(
  apiBundle: BoardApiClientBundle,
  manualRefresh: boolean,
  signal: AbortSignal,
): Promise<QuotaFetchOutcome> {
  try {
    const parsed = ListQuotaOutputSchema.safeParse(
      await apiBundle.client.quota.list(manualRefresh ? { refresh: true } : {}, { signal }),
    );
    return parsed.success ? { ok: true, data: parsed.data } : { ok: false, code: "INTERNAL_ERROR" };
  } catch (err: unknown) {
    return { ok: false, code: classifyApiError(err) };
  }
}

function computeCooldownSeconds(nextManualRefreshAt: string | null, nowMs: number): number {
  if (nextManualRefreshAt === null) return 0;
  const targetMs = Date.parse(nextManualRefreshAt);
  if (!Number.isFinite(targetMs)) return 0;
  const remainingMs = targetMs - nowMs;
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
}

function isQuotaCacheExpired(data: ListQuotaOutput, nowMs: number): boolean {
  const fetchedMs = Date.parse(data.fetchedAt);
  if (!Number.isFinite(fetchedMs)) return true;
  return nowMs - fetchedMs >= data.cacheTtlSeconds * 1000;
}

function markStateRefreshing(prev: QuotaListState): QuotaListState {
  if (prev.status === "ready") {
    return { ...prev, isRefreshing: true, refreshError: null };
  }
  if (prev.status === "error") {
    return { ...prev, isRefreshing: true };
  }
  return prev;
}

function applyQuotaFailure(prev: QuotaListState, code: BoardApiErrorCode, silent: boolean): QuotaListState {
  if (prev.status === "ready") {
    return {
      ...prev,
      isRefreshing: false,
      refreshError: silent ? prev.refreshError : code,
    };
  }
  return { status: "error", errorCode: code, isRefreshing: false };
}

function useCooldownTicker(
  nextManualRefreshAt: string | null,
  nowMs: number,
  serverTimeOffsetMs: number,
  onTick: (nextNowMs: number) => void,
): number {
  const effectiveNowMs = nowMs + serverTimeOffsetMs;
  const active = computeCooldownSeconds(nextManualRefreshAt, effectiveNowMs) > 0;

  useEffect(() => {
    if (!active) return;
    const timer = globalThis.setInterval(() => {
      onTick(Date.now());
    }, 1000);
    return () => {
      globalThis.clearInterval(timer);
    };
  }, [active, onTick]);

  return computeCooldownSeconds(nextManualRefreshAt, effectiveNowMs);
}

interface QuotaLoadRequest {
  readonly manualRefresh: boolean;
  readonly silent: boolean;
  readonly markRefreshing: boolean;
}

function dispatchQuotaOutcome(
  outcome: QuotaFetchOutcome,
  silent: boolean,
  callbacks: QuotaFetchCallbacks,
  setLatestData: (data: ListQuotaOutput) => void,
  setState: (updater: QuotaListState | ((prev: QuotaListState) => QuotaListState)) => void,
): void {
  if (outcome.ok) {
    setLatestData(outcome.data);
    setState({ status: "ready", data: outcome.data, isRefreshing: false, refreshError: null });
    return;
  }
  if (outcome.code === "UNAUTHORIZED") {
    callbacks.onUnauthorized();
    return;
  }
  if (outcome.code === "CONTRACT_VERSION_MISMATCH") {
    callbacks.onVersionMismatch();
    return;
  }
  setState((prev) => applyQuotaFailure(prev, outcome.code, silent));
}

interface InFlightQuotaRequest {
  readonly manualRefresh: boolean;
  readonly controller: AbortController;
}

function useQuotaLoadTrigger(params: {
  readonly apiBundle: BoardApiClientBundle;
  readonly callbacksRef: RefObject<QuotaFetchCallbacks>;
  readonly latestDataRef: RefObject<ListQuotaOutput | null>;
  readonly setCooldownNowMs: (ms: number) => void;
  readonly setState: (updater: QuotaListState | ((prev: QuotaListState) => QuotaListState)) => void;
}): (req: QuotaLoadRequest) => void {
  const { apiBundle, callbacksRef, latestDataRef, setCooldownNowMs, setState } = params;
  const inFlightRef = useRef<InFlightQuotaRequest | null>(null);
  const requestSeqRef = useRef<number>(0);
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      inFlightRef.current?.controller.abort();
      inFlightRef.current = null;
    };
  }, []);

  return useCallback(
    (req: QuotaLoadRequest): void => {
      const current = inFlightRef.current;
      if (current !== null) {
        if (!req.manualRefresh || current.manualRefresh) return;
        current.controller.abort();
      }
      const controller = new AbortController();
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      inFlightRef.current = { manualRefresh: req.manualRefresh, controller };
      if (req.markRefreshing) setState(markStateRefreshing);

      const applyOutcome = (outcome: QuotaFetchOutcome): void => {
        if (requestSeqRef.current === seq) inFlightRef.current = null;
        if (!mountedRef.current || requestSeqRef.current !== seq) return;
        setCooldownNowMs(Date.now());
        dispatchQuotaOutcome(outcome, req.silent, callbacksRef.current, (data) => {
          latestDataRef.current = data;
        }, setState);
      };

      fetchQuotaSafe(apiBundle, req.manualRefresh, controller.signal).then(
        applyOutcome,
        (err: unknown) => {
          applyOutcome({ ok: false, code: classifyApiError(err) });
        },
      );
    },
    [apiBundle, callbacksRef, latestDataRef, setCooldownNowMs, setState],
  );
}

export function useQuotaList(params: UseQuotaListParams): QuotaListController {
  const serverTimeOffsetMs = params.serverTimeOffsetMs ?? 0;
  const [state, setState] = useState<QuotaListState>({ status: "loading" });
  const [cooldownNowMs, setCooldownNowMs] = useState<number>(() => Date.now());
  const latestDataRef = useRef<ListQuotaOutput | null>(null);
  const serverTimeOffsetRef = useRef<number>(serverTimeOffsetMs);
  const callbacksRef = useRef<QuotaFetchCallbacks>({
    onUnauthorized: params.onUnauthorized,
    onVersionMismatch: params.onVersionMismatch,
  });

  useEffect(() => {
    serverTimeOffsetRef.current = serverTimeOffsetMs;
    callbacksRef.current.onUnauthorized = params.onUnauthorized;
    callbacksRef.current.onVersionMismatch = params.onVersionMismatch;
  });

  const nextManualRefreshAt = state.status === "ready" ? state.data.nextManualRefreshAt : null;
  const cooldownSeconds = useCooldownTicker(
    nextManualRefreshAt,
    cooldownNowMs,
    serverTimeOffsetMs,
    setCooldownNowMs,
  );
  const runLoad = useQuotaLoadTrigger({
    apiBundle: params.apiBundle,
    callbacksRef,
    latestDataRef,
    setCooldownNowMs,
    setState,
  });

  useEffect(() => {
    runLoad({ manualRefresh: false, silent: false, markRefreshing: false });
  }, [runLoad]);

  useEffect(() => {
    return subscribeForegroundReturn(() => {
      const current = latestDataRef.current;
      const effectiveNowMs = Date.now() + serverTimeOffsetRef.current;
      if (current === null || !isQuotaCacheExpired(current, effectiveNowMs)) return;
      runLoad({ manualRefresh: false, silent: true, markRefreshing: false });
    });
  }, [runLoad]);

  const refresh = useCallback((): void => {
    const localNowMs = Date.now();
    const effectiveNowMs = localNowMs + serverTimeOffsetRef.current;
    if (computeCooldownSeconds(latestDataRef.current?.nextManualRefreshAt ?? null, effectiveNowMs) > 0) {
      setCooldownNowMs(localNowMs);
      return;
    }
    runLoad({ manualRefresh: true, silent: false, markRefreshing: true });
  }, [runLoad]);

  const retry = useCallback((): void => {
    runLoad({ manualRefresh: false, silent: false, markRefreshing: true });
  }, [runLoad]);

  return { state, cooldownSeconds, refresh, retry };
}
