import { ListQuotaOutputSchema, type ListQuotaOutput } from "@orca-board/contract";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  classifyApiError,
  extractInternalErrorDetail,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type InternalErrorDetail,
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
      readonly refreshErrorDetail?: InternalErrorDetail | null | undefined;
    }
  | {
      readonly status: "error";
      readonly errorCode: BoardApiErrorCode;
      readonly errorDetail?: InternalErrorDetail | null | undefined;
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
  | { readonly ok: false; readonly code: BoardApiErrorCode; readonly detail: InternalErrorDetail | null };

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
    return parsed.success ? { ok: true, data: parsed.data } : { ok: false, code: "INTERNAL_ERROR", detail: null };
  } catch (err: unknown) {
    return { ok: false, code: classifyApiError(err), detail: extractInternalErrorDetail(err) };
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
    return { ...prev, isRefreshing: true, refreshError: null, refreshErrorDetail: null };
  }
  if (prev.status === "error") {
    return { ...prev, isRefreshing: true };
  }
  return prev;
}

function applyQuotaFailure(
  prev: QuotaListState,
  code: BoardApiErrorCode,
  detail: InternalErrorDetail | null,
  silent: boolean,
): QuotaListState {
  if (prev.status === "ready") {
    return {
      ...prev,
      isRefreshing: false,
      refreshError: silent ? prev.refreshError : code,
      refreshErrorDetail: silent ? prev.refreshErrorDetail : detail,
    };
  }
  return { status: "error", errorCode: code, errorDetail: detail, isRefreshing: false };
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
    setState({ status: "ready", data: outcome.data, isRefreshing: false, refreshError: null, refreshErrorDetail: null });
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
  setState((prev) => applyQuotaFailure(prev, outcome.code, outcome.detail, silent));
}

interface InFlightQuotaRequest {
  manualRefresh: boolean;
  silent: boolean;
  promotedToManual: boolean;
  readonly controller: AbortController;
}

interface QuotaLoadTriggerParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly callbacksRef: RefObject<QuotaFetchCallbacks>;
  readonly latestDataRef: RefObject<ListQuotaOutput | null>;
  readonly serverTimeOffsetRef: RefObject<number>;
  readonly setCooldownNowMs: (ms: number) => void;
  readonly setState: (updater: QuotaListState | ((prev: QuotaListState) => QuotaListState)) => void;
}

interface QuotaRequestDeps extends QuotaLoadTriggerParams {
  readonly inFlightRef: RefObject<InFlightQuotaRequest | null>;
  readonly requestSeqRef: RefObject<number>;
  readonly mountedRef: RefObject<boolean>;
}

function finalizeQuotaOutcome(
  outcome: QuotaFetchOutcome,
  inFlight: InFlightQuotaRequest,
  deps: QuotaRequestDeps,
  onFollowUpRefresh: () => void,
): void {
  const localNowMs = Date.now();
  deps.setCooldownNowMs(localNowMs);
  if (
    outcome.ok &&
    inFlight.promotedToManual &&
    computeCooldownSeconds(outcome.data.nextManualRefreshAt, localNowMs + deps.serverTimeOffsetRef.current) === 0
  ) {
    deps.latestDataRef.current = outcome.data;
    deps.setState({ status: "ready", data: outcome.data, isRefreshing: true, refreshError: null });
    onFollowUpRefresh();
    return;
  }
  dispatchQuotaOutcome(outcome, inFlight.silent, deps.callbacksRef.current, (data) => {
    deps.latestDataRef.current = data;
  }, deps.setState);
}

function startQuotaRequest(req: QuotaLoadRequest, deps: QuotaRequestDeps): void {
  const current = deps.inFlightRef.current;
  if (current !== null) {
    if (req.manualRefresh && !current.manualRefresh) {
      // Promote in-flight silent read instead of aborting it into server-side cooldown
      current.manualRefresh = true;
      current.silent = false;
      current.promotedToManual = true;
      deps.setState(markStateRefreshing);
    }
    return;
  }
  const controller = new AbortController();
  const seq = deps.requestSeqRef.current + 1;
  deps.requestSeqRef.current = seq;
  const inFlight: InFlightQuotaRequest = { manualRefresh: req.manualRefresh, silent: req.silent, promotedToManual: false, controller };
  deps.inFlightRef.current = inFlight;
  if (req.markRefreshing) deps.setState(markStateRefreshing);

  const applyOutcome = (outcome: QuotaFetchOutcome): void => {
    if (deps.requestSeqRef.current === seq) deps.inFlightRef.current = null;
    if (!deps.mountedRef.current || deps.requestSeqRef.current !== seq) return;
    finalizeQuotaOutcome(outcome, inFlight, deps, () => {
      startQuotaRequest({ manualRefresh: true, silent: false, markRefreshing: false }, deps);
    });
  };
  fetchQuotaSafe(deps.apiBundle, req.manualRefresh, controller.signal).then(applyOutcome, (err: unknown) => {
    applyOutcome({ ok: false, code: classifyApiError(err), detail: extractInternalErrorDetail(err) });
  });
}

function useQuotaLoadTrigger(params: QuotaLoadTriggerParams): (req: QuotaLoadRequest) => void {
  const { apiBundle, callbacksRef, latestDataRef, serverTimeOffsetRef, setCooldownNowMs, setState } = params;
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
      startQuotaRequest(req, { apiBundle, inFlightRef, requestSeqRef, mountedRef, callbacksRef, latestDataRef, serverTimeOffsetRef, setCooldownNowMs, setState });
    },
    [apiBundle, callbacksRef, latestDataRef, serverTimeOffsetRef, setCooldownNowMs, setState],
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
    serverTimeOffsetRef,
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
