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

function createReadyListState(items: readonly RecentErrorEntry[]): RecentErrorsListState {
  return {
    status: "ready",
    items,
    isRefreshing: false,
    refreshErrorCode: null,
    refreshErrorDetail: null,
  };
}

function dispatchListFailure(params: {
  readonly code: BoardApiErrorCode;
  readonly detail: InternalErrorDetail | null;
  readonly onUnauthorized: () => void;
  readonly onVersionMismatch: () => void;
  readonly setState: React.Dispatch<React.SetStateAction<RecentErrorsListState>>;
}): void {
  if (params.code === "UNAUTHORIZED") {
    params.onUnauthorized();
    return;
  }
  if (params.code === "CONTRACT_VERSION_MISMATCH") {
    params.onVersionMismatch();
    return;
  }
  params.setState((prev) => applyFailureState(prev, params.code, params.detail));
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

    const applyFailure = (code: BoardApiErrorCode, detail: InternalErrorDetail | null): void => {
      if (controller.signal.aborted || requestSeqRef.current !== seq) return;
      dispatchListFailure({
        code,
        detail,
        onUnauthorized: callbacksRef.current.onUnauthorized,
        onVersionMismatch: callbacksRef.current.onVersionMismatch,
        setState,
      });
    };

    apiBundle.client.board
      .listRecentErrors(undefined, { signal: controller.signal })
      .then((raw) => {
        if (controller.signal.aborted || requestSeqRef.current !== seq) return;
        const parsed = ListRecentErrorsOutputSchema.safeParse(raw);
        if (!parsed.success) {
          applyFailure("INTERNAL_ERROR", null);
          return;
        }
        callbacksRef.current.onCountChange?.(parsed.data.items.length);
        setState(createReadyListState(parsed.data.items));
      })
      .catch((err: unknown) => {
        applyFailure(classifyApiError(err), extractInternalErrorDetail(err));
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
  readonly onUnauthorized?: () => void;
  readonly onVersionMismatch?: () => void;
}): RecentErrorBadgeController {
  const { enabled, apiBundle } = params;
  const [count, setCount] = useState<number>(0);
  const [probeTick, setProbeTick] = useState<number>(0);
  const seenIdsRef = useRef<Set<string>>(new Set());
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
    if (!enabled) return;
    const controller = new AbortController();
    apiBundle.client.board
      .listRecentErrors(undefined, { signal: controller.signal })
      .then((raw) => {
        if (controller.signal.aborted) return;
        const parsed = ListRecentErrorsOutputSchema.safeParse(raw);
        if (parsed.success) setCount(parsed.data.items.length);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) {
          const code = classifyApiError(err);
          if (code === "UNAUTHORIZED") callbacksRef.current.onUnauthorized?.();
          else if (code === "CONTRACT_VERSION_MISMATCH") callbacksRef.current.onVersionMismatch?.();
        }
      });
    return () => {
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
