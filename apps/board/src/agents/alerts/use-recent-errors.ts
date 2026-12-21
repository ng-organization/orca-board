import {
  ListRecentErrorsOutputSchema,
  type RecentErrorEntry,
  type RecentErrorId,
} from "@orca-board/contract";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  classifyApiError,
  extractInternalErrorDetail,
  type BoardApiClientBundle,
  type BoardApiErrorCode,
  type InternalErrorDetail,
} from "../../shared/api/api-client.ts";

export interface UseRecentErrorsListParams {
  readonly apiBundle: BoardApiClientBundle;
  readonly refreshNonce?: number | undefined;
  readonly onCountChange?: ((count: number) => void) | undefined;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
}

export type RecentErrorsListState =
  | { readonly status: "loading" }
  | {
      readonly status: "ready";
      readonly items: readonly RecentErrorEntry[];
      readonly isRefreshing: boolean;
      readonly refreshErrorCode: BoardApiErrorCode | null;
      readonly refreshErrorDetail: InternalErrorDetail | null;
    }
  | {
      readonly status: "error";
      readonly errorCode: BoardApiErrorCode;
      readonly errorDetail: InternalErrorDetail | null;
      readonly isRefreshing: boolean;
    };

export interface RecentErrorsListController {
  readonly state: RecentErrorsListState;
  readonly refresh: () => void;
}

type FetchRecentErrorsOutcome =
  | { readonly ok: true; readonly items: readonly RecentErrorEntry[] }
  | {
      readonly ok: false;
      readonly code: BoardApiErrorCode;
      readonly detail: InternalErrorDetail | null;
    };

async function fetchRecentErrorsSafe(
  apiBundle: BoardApiClientBundle,
  signal: AbortSignal,
): Promise<FetchRecentErrorsOutcome> {
  try {
    const raw = await apiBundle.client.board.listRecentErrors(undefined, { signal });
    const parsed = ListRecentErrorsOutputSchema.safeParse(raw);
    if (!parsed.success) {
      return { ok: false, code: "INTERNAL_ERROR", detail: null };
    }
    return { ok: true, items: parsed.data.items };
  } catch (err: unknown) {
    return {
      ok: false,
      code: classifyApiError(err),
      detail: extractInternalErrorDetail(err),
    };
  }
}

function markRefreshing(prev: RecentErrorsListState): RecentErrorsListState {
  if (prev.status === "ready") {
    return { ...prev, isRefreshing: true, refreshErrorCode: null, refreshErrorDetail: null };
  }
  if (prev.status === "error") {
    return { ...prev, isRefreshing: true };
  }
  return prev;
}

function applyFailureState(
  prev: RecentErrorsListState,
  code: BoardApiErrorCode,
  detail: InternalErrorDetail | null,
): RecentErrorsListState {
  if (prev.status === "ready") {
    return { ...prev, isRefreshing: false, refreshErrorCode: code, refreshErrorDetail: detail };
  }
  return { status: "error", errorCode: code, errorDetail: detail, isRefreshing: false };
}

export function useRecentErrorsList(params: UseRecentErrorsListParams): RecentErrorsListController {
  const { apiBundle, refreshNonce = 0 } = params;
  const [state, setState] = useState<RecentErrorsListState>({ status: "loading" });
  const [reloadTick, setReloadTick] = useState<number>(0);
  const requestSeqRef = useRef<number>(0);
  const callbacksRef = useRef({
    onCountChange: params.onCountChange,
    onUnauthorized: params.onUnauthorized,
    onVersionMismatch: params.onVersionMismatch,
  });

  useEffect(() => {
    callbacksRef.current = {
      onCountChange: params.onCountChange,
      onUnauthorized: params.onUnauthorized,
      onVersionMismatch: params.onVersionMismatch,
    };
  });

  const refresh = useCallback((): void => {
    setState(markRefreshing);
    setReloadTick((n) => n + 1);
  }, []);

  useEffect(() => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    const controller = new AbortController();

    const settle = (outcome: FetchRecentErrorsOutcome): void => {
      if (controller.signal.aborted || requestSeqRef.current !== seq) return;
      if (outcome.ok) {
        callbacksRef.current.onCountChange?.(outcome.items.length);
        setState({
          status: "ready",
          items: outcome.items,
          isRefreshing: false,
          refreshErrorCode: null,
          refreshErrorDetail: null,
        });
        return;
      }
      if (outcome.code === "UNAUTHORIZED") {
        callbacksRef.current.onUnauthorized();
        return;
      }
      if (outcome.code === "CONTRACT_VERSION_MISMATCH") {
        callbacksRef.current.onVersionMismatch();
        return;
      }
      setState((prev) => applyFailureState(prev, outcome.code, outcome.detail));
    };

    fetchRecentErrorsSafe(apiBundle, controller.signal).then(settle, (err: unknown) => {
      settle({ ok: false, code: classifyApiError(err), detail: extractInternalErrorDetail(err) });
    });

    return () => {
      controller.abort();
    };
  }, [apiBundle, reloadTick, refreshNonce]);

  return { state, refresh };
}

export interface RecentErrorBadgeController {
  readonly count: number;
  readonly syncCount: (nextCount: number) => void;
  readonly notifyErrorId: (errorId: RecentErrorId) => void;
  readonly resetCount: () => void;
}

export function useRecentErrorCount(params: {
  readonly enabled: boolean;
  readonly apiBundle: BoardApiClientBundle;
}): RecentErrorBadgeController {
  const { enabled, apiBundle } = params;
  const [count, setCount] = useState<number>(0);
  const [probeTick, setProbeTick] = useState<number>(0);
  const seenIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const controller = new AbortController();
    fetchRecentErrorsSafe(apiBundle, controller.signal)
      .then((outcome) => {
        if (!cancelled && outcome.ok) setCount(outcome.items.length);
      })
      .catch((err: unknown) => {
        throw err;
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [apiBundle, enabled, probeTick]);

  const syncCount = useCallback((nextCount: number): void => {
    setCount(Math.max(0, nextCount));
  }, []);

  const notifyErrorId = useCallback((errorId: RecentErrorId): void => {
    if (seenIdsRef.current.has(errorId)) return;
    seenIdsRef.current.add(errorId);
    setCount((prev) => Math.max(prev, 1));
    setProbeTick((n) => n + 1);
  }, []);

  const resetCount = useCallback((): void => {
    seenIdsRef.current.clear();
    setCount(0);
  }, []);

  return { count: enabled ? count : 0, syncCount, notifyErrorId, resetCount };
}
